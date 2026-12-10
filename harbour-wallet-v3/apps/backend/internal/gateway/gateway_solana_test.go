package gateway_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"harbour/backend/internal/config"
	"harbour/backend/internal/core/rpc"
	"harbour/backend/internal/gateway"
	"harbour/backend/internal/rpchttp"
)

// solNode is a fake Solana JSON-RPC node: getSlot by commitment, getBalance, sendTransaction.
type solNode struct {
	confirmed, finalized atomic.Uint64
	sendResp             atomic.Value // raw JSON: result string or error object
	mu                   sync.Mutex
	calls                map[string]int
}

func (n *solNode) count(m string) int { n.mu.Lock(); defer n.mu.Unlock(); return n.calls[m] }

func (n *solNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var req rpc.Request
	body, _ := io.ReadAll(r.Body)
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, "bad", 400)
		return
	}
	n.mu.Lock()
	n.calls[req.Method]++
	n.mu.Unlock()
	res, errObj := "null", ""
	switch req.Method {
	case "getSlot":
		var ps []map[string]string
		_ = json.Unmarshal(req.Params, &ps)
		if len(ps) > 0 && ps[0]["commitment"] == "finalized" {
			res = fmt.Sprint(n.finalized.Load())
		} else {
			res = fmt.Sprint(n.confirmed.Load())
		}
	case "getBalance":
		res = `{"context":{"slot":1},"value":5000}`
	case "sendTransaction":
		s, _ := n.sendResp.Load().(string)
		if strings.HasPrefix(s, "{") {
			errObj = s
		} else {
			res = s
		}
	case "eth_blockNumber", "eth_chainId":
		errObj = `{"code":-32601,"message":"Method not found"}`
	}
	w.Header().Set("Content-Type", "application/json")
	if errObj != "" {
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"error":%s}`, req.ID, errObj)
		return
	}
	fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":%s}`, req.ID, res)
}

func solanaRig(t *testing.T) (*gateway.Gateway, []*solNode) {
	t.Helper()
	rpchttp.FinalizedEvery = 0
	var nodes []*solNode
	mux := http.NewServeMux()
	var ups []config.UpstreamRef
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	for i := 0; i < 3; i++ {
		n := &solNode{calls: map[string]int{}}
		n.confirmed.Store(300_000_000)
		n.finalized.Store(299_999_968)
		nodes = append(nodes, n)
		path := fmt.Sprintf("/n%d", i)
		mux.Handle(path, n)
		ups = append(ups, config.UpstreamRef{Provider: "public", Key: "public", URL: srv.URL + path})
	}
	cfg := &config.Config{
		Chains: map[string]config.Chain{"solana-devnet": {Family: "solana", Testnet: true, BlockTime: 400 * time.Millisecond, Upstreams: ups}},
		Providers: map[string]config.Provider{"public": {Adapter: "url", Timeout: 5 * time.Second,
			Keys: []config.Key{{ID: "public"}}}},
		API: config.API{DefaultTier: "d", Tiers: map[string]config.Tier{"d": {}}},
	}
	cfg.Gateway = config.Gateway{BreakerCooldown: 300 * time.Millisecond, HeadPollMin: time.Second, HeadProbeEvery: time.Second}
	cfg.ApplyDefaults()
	g, err := gateway.New(cfg, func(string) string { return "" }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go g.Run(ctx)
	waitFor(t, func() bool {
		p, _ := g.Pool("solana-devnet")
		return p.BestHead() == 300_000_000 && p.Finalized() == 299_999_968
	})
	return g, nodes
}

func solCall(g *gateway.Gateway, method, params string) *rpc.Response {
	return g.Handle(context.Background(), "solana-devnet", &rpc.Request{JSONRPC: "2.0", ID: json.RawMessage("1"), Method: method, Params: json.RawMessage(params)}, gateway.CallOptions{UserFacing: true})
}

func TestSolanaHeadsAreSlots(t *testing.T) {
	g, nodes := solanaRig(t)
	for _, n := range nodes {
		if n.count("eth_blockNumber") != 0 || n.count("eth_getBlockByNumber") != 0 {
			t.Fatal("EVM head calls sent to a Solana upstream")
		}
	}
	if r := solCall(g, "getBalance", `["11111111111111111111111111111111",{"commitment":"confirmed"}]`); r.Error != nil || !strings.Contains(string(r.Result), `"value":5000`) {
		t.Fatalf("getBalance: %+v %s", r.Error, r.Result)
	}
}

func TestSolanaSendTransaction(t *testing.T) {
	g, nodes := solanaRig(t)
	sig := bytes.Repeat([]byte{5}, 64)
	tx := append(append([]byte{1}, sig...), 0x80, 1, 0, 1)
	b64 := base64.StdEncoding.EncodeToString(tx)
	params := `["` + b64 + `",{"encoding":"base64"}]`

	// One node lands it, the others say it was already processed: success with the node's signature.
	for _, n := range nodes {
		n.sendResp.Store(`{"code":-32002,"message":"Transaction simulation failed: This transaction has already been processed"}`)
	}
	nodes[1].sendResp.Store(`"SigFromNode"`)
	r := solCall(g, "sendTransaction", params)
	if r.Error != nil {
		t.Fatalf("send: %+v", r.Error)
	}
	time.Sleep(100 * time.Millisecond)
	sends := 0
	for _, n := range nodes {
		sends += n.count("sendTransaction")
	}
	if sends < 2 {
		t.Fatalf("broadcast went to %d upstreams, want the fan-out (2)", sends)
	}

	// Every node says "already processed": the answer is the transaction's own first signature.
	nodes[1].sendResp.Store(`{"code":-32002,"message":"Transaction simulation failed: This transaction has already been processed"}`)
	r = solCall(g, "sendTransaction", params)
	if r.Error != nil {
		t.Fatalf("already processed: %+v", r.Error)
	}
	var got string
	_ = json.Unmarshal(r.Result, &got)
	if got == "" || got == "SigFromNode" || len(got) < 80 {
		t.Fatalf("signature = %q", got)
	}

	// A failed preflight is deterministic: returned as-is, not retried on every node.
	for _, n := range nodes {
		n.sendResp.Store(`{"code":-32002,"message":"Transaction simulation failed: Attempt to debit an account but found no record of a prior credit."}`)
	}
	r = solCall(g, "sendTransaction", params)
	if r.Error == nil || !strings.Contains(r.Error.Message, "prior credit") {
		t.Fatalf("preflight failure: %+v", r)
	}

	// Malformed transactions never reach a node.
	before := 0
	for _, n := range nodes {
		before += n.count("sendTransaction")
	}
	if r := solCall(g, "sendTransaction", `["@@@",{"encoding":"base64"}]`); r.Error == nil || r.Error.Code != -32602 {
		t.Fatalf("malformed: %+v", r)
	}
	if r := solCall(g, "eth_sendRawTransaction", `["0x02f86c"]`); r.Error == nil || r.Error.Code != -32602 {
		t.Fatalf("EVM send on a Solana pool: %+v", r)
	}
	after := 0
	for _, n := range nodes {
		after += n.count("sendTransaction")
	}
	if after != before {
		t.Fatal("malformed transaction was sent upstream")
	}
}

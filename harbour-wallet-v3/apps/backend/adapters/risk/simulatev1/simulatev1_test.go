package simulatev1_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"harbour/backend/adapters/risk/simulatev1"
	"harbour/backend/contracttest"
	"harbour/backend/internal/core/risk"
)

const (
	me      = "0x000000000000000000000000aaaa000000000000000000000000000000000001"
	spender = "0x0000000000000000000000001111111111111111111111111111111111111111"
	evil    = "0x000000000000000000000000bad0000000000000000000000000000000000bad"
	max256  = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
)

// Logs in the shape eth_simulateV1 returns with traceTransfers: native coin as a Transfer from 0xEeee..., an unlimited ERC-20
// approval, an ERC-721 transfer, an ERC-1155 TransferSingle, ApprovalForAll(true), and an unrelated event that must be skipped.
var okResp = `{"jsonrpc":"2.0","id":1,"result":[{"number":"0x1","calls":[{"status":"0x1","gasUsed":"0x5208","returnData":"0x","logs":[
 {"address":"0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","` + me + `","` + evil + `"],"data":"0x00000000000000000000000000000000000000000000000000038d7ea4c68000"},
 {"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","topics":["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925","` + me + `","` + spender + `"],"data":"0x` + max256 + `"},
 {"address":"0x00000000000000000000000000000000000000aa","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef","` + me + `","` + evil + `","0x0000000000000000000000000000000000000000000000000000000000000007"],"data":"0x"},
 {"address":"0x00000000000000000000000000000000000000bb","topics":["0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62","` + spender + `","` + me + `","` + evil + `"],"data":"0x00000000000000000000000000000000000000000000000000000000000000050000000000000000000000000000000000000000000000000000000000000002"},
 {"address":"0x00000000000000000000000000000000000000cc","topics":["0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31","` + me + `","` + evil + `"],"data":"0x0000000000000000000000000000000000000000000000000000000000000001"},
 {"address":"0x00000000000000000000000000000000000000dd","topics":["0x1234"],"data":"0x"}
]}]}]}`

const revertResp = `{"jsonrpc":"2.0","id":1,"result":[{"calls":[{"status":"0x0","gasUsed":"0x0","logs":[],"error":{"code":3,"message":"execution reverted"}}]}]}`
const unsupportedResp = `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"the method eth_simulateV1 does not exist/is not available"}}`

func TestSimulateV1(t *testing.T) {
	var sawInput, sawData bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/v2/testkey") {
			w.WriteHeader(401)
			return
		}
		b, _ := io.ReadAll(r.Body)
		var req struct {
			Method string `json:"method"`
			Params []json.RawMessage
		}
		json.Unmarshal(b, &req)
		if req.Method != "eth_simulateV1" || len(req.Params) != 2 || string(req.Params[1]) != `"latest"` {
			w.WriteHeader(400)
			return
		}
		var p struct {
			BlockStateCalls []struct {
				Calls []map[string]any `json:"calls"`
			} `json:"blockStateCalls"`
			TraceTransfers bool `json:"traceTransfers"`
		}
		json.Unmarshal(req.Params[0], &p)
		if !p.TraceTransfers || len(p.BlockStateCalls) != 1 || len(p.BlockStateCalls[0].Calls) != 1 {
			w.WriteHeader(400)
			return
		}
		call := p.BlockStateCalls[0].Calls[0]
		_, sawInput = call["input"]
		_, sawData = call["data"]
		switch {
		case strings.Contains(r.URL.Path, "nosim"):
			io.WriteString(w, unsupportedResp)
		case call["input"] == "0xdead":
			io.WriteString(w, revertResp)
		default:
			io.WriteString(w, okResp)
		}
	}))
	defer srv.Close()
	mk := func(network string) risk.Simulator {
		s, err := simulatev1.New(risk.SimulatorConfig{Options: map[string]string{"key_env": "K", "base_url": srv.URL + "/{network}"},
			Chains: map[string]map[string]string{"base": {"network": network}}, Getenv: func(string) string { return "testkey" }})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := mk("base-mainnet")
	contracttest.RunSimulator(t, s, "base", map[string]any{"data": "0x"}, map[string]any{"data": "0xdead"})
	if !sawInput || sawData {
		t.Fatalf("calldata must be sent as input (input=%v data=%v)", sawInput, sawData)
	}

	r, err := s.Simulate(context.Background(), "base", map[string]any{"from": "0xaaaa000000000000000000000000000000000001", "data": "0x"})
	if err != nil {
		t.Fatal(err)
	}
	if r.GasUsed != 21000 || len(r.Changes) != 5 {
		t.Fatalf("mapped %+v", r)
	}
	n := r.Changes[0]
	if n.AssetRef != "native" || n.Kind != "native" || n.AmountRaw != "1000000000000000" || n.From != "0xaaaa000000000000000000000000000000000001" || n.To != "0xbad0000000000000000000000000000000000bad" {
		t.Fatalf("native %+v", n)
	}
	if a := r.Changes[1]; a.ChangeType != "approve" || a.Kind != "token" || a.AmountRaw != "115792089237316195423570985008687907853269984665640564039457584007913129639935" || a.To != "0x1111111111111111111111111111111111111111" {
		t.Fatalf("approval %+v", a)
	}
	if f := r.Changes[2]; f.Kind != "nft" || f.TokenID != "7" || f.ChangeType != "transfer" {
		t.Fatalf("erc721 %+v", f)
	}
	if m := r.Changes[3]; m.Kind != "multi" || m.TokenID != "5" || m.AmountRaw != "2" || m.From != "0xaaaa000000000000000000000000000000000001" {
		t.Fatalf("erc1155 %+v", m)
	}
	if all := r.Changes[4]; all.ChangeType != "approve" || all.Kind != "nft" {
		t.Fatalf("approval for all %+v", all)
	}
	if strings.Join(r.Warnings, ",") != "unlimited_approval,unlimited_approval" {
		t.Fatalf("warnings %v", r.Warnings)
	}

	if _, err := s.Simulate(context.Background(), "base-sepolia", map[string]any{}); !errors.Is(err, risk.ErrUnsupported) {
		t.Fatalf("unconfigured chain: %v", err)
	}
	if _, err := mk("nosim").Simulate(context.Background(), "base", map[string]any{"data": "0x"}); !errors.Is(err, risk.ErrUnsupported) {
		t.Fatalf("method not offered must be ErrUnsupported (basic-check fallback): %v", err)
	}
	if _, err := simulatev1.New(risk.SimulatorConfig{Getenv: func(string) string { return "" }}); err == nil {
		t.Fatal("empty key must be refused")
	}
}

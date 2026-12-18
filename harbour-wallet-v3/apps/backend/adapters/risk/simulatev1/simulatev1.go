// Package simulatev1 is a risk.Simulator built on the standard eth_simulateV1 JSON-RPC method with traceTransfers.
//
// It replaces alchemy_simulateAssetChanges, which Alchemy retired on 2026-09-30 (support.alchemy.com: "What to use instead of the
// deprecated alchemy_simulate* methods"). eth_simulateV1 runs the call on the latest state; with traceTransfers the node also
// reports native-coin movements as ERC-20-style Transfer logs from the pseudo-address 0xEeee...EEeE. Asset changes are read
// from the resulting logs: ERC-20/721 Transfer, ERC-1155 TransferSingle, Approval and ApprovalForAll.
package simulatev1

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"harbour/backend/internal/core/risk"
	"harbour/backend/internal/registry"
)

// Name is the adapter name used in providers.yaml and chains.yaml.
const Name = "evm-simulatev1"

func init() { registry.RiskSimulator.Register(Name, New) }

const (
	topicTransfer       = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
	topicApproval       = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"
	topicApprovalForAll = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31"
	topicTransferSingle = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62"
	nativePseudo        = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	maxUint256          = "115792089237316195423570985008687907853269984665640564039457584007913129639935"
)

// Simulator implements risk.Simulator.
type Simulator struct {
	key    string
	base   string // template with {network}
	chains map[string]map[string]string
	http   *http.Client
}

// New builds the simulator. Options: key_env (default ALCHEMY_API_KEY), base_url (default https://{network}.g.alchemy.com).
// The URL is base_url with {network} replaced, then "/v2/<key>". Per-chain option: network.
func New(cfg risk.SimulatorConfig) (risk.Simulator, error) {
	if cfg.Getenv == nil {
		return nil, errors.New("evm-simulatev1: Getenv is required")
	}
	env := cfg.Options["key_env"]
	if env == "" {
		env = "ALCHEMY_API_KEY"
	}
	key := strings.TrimSpace(cfg.Getenv(env))
	if key == "" {
		return nil, fmt.Errorf("evm-simulatev1: %s is empty", env)
	}
	base := cfg.Options["base_url"]
	if base == "" {
		base = "https://{network}.g.alchemy.com"
	}
	client := &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Simulator{key: key, base: base, chains: cfg.Chains, http: client}, nil
}

func (s *Simulator) Name() string { return Name }

type rpcLog struct {
	Address string   `json:"address"`
	Topics  []string `json:"topics"`
	Data    string   `json:"data"`
}

// Simulate runs the transaction against the latest state.
func (s *Simulator) Simulate(ctx context.Context, chain string, tx map[string]any) (risk.Result, error) {
	nw := s.chains[chain]["network"]
	if nw == "" {
		return risk.Result{}, risk.ErrUnsupported
	}
	call := make(map[string]any, len(tx))
	for k, v := range tx {
		call[k] = v
	}
	// eth_simulateV1 call objects name the calldata "input"; "data" is accepted by some nodes, "input" by all.
	if d, ok := call["data"]; ok {
		if _, has := call["input"]; !has {
			call["input"] = d
		}
		delete(call, "data")
	}
	params := []any{map[string]any{"blockStateCalls": []any{map[string]any{"calls": []any{call}}}, "traceTransfers": true, "validation": false}, "latest"}
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "eth_simulateV1", "params": params})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.ReplaceAll(s.base, "{network}", nw)+"/v2/"+s.key, bytes.NewReader(body))
	if err != nil {
		return risk.Result{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.http.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // never include the URL: it carries the key
		}
		return risk.Result{}, fmt.Errorf("evm-simulatev1: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != http.StatusOK {
		return risk.Result{}, fmt.Errorf("evm-simulatev1: http %d", resp.StatusCode)
	}
	var env struct {
		Result []struct {
			Calls []struct {
				Status  string   `json:"status"`
				GasUsed string   `json:"gasUsed"`
				Logs    []rpcLog `json:"logs"`
				Error   *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"calls"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(b, &env); err != nil {
		return risk.Result{}, err
	}
	if env.Error != nil {
		m := strings.ToLower(env.Error.Message)
		if env.Error.Code == -32601 || strings.Contains(m, "not supported") || strings.Contains(m, "does not exist") || strings.Contains(m, "not found") {
			return risk.Result{}, risk.ErrUnsupported
		}
		return risk.Result{}, fmt.Errorf("evm-simulatev1: %s", env.Error.Message)
	}
	if len(env.Result) != 1 || len(env.Result[0].Calls) != 1 {
		return risk.Result{}, errors.New("evm-simulatev1: unexpected result shape")
	}
	c := env.Result[0].Calls[0]
	r := risk.Result{}
	if g := strings.TrimPrefix(c.GasUsed, "0x"); g != "" {
		r.GasUsed, _ = strconv.ParseUint(g, 16, 64)
	}
	if c.Status != "0x1" {
		r.Reverted = true
		if c.Error != nil {
			r.Error = c.Error.Message
		} else {
			r.Error = "execution reverted"
		}
		return r, nil
	}
	for _, l := range c.Logs {
		if ch, warn, ok := decodeLog(l); ok {
			r.Changes = append(r.Changes, ch)
			if warn != "" {
				r.Warnings = append(r.Warnings, warn)
			}
		}
	}
	return r, nil
}

// decodeLog maps one log to an asset change (and an optional warning). Unknown logs are skipped.
func decodeLog(l rpcLog) (risk.AssetChange, string, bool) {
	if len(l.Topics) == 0 {
		return risk.AssetChange{}, "", false
	}
	addr := strings.ToLower(l.Address)
	t0 := strings.ToLower(l.Topics[0])
	topicAddr := func(i int) string {
		t := strings.ToLower(l.Topics[i])
		if len(t) != 66 {
			return ""
		}
		return "0x" + t[26:]
	}
	words := splitWords(l.Data)
	switch {
	case t0 == topicTransfer && len(l.Topics) == 3 && len(words) >= 1: // ERC-20 (or the native pseudo-token under traceTransfers)
		ch := risk.AssetChange{AssetRef: addr, Kind: "token", ChangeType: "transfer", From: topicAddr(1), To: topicAddr(2), AmountRaw: dec(words[0]), Decimals: -1}
		if addr == nativePseudo {
			ch.AssetRef, ch.Kind, ch.Decimals = "native", "native", 18
		}
		return ch, "", true
	case t0 == topicTransfer && len(l.Topics) == 4: // ERC-721
		return risk.AssetChange{AssetRef: addr, Kind: "nft", ChangeType: "transfer", From: topicAddr(1), To: topicAddr(2), AmountRaw: "1", TokenID: dec(strings.TrimPrefix(l.Topics[3], "0x")), Decimals: 0}, "", true
	case t0 == topicTransferSingle && len(l.Topics) == 4 && len(words) >= 2: // ERC-1155
		return risk.AssetChange{AssetRef: addr, Kind: "multi", ChangeType: "transfer", From: topicAddr(2), To: topicAddr(3), AmountRaw: dec(words[1]), TokenID: dec(words[0]), Decimals: 0}, "", true
	case t0 == topicApproval && len(l.Topics) == 3 && len(words) >= 1: // ERC-20 approve
		amt := dec(words[0])
		warn := "approval"
		if amt == maxUint256 {
			warn = "unlimited_approval"
		}
		return risk.AssetChange{AssetRef: addr, Kind: "token", ChangeType: "approve", From: topicAddr(1), To: topicAddr(2), AmountRaw: amt, Decimals: -1}, warn, true
	case t0 == topicApproval && len(l.Topics) == 4: // ERC-721 approve of one token
		return risk.AssetChange{AssetRef: addr, Kind: "nft", ChangeType: "approve", From: topicAddr(1), To: topicAddr(2), AmountRaw: "1", TokenID: dec(strings.TrimPrefix(l.Topics[3], "0x")), Decimals: 0}, "approval", true
	case t0 == topicApprovalForAll && len(l.Topics) == 3 && len(words) >= 1: // setApprovalForAll
		if dec(words[0]) == "0" {
			return risk.AssetChange{}, "", false // revoking is not a risk
		}
		return risk.AssetChange{AssetRef: addr, Kind: "nft", ChangeType: "approve", From: topicAddr(1), To: topicAddr(2), AmountRaw: maxUint256, Decimals: 0}, "unlimited_approval", true
	}
	return risk.AssetChange{}, "", false
}

func splitWords(data string) []string {
	d := strings.TrimPrefix(strings.ToLower(data), "0x")
	var out []string
	for len(d) >= 64 {
		out = append(out, d[:64])
		d = d[64:]
	}
	return out
}

// dec renders a hex word as a decimal string ("0" for anything unparsable).
func dec(h string) string {
	n, ok := new(big.Int).SetString(strings.TrimPrefix(strings.ToLower(h), "0x"), 16)
	if !ok {
		return "0"
	}
	return n.String()
}

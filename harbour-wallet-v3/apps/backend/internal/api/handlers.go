package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"harbour/backend/internal/core/rpc"
	"harbour/backend/internal/store"
)

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	d := deviceFrom(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"device_id":  d.ID,
		"quota_tier": d.Tier,
		"quotas":     s.quotas(d.Tier),
		"chains":     s.cfg.ChainNames(),
	})
}

type addressView struct {
	Chain         string `json:"chain"`
	Address       string `json:"address"`
	BackfillState string `json:"backfill_state"`
	Synced        bool   `json:"synced"`
}

func view(t store.TrackedAddress) addressView {
	return addressView{Chain: t.Chain, Address: t.Address, BackfillState: t.BackfillState,
		Synced: t.SyncedTo != nil}
}

func (s *Server) handleListAddresses(w http.ResponseWriter, r *http.Request) {
	d := deviceFrom(r.Context())
	rows, err := s.opt.Store.DeviceAddresses(r.Context(), s.opt.LinkCrypto, d.ID)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	out := make([]addressView, 0, len(rows))
	for _, t := range rows {
		out = append(out, view(t))
	}
	writeJSON(w, http.StatusOK, map[string]any{"addresses": out})
}

type putAddressesReq struct {
	Add    []store.AddressRef `json:"add"`
	Remove []store.AddressRef `json:"remove"`
}

// AddressAddedEvent is published on address.added for the indexer.
type AddressAddedEvent struct {
	TrackedAddressID int64  `json:"tracked_address_id"`
	Chain            string `json:"chain"`
	Address          string `json:"address"`
	DenyBackfill     bool   `json:"deny_backfill"`
}

func (s *Server) handlePutAddresses(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	d := deviceFrom(ctx)
	var req putAddressesReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request.", false)
		return
	}
	if len(req.Add)+len(req.Remove) == 0 || len(req.Add)+len(req.Remove) > 100 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Send between 1 and 100 address changes.", false)
		return
	}
	norm := func(in []store.AddressRef) ([]store.AddressRef, bool) {
		out := make([]store.AddressRef, 0, len(in))
		seen := map[store.AddressRef]bool{}
		for _, a := range in {
			n, err := s.normalizeAddress(a.Chain, a.Address)
			if err != nil {
				writeErr(w, http.StatusBadRequest, "bad_address", "One of the addresses or networks isn't valid.", false)
				return nil, false
			}
			ref := store.AddressRef{Chain: a.Chain, Address: n}
			if !seen[ref] {
				seen[ref] = true
				out = append(out, ref)
			}
		}
		return out, true
	}
	add, ok := norm(req.Add)
	if !ok {
		return
	}
	rem, ok := norm(req.Remove)
	if !ok {
		return
	}
	// BUG-01: budget first (refused before anything changes), then removals and additions in one transaction; the budget is refunded
	// when the transaction refuses the request.
	var charged int64
	bfKey := "hb:bf:" + s.devTag(d.ID)
	if len(add) > 0 {
		// Backfills cost provider budget: cap new ones per device per day.
		n, err := s.opt.Store.CountUntracked(ctx, add, s.deny)
		if err != nil {
			s.internalErr(w, r, err)
			return
		}
		if n > 0 {
			ok, err := s.dailyCounter(ctx, bfKey, int64(n), s.tier(d.Tier).BackfillsPerDay)
			if err != nil {
				s.internalErr(w, r, err)
				return
			}
			if !ok {
				writeErr(w, http.StatusTooManyRequests, "backfill_quota", "You've added many new addresses today. Please try again tomorrow.", true)
				return
			}
			charged = int64(n)
		}
	}
	rows, created, removed, err := s.opt.Store.ReplaceDeviceAddresses(ctx, s.opt.LinkCrypto, d.ID, rem, add, s.deny, s.tier(d.Tier).MaxAddresses)
	if err != nil {
		s.refundDaily(ctx, bfKey, charged)
		if errors.Is(err, store.ErrQuota) {
			writeErr(w, http.StatusForbidden, "quota_exceeded", "You've reached the maximum number of tracked addresses.", false)
			return
		}
		s.internalErr(w, r, err)
		return
	}
	for _, t := range created {
		b, _ := json.Marshal(AddressAddedEvent{TrackedAddressID: t.ID, Chain: t.Chain, Address: t.Address, DenyBackfill: t.DenyBackfill})
		if err := s.opt.Events.Publish(ctx, "address.added", b); err != nil {
			s.opt.Log.Warn("publish address.added failed", "err", err)
		}
	}
	s.syncPushRoutes(ctx, d.ID)
	out := make([]addressView, 0, len(rows))
	for _, t := range rows {
		out = append(out, view(t))
	}
	writeJSON(w, http.StatusOK, map[string]any{"added": out, "removed": removed})
}

// handleRPC forwards allow-listed read calls to rpc-gateway as user-facing
// (hedging allowed). Never an open proxy.
func (s *Server) handleRPC(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	d := deviceFrom(ctx)
	chainName := chi.URLParam(r, "chain")
	chainCfg, known := s.cfg.Chains[chainName]
	if !known {
		writeErr(w, http.StatusNotFound, "unknown_chain", "This network isn't supported.", false)
		return
	}
	solana := chainCfg.Family == "solana"
	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request.", false)
		return
	}
	var reqs []rpc.Request
	trimmed := bytes.TrimSpace(body)
	isBatch := len(trimmed) > 0 && trimmed[0] == '['
	if isBatch {
		err = json.Unmarshal(trimmed, &reqs)
	} else {
		var one rpc.Request
		err = json.Unmarshal(trimmed, &one)
		reqs = []rpc.Request{one}
	}
	if err != nil || len(reqs) == 0 || len(reqs) > s.cfg.Gateway.MaxBatch {
		writeJSON(w, http.StatusOK, rpc.NewGatewayError(nil, rpc.CodeBadRequest, "bad_request", "Invalid request", false, nil))
		return
	}
	for i, q := range reqs {
		allowed := s.rpcAllow[q.Method]
		if solana {
			// Solana networks: the wallet's own read set plus sendTransaction (broadcast by rpc-gateway like a raw EVM tx).
			// getProgramAccounts is limited to the Stake-program lookup the wallet makes (boundedSolana).
			allowed = solProxyMethods[q.Method] && boundedSolana(rpcCall{Method: q.Method, Params: q.Params}) == nil
		}
		if !allowed {
			writeJSON(w, http.StatusOK, rpc.NewGatewayError(q.ID, rpc.CodeMethodNotAllowed, "method_not_allowed",
				"Method not available", false, nil))
			return
		}
		if q.Method == "eth_getLogs" {
			// Guards and node must read the same filter: rebuild it strictly (duplicate or differently-cased keys are refused).
			p, ok := canonLogFilter(q.Params)
			if !ok || !filteredLogs(p) {
				writeJSON(w, http.StatusOK, rpc.NewGatewayError(q.ID, rpc.CodeBadRequest, "bad_request",
					"eth_getLogs needs an address or topic filter", false, nil))
				return
			}
			reqs[i].Params = p
		}
	}
	// Forward what was checked, never the caller's bytes (the same rule the third-party gateway follows).
	if isBatch {
		trimmed, err = json.Marshal(reqs)
	} else {
		trimmed, err = json.Marshal(reqs[0])
	}
	if err != nil {
		writeJSON(w, http.StatusOK, rpc.NewGatewayError(nil, rpc.CodeBadRequest, "bad_request", "Invalid request", false, nil))
		return
	}
	ok, err := s.counter(ctx, "hb:rlrpc:"+s.devTag(d.ID), int64(len(reqs)), s.tier(d.Tier).RPCPerMinute)
	if err != nil {
		s.internalErr(w, r, err)
		return
	}
	if !ok {
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, rpc.NewGatewayError(reqs[0].ID, rpc.CodeRateLimited, "rate_limited",
			"Network busy, retrying", true, nil))
		return
	}
	greq, _ := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(s.opt.GatewayURL, "/")+"/rpc/"+chainName, bytes.NewReader(trimmed))
	greq.Header.Set("Content-Type", "application/json")
	greq.Header.Set("X-HB-Priority", "user")
	if sess := r.Header.Get("X-HB-Session"); sess != "" && len(sess) <= 64 {
		greq.Header.Set("X-HB-Session", d.ID+":"+sess)
	}
	if s.opt.GatewayToken != "" {
		greq.Header.Set("Authorization", "Bearer "+s.opt.GatewayToken)
	}
	resp, err := s.http.Do(greq)
	if err != nil {
		s.opt.Log.Warn("rpc-gateway unreachable", "err", err)
		writeJSON(w, http.StatusOK, rpc.NewGatewayError(reqs[0].ID, rpc.CodeUpstreamsUnavailable, "gateway_unavailable",
			"Network busy, retrying", true, nil))
		return
	}
	defer resp.Body.Close()
	// Cap what one call can pull through the API, and drop gateway internals (which upstream keys were tried).
	out, err := io.ReadAll(io.LimitReader(resp.Body, maxRPCResponse+1))
	if err != nil || len(out) > maxRPCResponse {
		writeJSON(w, http.StatusOK, rpc.NewGatewayError(reqs[0].ID, rpc.CodeBadRequest, "response_too_large",
			"This request returns too much data. Ask for a smaller range.", false, nil))
		return
	}
	out = stripGatewayInternals(out)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	w.Write(out)
}

// filteredLogs reports whether an eth_getLogs call names an address or at least one non-null topic. Unfiltered log
// queries return every event of every contract in the range (megabytes per block on busy chains). The block range itself
// is capped by rpc-gateway, which never splits user-facing requests.
func filteredLogs(params json.RawMessage) bool {
	var p []struct {
		Address json.RawMessage   `json:"address"`
		Topics  []json.RawMessage `json:"topics"`
	}
	if json.Unmarshal(params, &p) != nil || len(p) != 1 {
		return false
	}
	// BUG-02: a filter counts only when it names at least one concrete value. Nodes treat null, [] and OR-lists of nulls ([null],
	// [null,null]) as wildcards, so those must not satisfy "an address or a topic is required".
	if hasConcrete(p[0].Address) {
		return true
	}
	for _, t := range p[0].Topics {
		if hasConcrete(t) {
			return true
		}
	}
	return false
}

// hasConcrete reports whether a JSON log-filter value (a string or an OR-list of strings) contains at least one non-empty string.
func hasConcrete(raw json.RawMessage) bool {
	var v any
	if len(bytes.TrimSpace(raw)) == 0 || json.Unmarshal(raw, &v) != nil {
		return false
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x) != ""
	case []any:
		for _, e := range x {
			if s, ok := e.(string); ok && strings.TrimSpace(s) != "" {
				return true
			}
		}
	}
	return false
}

// maxRPCResponse bounds one /v1/rpc response (a single eth_getLogs chunk or a batch of reads).
const maxRPCResponse = 8 << 20

// stripGatewayInternals removes error.data.upstreamsTried (provider topology) from a single or batch JSON-RPC reply.
func stripGatewayInternals(b []byte) []byte {
	if !bytes.Contains(b, []byte(`"upstreamsTried"`)) {
		return b
	}
	var v any
	if json.Unmarshal(b, &v) != nil {
		return b
	}
	clean := func(m any) {
		if obj, ok := m.(map[string]any); ok {
			if e, ok := obj["error"].(map[string]any); ok {
				if d, ok := e["data"].(map[string]any); ok {
					delete(d, "upstreamsTried")
				}
			}
		}
	}
	if arr, ok := v.([]any); ok {
		for _, m := range arr {
			clean(m)
		}
	} else {
		clean(v)
	}
	if nb, err := json.Marshal(v); err == nil {
		return nb
	}
	return b
}

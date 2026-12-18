//go:build live

// Live check against the real node (ALCHEMY_API_KEY in the environment). Simulation only: nothing is signed or sent.
//
//	ALCHEMY_API_KEY=... go test -tags live -count=1 -v ./adapters/risk/simulatev1
package simulatev1_test

import (
	"context"
	"os"
	"testing"

	"harbour/backend/adapters/risk/simulatev1"
	"harbour/backend/internal/core/risk"
)

func TestLiveSimulateV1(t *testing.T) {
	if os.Getenv("ALCHEMY_API_KEY") == "" {
		t.Skip("ALCHEMY_API_KEY not set")
	}
	s, err := simulatev1.New(risk.SimulatorConfig{Getenv: os.Getenv, Chains: map[string]map[string]string{
		"ethereum": {"network": "eth-mainnet"}, "sepolia": {"network": "eth-sepolia"}, "base-sepolia": {"network": "base-sepolia"}}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	const rich = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045" // a well-known funded mainnet address; simulation only
	// WETH deposit of 0.001 ETH: the native coin leaves the sender
	r, err := s.Simulate(ctx, "ethereum", map[string]any{"from": rich, "to": "0xC02aaA39b223FE8D050e5C4F27eAD9083C756Cc2", "value": "0x38d7ea4c68000", "data": "0xd0e30db0"})
	if err != nil || r.Reverted {
		t.Fatalf("weth deposit: %+v %v", r, err)
	}
	native := false
	for _, c := range r.Changes {
		if c.Kind == "native" && c.From == rich && c.AmountRaw == "1000000000000000" {
			native = true
		}
	}
	if !native {
		t.Fatalf("native outflow not reported: %+v", r.Changes)
	}
	t.Logf("weth deposit: gas=%d changes=%d", r.GasUsed, len(r.Changes))
	// unlimited USDC approval is flagged
	approve := "0x095ea7b3" + "0000000000000000000000001111111111111111111111111111111111111111" + "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
	r, err = s.Simulate(ctx, "ethereum", map[string]any{"from": rich, "to": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "data": approve})
	if err != nil || r.Reverted || len(r.Warnings) == 0 || r.Warnings[0] != "unlimited_approval" {
		t.Fatalf("approval: %+v %v", r, err)
	}
	t.Logf("usdc approve: warnings=%v", r.Warnings)
	// testnets offer the method too
	for _, ch := range []string{"sepolia", "base-sepolia"} {
		r, err := s.Simulate(ctx, ch, map[string]any{"from": "0xb1CEB3252b7107dD7127B23C6F49133e34f1dc63", "to": "0x000000000000000000000000000000000000dEaD", "value": "0x0"})
		if err != nil || r.Reverted {
			t.Fatalf("%s: %+v %v", ch, r, err)
		}
		t.Logf("%s: ok gas=%d", ch, r.GasUsed)
	}
}

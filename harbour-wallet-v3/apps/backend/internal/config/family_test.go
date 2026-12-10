package config

import (
	"strings"
	"testing"
)

func TestValidateFamilies(t *testing.T) {
	base := func(ch Chain) *Config {
		return &Config{
			Chains:    map[string]Chain{"x": ch},
			Providers: map[string]Provider{"public": {Adapter: "url", Keys: []Key{{ID: "public"}}}},
			Sources:   map[string]SourceDef{"alchemy": {}},
			API:       API{DefaultTier: "d", Tiers: map[string]Tier{"d": {}}},
		}
	}
	up := []UpstreamRef{{Provider: "public", Key: "public", URL: "https://api.devnet.solana.com"}}
	if err := base(Chain{Family: "solana", Upstreams: up}).validate(); err != nil {
		t.Fatalf("solana rejected: %v", err)
	}
	if err := base(Chain{Family: "solana", Upstreams: up, Sources: map[string]map[string]string{"alchemy": {}}}).validate(); err == nil || !strings.Contains(err.Error(), "cannot have sources") {
		t.Fatalf("solana with an indexer source accepted: %v", err)
	}
	if err := base(Chain{Family: "bitcoin", Upstreams: up}).validate(); err == nil {
		t.Fatal("unknown family accepted")
	}
	c := base(Chain{Family: "solana", Upstreams: up})
	res, _ := c.Upstreams("x", func(string) string { return "" })
	if len(res) != 1 || res[0].Config.Family != "solana" {
		t.Fatalf("family not passed to the upstream: %+v", res)
	}
}

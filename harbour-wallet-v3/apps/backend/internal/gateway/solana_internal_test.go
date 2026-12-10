package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"testing"
)

func TestBase58KnownVectors(t *testing.T) {
	if got := base58Encode([]byte("Hello World")); got != "JxF12TrwUP45BMd" {
		t.Fatalf("encode = %q", got)
	}
	if got := base58Encode([]byte{0, 0, 1}); got != "112" {
		t.Fatalf("leading zeros = %q", got)
	}
	for _, s := range []string{"JxF12TrwUP45BMd", "112", "11111111111111111111111111111111"} {
		b, ok := base58Decode(s)
		if !ok || base58Encode(b) != s {
			t.Fatalf("round trip %q: %v %q", s, ok, base58Encode(b))
		}
	}
	if _, ok := base58Decode("0OIl"); ok {
		t.Fatal("invalid alphabet accepted")
	}
}

func solTx(nsig int) ([]byte, []byte) {
	sig := bytes.Repeat([]byte{7}, 64)
	sig[0] = 9
	tx := []byte{byte(nsig)}
	tx = append(tx, sig...)
	for i := 1; i < nsig; i++ {
		tx = append(tx, bytes.Repeat([]byte{1}, 64)...)
	}
	tx = append(tx, 0x80, 1, 0, 1, 2, 3) // some message bytes
	return tx, sig
}

func TestSolanaTxSignature(t *testing.T) {
	tx, sig := solTx(2)
	want := base58Encode(sig)
	p := func(v ...any) []json.RawMessage {
		var out []json.RawMessage
		for _, x := range v {
			b, _ := json.Marshal(x)
			out = append(out, b)
		}
		return out
	}
	if got, ok := solanaTxSignature(p(base64.StdEncoding.EncodeToString(tx), map[string]any{"encoding": "base64"})); !ok || got != want {
		t.Fatalf("base64: %q %v", got, ok)
	}
	if got, ok := solanaTxSignature(p(base58Encode(tx))); !ok || got != want {
		t.Fatalf("default base58: %q %v", got, ok)
	}
	if got, ok := solanaTxSignature(p(base58Encode(tx), map[string]any{"encoding": "base58", "skipPreflight": true})); !ok || got != want {
		t.Fatalf("base58: %q %v", got, ok)
	}
	for name, ps := range map[string][]json.RawMessage{
		"empty":        nil,
		"not a string": p(42),
		"bad base64":   p("%%%", map[string]any{"encoding": "base64"}),
		"bad encoding": p(base58Encode(tx), map[string]any{"encoding": "hex"}),
		"no signature": p(base64.StdEncoding.EncodeToString([]byte{0, 1, 2}), map[string]any{"encoding": "base64"}),
		"truncated":    p(base64.StdEncoding.EncodeToString(tx[:40]), map[string]any{"encoding": "base64"}),
	} {
		if _, ok := solanaTxSignature(ps); ok {
			t.Fatalf("%s accepted", name)
		}
	}
}

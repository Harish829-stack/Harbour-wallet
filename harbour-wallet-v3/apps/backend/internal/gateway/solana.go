package gateway

import (
	"encoding/base64"
	"encoding/json"
	"math/big"
)

const b58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

var b58Index = func() [256]int {
	var t [256]int
	for i := range t {
		t[i] = -1
	}
	for i := 0; i < len(b58Alphabet); i++ {
		t[b58Alphabet[i]] = i
	}
	return t
}()

func base58Encode(b []byte) string {
	zeros := 0
	for zeros < len(b) && b[zeros] == 0 {
		zeros++
	}
	n := new(big.Int).SetBytes(b)
	radix, mod := big.NewInt(58), new(big.Int)
	var out []byte
	for n.Sign() > 0 {
		n.DivMod(n, radix, mod)
		out = append(out, b58Alphabet[mod.Int64()])
	}
	for i := 0; i < zeros; i++ {
		out = append(out, '1')
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return string(out)
}

func base58Decode(s string) ([]byte, bool) {
	if s == "" || len(s) > 4096 {
		return nil, false
	}
	n, radix := new(big.Int), big.NewInt(58)
	zeros := 0
	for zeros < len(s) && s[zeros] == '1' {
		zeros++
	}
	for i := 0; i < len(s); i++ {
		v := b58Index[s[i]]
		if v < 0 {
			return nil, false
		}
		n.Mul(n, radix).Add(n, big.NewInt(int64(v)))
	}
	return append(make([]byte, zeros), n.Bytes()...), true
}

// solanaTxSignature returns the base58 first signature of a sendTransaction call: params [tx, {"encoding": "base64"|"base58"}]
// (base58 when no encoding is given, as the Solana RPC does). A wire transaction starts with a compact-u16 signature count
// followed by 64-byte signatures; the first one is the transaction id the node returns.
func solanaTxSignature(params []json.RawMessage) (string, bool) {
	if len(params) == 0 {
		return "", false
	}
	var enc string
	if err := json.Unmarshal(params[0], &enc); err != nil || enc == "" {
		return "", false
	}
	encoding := "base58"
	if len(params) > 1 {
		var opt struct {
			Encoding string `json:"encoding"`
		}
		if json.Unmarshal(params[1], &opt) == nil && opt.Encoding != "" {
			encoding = opt.Encoding
		}
	}
	var raw []byte
	switch encoding {
	case "base64":
		b, err := base64.StdEncoding.DecodeString(enc)
		if err != nil {
			return "", false
		}
		raw = b
	case "base58":
		b, ok := base58Decode(enc)
		if !ok {
			return "", false
		}
		raw = b
	default:
		return "", false
	}
	// compact-u16 signature count
	count, off := 0, 0
	for shift := 0; off < len(raw) && off < 3; shift += 7 {
		c := int(raw[off])
		off++
		count |= (c & 0x7f) << shift
		if c&0x80 == 0 {
			break
		}
	}
	if count < 1 || len(raw) < off+64*count {
		return "", false
	}
	return base58Encode(raw[off : off+64]), true
}

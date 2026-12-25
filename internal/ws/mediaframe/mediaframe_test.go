package mediaframe

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"math/big"
	"slices"
	"testing"
)

// mlsWire is a handshake with the framing of an MLSMessage of the given wire
// format, followed by n opaque bytes.
func mlsWire(format byte, n int) []byte {
	return append([]byte{0, mlsVersion10, 0, format}, make([]byte, n)...)
}

// keyPackageWire is a key package of n bytes as far as the server reads it: the
// header and the three keys, followed by opaque bytes.
func keyPackageWire(initKey, encryptionKey, signatureKey []byte, n int) []byte {
	b := []byte{0, mlsVersion10, 0, mlsKeyPackage, 0, 1, 0, 1}
	for _, key := range [][]byte{initKey, encryptionKey, signatureKey} {
		b = append(append(b, byte(len(key))), key...)
	}
	return append(b, make([]byte, max(0, n-len(b)))...)
}

var anyKey = bytes.Repeat([]byte{9}, 32)

// sizedWire is a heartbeat or capability message ('M' + kind) of n bytes.
func sizedWire(kind byte, n int) []byte {
	b := make([]byte, n)
	b[0], b[1] = 'M', kind
	return b
}

func TestWellFormedHandshakeAcceptsOnlyTheProtocolsMessages(t *testing.T) {
	for name, tc := range map[string]struct {
		wire []byte
		ok   bool
	}{
		"key package":            {keyPackageWire(anyKey, anyKey, anyKey, 370), true},
		"welcome":                {mlsWire(mlsWelcome, 100), true},
		"public message":         {mlsWire(mlsPublicMessage, 100), true},
		"heartbeat":              {sizedWire('H', heartbeatBytes), true},
		"capability":             {sizedWire('C', capabilityBytes), true},
		"private message":        {mlsWire(2, 100), false},
		"group info":             {mlsWire(4, 100), false},
		"reserved wire format":   {mlsWire(0, 100), false},
		"unknown wire format":    {mlsWire(9, 100), false},
		"other protocol version": {append([]byte{0, 2, 0, mlsKeyPackage}, 1, 2), false},
		"truncated header":       {[]byte{0, 1, 0}, false},
		"empty":                  {nil, false},
		"short heartbeat":        {sizedWire('H', heartbeatBytes-1), false},
		"long heartbeat":         {sizedWire('H', heartbeatBytes+1), false},
		"short capability":       {sizedWire('C', capabilityBytes-1), false},
		"unknown magic":          {sizedWire('X', 80), false},
		"text":                   {[]byte("hello world"), false},
	} {
		if got := WellFormedHandshake(tc.wire); got != tc.ok {
			t.Errorf("%s: WellFormedHandshake = %v, want %v", name, got, tc.ok)
		}
	}
}

// number is n as a key: the lowest byte first.
func number(n *big.Int) []byte {
	b := n.FillBytes(make([]byte, 32))
	slices.Reverse(b)
	return b
}

func withHighestBit(key []byte) []byte {
	key = bytes.Clone(key)
	key[31] |= 0x80
	return key
}

func TestKeyPackageKeys(t *testing.T) {
	p := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))
	fieldPlus := func(n int64) []byte { return number(new(big.Int).Add(p, big.NewInt(n))) }
	key := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	check := func(what string, k []byte, encryption, signature bool) {
		t.Helper()
		for name, tc := range map[string]struct {
			wire []byte
			want bool
		}{
			"init key":       {keyPackageWire(k, anyKey, anyKey, 370), encryption},
			"encryption key": {keyPackageWire(anyKey, k, anyKey, 370), encryption},
			"signature key":  {keyPackageWire(anyKey, anyKey, k, 370), signature},
		} {
			if got := WellFormedHandshake(tc.wire); got != tc.want {
				t.Errorf("%s as the %s: relayed = %v, want %v", what, name, got, tc.want)
			}
		}
	}
	for _, n := range []int64{0, 1} {
		k := number(big.NewInt(n))
		check("a small number", k, false, false)
		check("a small number with the highest bit", withHighestBit(k), false, false)
	}
	for n := int64(-1); n < 19; n++ {
		check("the field and more", fieldPlus(n), false, false)
		check("the field and more with the highest bit", withHighestBit(fieldPlus(n)), false, false)
	}
	for _, k := range []string{"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"} {
		check("an X25519 point of order 8", key(k), false, true)
	}
	for _, k := range []string{"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"} {
		check("an Ed25519 point of order 8", key(k), true, false)
		check("an Ed25519 point of order 8 with the other sign", withHighestBit(key(k)), false, false)
	}
	for _, k := range [][]byte{nil, make([]byte, 5), bytes.Repeat([]byte{9}, 31), bytes.Repeat([]byte{9}, 33)} {
		check("another length", k, false, false)
	}
	check("two below the field", fieldPlus(-2), true, true)
	check("any key", anyKey, true, true)
	check("the other sign", withHighestBit(anyKey), false, true)
}

func TestKeyPackageKeysThatAreMade(t *testing.T) {
	for range 200 {
		signature, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		encryption, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if u := encryption.PublicKey().Bytes(); !WellFormedHandshake(keyPackageWire(u, u, signature, 370)) {
			t.Fatalf("a package with the keys %x and %x is refused", u, signature)
		}
	}
}

func TestKeyPackageSize(t *testing.T) {
	for n, want := range map[int]bool{keyPackageMaxBytes: true, keyPackageMaxBytes + 1: false} {
		if got := WellFormedHandshake(keyPackageWire(anyKey, anyKey, anyKey, n)); got != want {
			t.Errorf("a package of %d bytes: WellFormedHandshake = %v, want %v", n, got, want)
		}
	}
	whole := keyPackageWire(anyKey, anyKey, anyKey, 0)
	for n := range whole {
		if WellFormedHandshake(whole[:n]) {
			t.Errorf("a package cut off after %d bytes is relayed", n)
		}
	}
}

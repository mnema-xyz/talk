package mediaframe

import (
	"bytes"
	"encoding/hex"
	"testing"
)

// mlsWire is a handshake with the framing of an MLSMessage of the given wire
// format, followed by n opaque bytes.
func mlsWire(format byte, n int) []byte {
	return append([]byte{0, mlsVersion10, 0, format}, make([]byte, n)...)
}

// keyPackageWire is a key package of n bytes as far as the server reads it: the
// header and the two keys, followed by opaque bytes.
func keyPackageWire(initKey, leafKey []byte, n int) []byte {
	b := []byte{0, mlsVersion10, 0, mlsKeyPackage, 0, 1, 0, 1, byte(len(initKey))}
	b = append(append(b, initKey...), byte(len(leafKey)))
	b = append(b, leafKey...)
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
		"key package":            {keyPackageWire(anyKey, anyKey, 370), true},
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

func TestWellFormedHandshakeRefusesKeyPackagesNobodyCanUse(t *testing.T) {
	key := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var unusable [][]byte
	for k := range smallOrder {
		highestBit := key(k)
		highestBit[31] |= 0x80
		unusable = append(unusable, key(k), highestBit)
	}
	for k := range refusedByFirefox {
		unusable = append(unusable, key(k))
		without := key(k)
		without[31] &= 0x7f
		if !WellFormedHandshake(keyPackageWire(anyKey, without, 370)) {
			t.Errorf("a package with the key %x is refused", without)
		}
	}
	unusable = append(unusable, nil, make([]byte, 5), bytes.Repeat([]byte{9}, 31), bytes.Repeat([]byte{9}, 33))
	for _, k := range unusable {
		if WellFormedHandshake(keyPackageWire(anyKey, k, 370)) {
			t.Errorf("a package with the leaf key %x is relayed", k)
		}
		if WellFormedHandshake(keyPackageWire(k, anyKey, 370)) {
			t.Errorf("a package with the init key %x is relayed", k)
		}
	}
	for n, want := range map[int]bool{keyPackageMaxBytes: true, keyPackageMaxBytes + 1: false} {
		if got := WellFormedHandshake(keyPackageWire(anyKey, anyKey, n)); got != want {
			t.Errorf("a package of %d bytes: WellFormedHandshake = %v, want %v", n, got, want)
		}
	}
	whole := keyPackageWire(anyKey, anyKey, 0)
	for n := range whole {
		if WellFormedHandshake(whole[:n]) {
			t.Errorf("a package cut off after %d bytes is relayed", n)
		}
	}
}

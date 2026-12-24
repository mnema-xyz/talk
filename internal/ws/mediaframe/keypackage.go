package mediaframe

import (
	"encoding/hex"
	"strings"
)

// Members do not use a key package with a key that some browser cannot encrypt
// to, or an unusually large one (web/src/lib/media, groupUsable.ts and
// usableKey.ts, whose list of keys this repeats), so it is not relayed.
const (
	// Ours take 358 to 524 bytes; the members' own limit is lower.
	keyPackageMaxBytes = 1024
	// RFC 9420, section 10: behind the message's header and the version and
	// suite of the package come the init key and the key of its leaf, each a
	// length and its bytes.
	initKeyAt = 8
	leafKeyAt = initKeyAt + 1 + x25519Bytes

	x25519Bytes = 32
)

// smallOrder holds the X25519 keys nothing can be encrypted to, with the
// highest bit cleared, which X25519 ignores.
var smallOrder = map[string]bool{
	strings.Repeat("00", 32):                                           true,
	"01" + strings.Repeat("00", 31):                                    true,
	"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800": true,
	"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157": true,
	"ec" + strings.Repeat("ff", 30) + "7f":                             true,
	"ed" + strings.Repeat("ff", 30) + "7f":                             true,
	"ee" + strings.Repeat("ff", 30) + "7f":                             true,
}

// refusedByFirefox holds the keys that only Firefox refuses, exactly as they are.
var refusedByFirefox = map[string]bool{
	"d9" + strings.Repeat("ff", 31):                                    true,
	"da" + strings.Repeat("ff", 31):                                    true,
	"db" + strings.Repeat("ff", 31):                                    true,
	"cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880": true,
	"4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7": true,
}

// usableKeyPackage reports whether every browser can encrypt to both keys of
// the package in raw, and whether it has a usual size.
func usableKeyPackage(raw []byte) bool {
	return len(raw) <= keyPackageMaxBytes && usableKeyAt(raw, initKeyAt) && usableKeyAt(raw, leafKeyAt)
}

func usableKeyAt(raw []byte, at int) bool {
	if len(raw) < at+1+x25519Bytes || raw[at] != x25519Bytes {
		return false
	}
	key := [x25519Bytes]byte(raw[at+1:])
	if refusedByFirefox[hex.EncodeToString(key[:])] {
		return false
	}
	key[x25519Bytes-1] &= 0x7f
	return !smallOrder[hex.EncodeToString(key[:])]
}

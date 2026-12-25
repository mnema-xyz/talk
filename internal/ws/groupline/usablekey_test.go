package groupline

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// keyExample is one line of testdata/keys.json: a key, and whether all members
// can use it as an X25519 and as an Ed25519 key.
type keyExample struct {
	What       string `json:"what"`
	Key        string `json:"key"`
	Encryption bool   `json:"encryption"`
	Signature  bool   `json:"signature"`
}

// number is n as a key: the lowest byte first.
func number(n *big.Int) []byte {
	b := n.FillBytes(make([]byte, keyBytes))
	slices.Reverse(b)
	return b
}

func withHighestBit(key []byte) []byte {
	key = bytes.Clone(key)
	key[keyBytes-1] |= 0x80
	return key
}

func keyExamples(t *testing.T) (all []keyExample) {
	t.Helper()
	fromHex := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	p := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))
	fieldPlus := func(n int64) []byte { return number(new(big.Int).Add(p, big.NewInt(n))) }
	add := func(what string, key []byte, encryption, signature bool) {
		all = append(all, keyExample{what, hex.EncodeToString(key), encryption, signature})
	}
	// With the highest bit an X25519 key is not in the usual form. That of an Ed25519 key is the sign of x.
	both := func(what string, key []byte, encryption, signature bool) {
		add(what, key, encryption, signature)
		add(what+", with the highest bit", withHighestBit(key), false, signature)
	}
	for n := range int64(2) {
		both(fmt.Sprint(n), number(big.NewInt(n)), false, false)
	}
	both("2", number(big.NewInt(2)), true, true)
	both("the field less 2", fieldPlus(-2), true, true)
	both("the field less 1", fieldPlus(-1), false, false)
	for n := range int64(19) {
		both(fmt.Sprintf("the field and %d", n), fieldPlus(n), false, false)
	}
	for _, key := range []string{"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"} {
		both("an X25519 point of order 8", fromHex(key), false, true)
	}
	for _, key := range []string{"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"} {
		both("an Ed25519 point of order 8", fromHex(key), true, false)
	}
	for _, size := range []int{0, 5, 31, 33, 64} {
		add(fmt.Sprintf("%d bytes", size), bytes.Repeat([]byte{9}, size), false, false)
	}
	both("any key", bytes.Repeat([]byte{9}, keyBytes), true, true)
	return all
}

// withKeys is a package with these keys and something behind them.
func withKeys(initKey, encryptionKey, signatureKey []byte) []byte {
	pkg := []byte(packageHeader)
	for _, key := range [][]byte{initKey, encryptionKey, signatureKey} {
		pkg = append(append(pkg, byte(len(key))), key...)
	}
	return append(pkg, make([]byte, 200)...)
}

// takes reports whether a page can come in and ask to be let in with a package.
// Both must have the same answer.
func takes(t *testing.T, pkg []byte) bool {
	t.Helper()
	_, enter := DecodeEnter([]byte(asJSON(t, Enter{Package: pkg})))
	k := newTalk(t, "ben")
	_, offer := k.line.Receive(k.now, k.conns["ben"], KindOffer, []byte(asJSON(t, Offer{Package: pkg})))
	if (enter == nil) != (offer == nil) {
		t.Errorf("a package of %d bytes: coming in with it %v, offering it %v", len(pkg), enter, offer)
	}
	return enter == nil && offer == nil
}

// The web app has the same rule and is held to the same file (usableKey.shared.test.ts).
func TestAPackageIsTakenOnlyWithKeysThatAllMembersCanUse(t *testing.T) {
	checkExample(t, "keys.json", keyExamples(t))
	file, err := os.ReadFile(filepath.Join("testdata", "keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	var examples []keyExample
	if err := json.Unmarshal(file, &examples); err != nil {
		t.Fatal(err)
	}
	good := bytes.Repeat([]byte{9}, keyBytes)
	for _, e := range examples {
		key, err := hex.DecodeString(e.Key)
		if err != nil {
			t.Fatal(err)
		}
		for as, tc := range map[string]struct {
			pkg  []byte
			want bool
		}{
			"init key":       {withKeys(key, good, good), e.Encryption},
			"encryption key": {withKeys(good, key, good), e.Encryption},
			"signature key":  {withKeys(good, good, key), e.Signature},
		} {
			if got := takes(t, tc.pkg); got != tc.want {
				t.Errorf("%s as the %s: taken %t, want %t", e.What, as, got, tc.want)
			}
		}
	}
}

func TestAPackageWithKeysThatWereMadeIsTaken(t *testing.T) {
	for range 200 {
		signature, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		encryption, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if u := encryption.PublicKey().Bytes(); !takes(t, withKeys(u, u, signature)) {
			t.Fatalf("the keys %x and %x are refused", u, signature)
		}
	}
}

func TestWhatIsNoKeyPackageOfThePagesIsNotTaken(t *testing.T) {
	good := bytes.Repeat([]byte{9}, keyBytes)
	whole := withKeys(good, good, good)[:signatureKeyAt+1+keyBytes]
	if !takes(t, whole) {
		t.Fatal("the keys alone are refused")
	}
	for n := range whole {
		if takes(t, whole[:n]) {
			t.Errorf("a package cut off after %d bytes is taken", n)
		}
	}
	for at := range packageHeader {
		other := bytes.Clone(whole)
		other[at] ^= 2
		if takes(t, other) {
			t.Errorf("a package with another byte %d of its header is taken", at)
		}
	}
	// The length of a key can be written in two bytes as well. No page does.
	if long := slices.Insert(bytes.Clone(whole), initKeyAt, 0x40); takes(t, long) {
		t.Error("a key with a longer length is taken")
	}
}

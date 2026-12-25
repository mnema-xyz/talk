// Package grouplinetest makes key packages the server takes, for tests.
package grouplinetest

import "crypto/sha256"

// KeyPackage is a key package as far as the server reads it: the header and
// three keys in the usual form, all of them other ones for another text. The text
// follows them.
func KeyPackage(text string) []byte {
	pkg := []byte{0, 1, 0, 5, 0, 1, 0, 1}
	for _, kind := range []string{"init", "encryption", "signature"} {
		key := sha256.Sum256([]byte(kind + " key of " + text))
		key[31] &= 0x3f // far below 2^255 - 19
		pkg = append(append(pkg, byte(len(key))), key[:]...)
	}
	return append(pkg, text...)
}

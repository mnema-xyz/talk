package grouplinetest

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

func TestAPageCanComeInWithEachPackage(t *testing.T) {
	for _, text := range []string{"", "a", "b", "key package of anna"} {
		pkg := KeyPackage(text)
		body, err := json.Marshal(groupline.Enter{Package: pkg})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := groupline.DecodeEnter(body); err != nil {
			t.Errorf("%q: %v", text, err)
		}
		if !bytes.HasSuffix(pkg, []byte(text)) {
			t.Errorf("%q is not at the end of its package", text)
		}
	}
}

package httpx

import (
	"testing"
)

func TestNameSkeletonFoldsHomoglyphs(t *testing.T) {
	for _, in := range []string{"еveryone", "everyone", "EVERYONE", "evеryоне"[:0] + "εveryοne"} {
		if NameSkeleton(in) != "everyone" {
			t.Fatalf("%q -> %q", in, NameSkeleton(in))
		}
	}
	if NameSkeleton("Straße") != "strasse" {
		t.Fatal("sharp s not folded")
	}
}

func TestNameSkeletonFoldsSmallCapitals(t *testing.T) {
	for in, want := range map[string]string{"ᴇᴠᴇʀʏᴏɴᴇ": "everyone", "ʜᴇʀᴇ": "here", "ᴀᴅᴍɪɴ": "admin"} {
		if got := NameSkeleton(in); got != want {
			t.Fatalf("%q -> %q, want %q", in, got, want)
		}
	}
}

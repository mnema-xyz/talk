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

func TestIsReservedMentionLookalikes(t *testing.T) {
	reserved := []string{
		"everyone", "@here", "ᴇᴠᴇʀʏᴏɴᴇ", // small caps
		"ɛvɛʀyoɴɛ", "e\u0475eryone", "everyoռe", "everyonє", "everyonԑ", "հere",
		"ҽvҽryonҽ", "evɘryone", "ev℮ryone", "everyօne", "@hеre", "evεryone",
	}
	for _, n := range reserved {
		if !IsReservedMention(n) {
			t.Errorf("%q should be reserved", n)
		}
	}
	for _, n := range []string{"everyones", "here2", "hero", "Moderators", "ёжик", "everybody", "日本語の名前"} {
		if IsReservedMention(n) {
			t.Errorf("%q should not be reserved", n)
		}
	}
}

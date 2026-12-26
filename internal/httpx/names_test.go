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

func TestSystemNamesAreRecognisedHoweverTheyAreWritten(t *testing.T) {
	for _, name := range []string{
		"System", "SYSTEM", "system", "s y s t e m", "s.y.s.t.e.m", "_system_", "[System]", "System!", "\u2699\ufe0f System",
		"Mnema Talk", "mnematalk", "MNEMA  TALK", "mnema_talk", "Mnema-Talk", "Mnema\u00a0Talk", "Mnema Talk (System)", "System Mnema Talk",
		"Sys\u200dtem", "Ｓｙｓｔｅｍ", "Ѕуѕтем", "Syst\u0435m", "Syst\u00e9m", "S\u0332ystem", "Mnem\u0430 T\u0430lk",
		"Mnema TaIk", "Mnema Ta\u0406k", "Mnema Ta\u0399k", "Mnema Ta\uff29k", "Mnema Ta1k", "Mnema Ta|k",
		"Mnema Talk\u2122", "System\u2122", "Mnema Talk\u2120", "\u2139\ufe0f System", "Mnema Talk \u2139", "System \u2460", "Mnema Ta\u2160k", // signs beside the name
		"\ua4e2\ua4ec\ua4e2\ua4d4\ua4f0\ua4df", "\ua4e2ystem", // Lisu letters
		"\U0001f182\U0001f188\U0001f182\U0001f183\U0001f174\U0001f17c",      // negative squared
		"\U0001f162\U0001f168\U0001f162\U0001f163\U0001f154\U0001f15c",      // negative circled
		"\U0001f1f8 \U0001f1fe \U0001f1f8 \U0001f1f9 \U0001f1ea \U0001f1f2", // regional indicators
	} {
		if !IsSystemName(name) {
			t.Errorf("%q passes as a name of its own", name)
		}
	}
	for _, name := range []string{
		"", "Mnema", "Talk", "Nora", "Systems", "System admin", "Ecosystem", "Mnema Talk Fan", "Sys", "System 2", "Тест", "\u2699\ufe0f",
		"\u2122", "Nora \u2139\ufe0f", "\U0001f1f8\U0001f1fe", "\U0001f170\U0001f171", "\ua4e2\ua4ec", "Александр", "Светлана", "Дмитрий", "Δημήτρης", "Գևորգ",
	} {
		if IsSystemName(name) {
			t.Errorf("%q is refused", name)
		}
	}
}

// Two options of a poll are the same when their skeletons are (internal/poll):
// a flag is not the two letters it is made of.
func TestAFlagIsNotItsLetters(t *testing.T) {
	if flag := NameSkeleton("\U0001f1e9\U0001f1ea"); flag == NameSkeleton("DE") {
		t.Errorf("the flag folds to %q", flag)
	}
}

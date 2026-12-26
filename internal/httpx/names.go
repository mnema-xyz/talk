package httpx

import (
	"slices"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

const (
	zwnj = 0x200c
	zwj  = 0x200d
	vs16 = 0xfe0f
)

// stripInvisible removes invisible characters (isInvisibleRune) from a name.
// The two joiners are the exception, and only where they do real work:
//   - ZWJ stays between two emoji, or after VS16 or an emoji modifier and
//     before an emoji (family, flag and profession sequences);
//   - ZWNJ stays between two letters of a script that uses it (Arabic, which
//     covers Persian, and the Indic scripts).
//
// Next to Latin, digits or anything else a joiner changes nothing visible, so
// "Ad<ZWJ>min" collapses to "Admin" instead of passing as a different name.
func stripInvisible(s string) string {
	in := []rune(s)
	out := make([]rune, 0, len(in))
	for i, r := range in {
		switch {
		case r == zwj || r == zwnj:
			if i > 0 && i+1 < len(in) && joinerAllowed(r, in[i-1], in[i+1]) {
				out = append(out, r)
			}
		case !isInvisibleRune(r):
			out = append(out, r)
		}
	}
	return string(out)
}

func joinerAllowed(joiner, prev, next rune) bool {
	if joiner == zwj {
		return isEmoji(next) && (isEmoji(prev) || prev == vs16 || isEmojiModifier(prev))
	}
	return joinsAcrossZWNJ(prev) && joinsAcrossZWNJ(next)
}

func isEmojiModifier(r rune) bool { return r >= 0x1f3fb && r <= 0x1f3ff }

// isEmoji approximates Extended_Pictographic, which the standard library does
// not carry: the pictograph blocks plus the few older symbols with an emoji
// presentation.
func isEmoji(r rune) bool {
	switch {
	case r >= 0x1f000 && r <= 0x1faff && !isEmojiModifier(r):
		return true
	case r >= 0x2600 && r <= 0x27bf, r >= 0x2300 && r <= 0x23ff, r >= 0x2b00 && r <= 0x2bff:
		return true
	}
	switch r {
	case 0xa9, 0xae, 0x203c, 0x2049, 0x2122, 0x2139, 0x3030, 0x303d, 0x3297, 0x3299:
		return true
	}
	return false
}

var zwnjScripts = []*unicode.RangeTable{
	unicode.Arabic, unicode.Devanagari, unicode.Bengali, unicode.Gurmukhi, unicode.Gujarati,
	unicode.Oriya, unicode.Tamil, unicode.Telugu, unicode.Kannada, unicode.Malayalam, unicode.Sinhala,
}

func joinsAcrossZWNJ(r rune) bool { return unicode.In(r, zwnjScripts...) }

// confusables maps lower-case letters that read like a Latin letter or digit
// (Cyrillic, Greek and a few Latin variants) to that letter. It is a small
// curated subset of Unicode's confusables, aimed at the names the reserved
// word checks guard (everyone, here, admin, ...), not a full UTS #39 table.
var confusables = map[rune]string{
	// Cyrillic
	'а': "a", 'в': "b", 'е': "e", 'ё': "e", 'з': "3", 'к': "k", 'м': "m", 'н': "h", 'о': "o", 'р': "p",
	'с': "c", 'т': "t", 'у': "y", 'х': "x", 'ь': "b", 'і': "i", 'ї': "i", 'ј': "j", 'ѕ': "s", 'һ': "h",
	'ԁ': "d", 'ԛ': "q", 'ԝ': "w", 'ӏ': "l",
	// Greek
	'α': "a", 'β': "b", 'ε': "e", 'η': "n", 'ι': "i", 'κ': "k", 'ν': "v", 'ο': "o", 'ρ': "p", 'τ': "t",
	'υ': "u", 'χ': "x", 'ω': "w",
	// Latin variants
	'ı': "i", 'ł': "l", 'ø': "o", 'đ': "d", 'ß': "ss", 'ǀ': "l",
	// Small capitals and IPA letters, which NFKC does not fold
	'ᴀ': "a", 'ʙ': "b", 'ᴄ': "c", 'ᴅ': "d", 'ᴇ': "e", 'ꜰ': "f", 'ɢ': "g", 'ʜ': "h", 'ɪ': "i", 'ᴊ': "j",
	'ᴋ': "k", 'ʟ': "l", 'ᴍ': "m", 'ɴ': "n", 'ᴏ': "o", 'ᴘ': "p", 'ʀ': "r", 'ꜱ': "s", 'ᴛ': "t", 'ᴜ': "u",
	'ᴠ': "v", 'ᴡ': "w", 'ʏ': "y", 'ᴢ': "z", 'ɑ': "a", 'ɡ': "g", 'ɩ': "i", 'ɦ': "h", 'ɐ': "a", 'ǝ': "e",
	// Lisu capitals, drawn like the Latin ones
	'ꓢ': "s", 'ꓬ': "y", 'ꓔ': "t", 'ꓰ': "e", 'ꓟ': "m", 'ꓠ': "n", 'ꓮ': "a", 'ꓡ': "l", 'ꓗ': "k", 'ꓳ': "o", 'ꓣ': "r", 'ꓦ': "v", 'ꓧ': "h",
}

// NameSkeleton reduces a name to what it looks like to a reader: compatibility
// forms folded (NFKC), every invisible character and joiner gone, lower case,
// and look-alike Cyrillic, Greek and Latin variants mapped to their Latin
// letter (confusables). Reserved-name and duplicate checks compare skeletons,
// so neither an invisible character nor a homoglyph makes a reserved name look
// different.
func NameSkeleton(s string) string {
	s = norm.NFKC.String(s)
	var b strings.Builder
	for _, r := range s {
		if isInvisibleRune(r) {
			continue
		}
		r = unicode.ToLower(r)
		if m, ok := confusables[r]; ok {
			b.WriteString(m)
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

var reservedMentions = []string{"everyone", "here"}

// IsReservedMention reports whether name reads as @everyone or @here. It
// compares the NameSkeleton, and on top of that treats a name as reserved when
// it is the same length as a reserved word and every position is either that
// word's letter or a non-ASCII letter from a script with Latin look-alikes
// (Latin extensions and IPA, Cyrillic, Greek, Coptic, Armenian, Cherokee),
// with at least one position matching in ASCII. That closes the look-alikes the
// curated confusables table does not list, without a full UTS #39 table; the
// cost is that a name such as "héré" is refused as well. A name written
// entirely in one non-Latin script is not caught here unless the table maps it.
func IsReservedMention(name string) bool {
	return readsAsAny(strings.TrimPrefix(NameSkeleton(name), "@"), reservedMentions)
}

// readsAsAny compares a skeleton with each word the way IsReservedMention
// describes.
func readsAsAny(skeleton string, words []string) bool {
	sk := []rune(skeleton)
	return slices.ContainsFunc(words, func(word string) bool { return readsAs(sk, word) })
}

func readsAs(sk []rune, word string) bool {
	if len(sk) != len(word) {
		return false
	}
	anchored := false
	for i, r := range sk {
		switch {
		case r == rune(word[i]):
			anchored = true
		case r > unicode.MaxASCII && isLatinLookalikeLetter(r):
		default:
			return false
		}
	}
	return anchored
}

// systemNames are the names the server speaks under when it tells a member
// something itself (package sysnotice): "Mnema Talk" with the mark "System",
// alone or together, without what separates the words.
var systemNames = []string{"system", "mnematalk", "mnematalksystem", "systemmnematalk"}

// ErrSystemName refuses such a name. Whoever has one already keeps it.
var ErrSystemName = ErrInvalidInput("this name is reserved for messages from the system")

// IsSystemName reports whether name reads as one of the system's. It compares
// like IsReservedMention, on the letters and digits only, so spaces, dots,
// brackets and symbols make no difference ("S y s t e m", "[System]"). What
// looks like the l of "Talk" counts as one: a capital I of any script, which
// the skeleton has made an i, a 1 and a bar. Letters in black circles or
// squares and those of flags count as the letters, and a sign beside the name,
// such as (TM) or the information sign, as nothing.
func IsSystemName(name string) bool {
	name = strings.Map(plainLetter, name)
	return readsAsSystemName(name) || readsAsSystemName(withoutSigns(name))
}

func readsAsSystemName(name string) bool {
	return readsAsAny(lettersAndDigits(likeL.Replace(NameSkeleton(name))), systemNames)
}

// plainLetter is the letter in a negative circled, negative squared or regional
// indicator letter, which NFKC leaves as they are. NameSkeleton leaves them too:
// there a flag is not its two letters.
func plainLetter(r rune) rune {
	for _, first := range []rune{0x1f150, 0x1f170, 0x1f1e6} {
		if r >= first && r < first+26 {
			return 'a' + r - first
		}
	}
	return r
}

// withoutSigns drops the signs NFKC would turn into letters or digits: a trade
// mark sign becomes "tm", an information sign "i", a circled one "1". A bar
// stays, it reads as an l (likeL).
func withoutSigns(s string) string {
	return strings.Map(func(r rune) rune {
		if r != '|' && (r == 0x2139 || unicode.IsSymbol(r) || unicode.Is(unicode.No, r)) {
			return -1
		}
		return r
	}, s)
}

// likeL folds what reads as an l; no name of the system has an i of its own.
var likeL = strings.NewReplacer("i", "l", "1", "l", "|", "l")

func lettersAndDigits(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return r
		}
		return -1
	}, s)
}

var lookalikeScripts = []*unicode.RangeTable{
	unicode.Latin, unicode.Cyrillic, unicode.Greek, unicode.Coptic, unicode.Armenian, unicode.Cherokee,
}

func isLatinLookalikeLetter(r rune) bool {
	return r == 0x212e || (unicode.IsLetter(r) && unicode.In(r, lookalikeScripts...)) // U+212E estimated sign looks like e
}

package bot

import "github.com/mnema-xyz/talk/v4/internal/httpx"

func cleanName(s string) (string, error) { return httpx.CleanName("name", s, MaxNameLen, true) }

// newName is cleanName for a name a bot does not have yet: it may not be one
// of the system's. current is the bot's name today, which stays valid even if
// it is reserved now; "" for a bot that does not exist yet.
func newName(s, current string) (string, error) {
	name, err := cleanName(s)
	if err == nil && name != current && httpx.IsSystemName(name) {
		return "", httpx.ErrSystemName
	}
	return name, err
}

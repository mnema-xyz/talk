package voicetext

import (
	"testing"
	"time"
)

func TestTheSecondRunOfAFileComesTenMinutesLaterAtTheEarliest(t *testing.T) {
	if d := (Timing{}).withDefaults(); d.Retry < 10*time.Minute || d.GiveUp != time.Hour || d.Read <= 0 {
		t.Fatalf("defaults %+v", d)
	}
}

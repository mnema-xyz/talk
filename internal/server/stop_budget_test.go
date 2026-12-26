package server

import (
	"os"
	"regexp"
	"testing"
	"time"
)

// Docker kills the container when stop_grace_period is over. The server must
// have finished by then even when every step of a stop takes as long as it may,
// or voice times, last-seen and the state of running jobs are lost.
func TestComposeGivesTheServerLongerToStopThanItsOwnLimits(t *testing.T) {
	b, err := os.ReadFile("../../docker-compose.yml")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?s)\n  app:\n.*?\n    stop_grace_period: (\S+)\n.*?\n  postgres:\n`).FindSubmatch(b)
	if m == nil {
		t.Fatal("the app service in docker-compose.yml has no stop_grace_period: Docker kills it after 10 s")
	}
	grace, err := time.ParseDuration(string(m[1]))
	if err != nil {
		t.Fatal(err)
	}
	// Hub.Close writes voice times and last-seen, each statement within 5 s.
	const presenceWrites = 5 * time.Second
	longest := requestStopWait + presenceWrites + jobsStopWait + webhookStopWait + jobsStopWait
	if grace <= longest {
		t.Errorf("stop_grace_period is %s, but a stop may take %s", grace, longest)
	}
}

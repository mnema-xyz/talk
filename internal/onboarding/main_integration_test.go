//go:build integration

package onboarding

import (
	"os"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

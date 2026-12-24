//go:build integration

package channels

import (
	"os"
	"testing"

	"github.com/mnema-xyz/talk/v3/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

// Command transcriber turns one voice message at a time into text. It runs
// beside the server in an image of its own (deploy/transcriber).
package main

import (
	"os"

	"github.com/mnema-xyz/talk/v4/internal/transcribe"
)

func main() {
	os.Exit(transcribe.Run(os.Args[1:], os.Getenv, os.Stderr))
}

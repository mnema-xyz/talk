package transcribe

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os/signal"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/safego"
)

const (
	listenAddr = ":8080"
	healthURL  = "http://127.0.0.1:8080/healthz"
	minToken   = 32

	recognizer = "/usr/local/bin/recognizer"
	modelDir   = "/model"
	// More threads make one message faster and the calls beside it worse.
	maxThreads = 2
)

// Run is the program: `transcriber` serves until SIGTERM, `transcriber health`
// asks a running one whether it answers (the image has no shell or wget).
func Run(args []string, getenv func(string) string, stderr io.Writer) int {
	log := slog.New(slog.NewTextHandler(stderr, nil))
	if len(args) == 1 && args[0] == "health" {
		return health(healthURL, stderr)
	}
	if len(args) > 0 {
		fmt.Fprintln(stderr, "usage: transcriber [health]")
		return 2
	}
	token := getenv("TRANSCRIBE_TOKEN")
	if len(token) < minToken {
		fmt.Fprintf(stderr, "TRANSCRIBE_TOKEN must have at least %d characters (openssl rand -hex 32)\n", minToken)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	return listen(ctx, listenAddr, token, log, stderr)
}

// listen serves on addr until ctx ends.
func listen(ctx context.Context, addr, token string, log *slog.Logger, stderr io.Writer) int {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintln(stderr, "cannot listen:", err)
		return 1
	}
	threads := strconv.Itoa(min(maxThreads, runtime.GOMAXPROCS(0)))
	s := newServer(token, []string{recognizer, modelDir, threads}, log)
	log.Info("ready", "addr", ln.Addr().String(), "threads", threads)
	if err := s.serve(ctx, ln); err != nil {
		log.Error("stopped", "err", err)
		return 1
	}
	return 0
}

// serve answers until ctx ends. A job that runs then is given up at once: the
// caller is told, and asks again later.
func (s *server) serve(ctx context.Context, ln net.Listener) error {
	defer s.engine.close()
	srv := &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    8 << 10,
		ErrorLog:          slog.NewLogLogger(s.log.Handler(), slog.LevelWarn),
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	ended := make(chan error, 1)
	safego.Go("transcribe.shutdown", safego.Crash, func() {
		<-ctx.Done()
		grace, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		ended <- srv.Shutdown(grace)
	})
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return <-ended
}

func health(url string, stderr io.Writer) int {
	client := &http.Client{Timeout: 3 * time.Second}
	res, err := client.Get(url)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		fmt.Fprintln(stderr, "unexpected answer:", res.Status)
		return 1
	}
	return 0
}

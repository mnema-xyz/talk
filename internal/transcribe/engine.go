package transcribe

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/safego"
)

var (
	// errMemory says that the system ended the model, which it does when the
	// container is over its memory limit.
	errMemory = errors.New("the system ended the model")
	// errEngine says that the model did not start, or stopped by itself.
	errEngine = errors.New("the model stopped")
)

const (
	// ready is what the model process sends once the model is loaded.
	ready = 0x59444552
	// 30 s of speech are about 500 letters. More than this is no answer.
	maxAnswer = 64 << 10
)

// engine owns the process that holds the model: started for a job, kept for
// the next one, ended when nobody asked for a while. That gives its memory
// back, and a process that breaks takes nothing else down.
type engine struct {
	command []string
	idle    time.Duration

	// mu is held for a whole job and while the idle process is ended.
	mu    sync.Mutex
	proc  *process
	used  time.Time
	timer *time.Timer
}

// recognize returns the text of the pieces. When ctx ends it ends the process
// too: the model cannot be asked to stop in the middle of a piece.
func (e *engine) recognize(ctx context.Context, parts [][]int16) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	defer e.rest()
	if e.proc != nil && e.proc.gone() {
		e.stop()
	}
	if e.proc == nil {
		proc, err := start(e.command)
		if err != nil {
			return "", errors.Join(errEngine, err)
		}
		e.proc = proc
	}
	keep := safego.OnDone("transcribe.cancel", ctx, safego.Crash, e.proc.kill)
	text, err := e.proc.recognize(ctx, parts)
	// Without keep the kill is under way, even if the text just made it.
	if !keep() || err != nil {
		err = errors.Join(ctx.Err(), e.proc.end(err))
		e.proc = nil
		return "", err
	}
	return text, nil
}

// rest ends the process after the idle time, unless another job came. The
// caller holds mu.
func (e *engine) rest() {
	e.used = time.Now()
	if e.timer != nil {
		e.timer.Stop()
	}
	e.timer = safego.AfterFunc("transcribe.idle", e.idle, safego.Crash, func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		if time.Since(e.used) >= e.idle {
			e.stop()
		}
	})
}

// close ends the process now.
func (e *engine) close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.timer != nil {
		e.timer.Stop()
	}
	e.stop()
}

func (e *engine) stop() {
	if e.proc != nil {
		_ = e.proc.end(nil)
		e.proc = nil
	}
}

// process is one run of the recognizer (deploy/transcriber/recognizer.c). It
// gets a piece as the number of samples and the samples, and answers with the
// number of bytes and the text, all numbers little endian. What it prints
// goes nowhere: a library may print what it heard.
type process struct {
	cmd    *exec.Cmd
	in     io.WriteCloser
	out    *os.File
	loaded bool
	exited chan struct{}
	err    error // why it ended; read it after exited is closed
}

func start(command []string) (*process, error) {
	cmd := exec.Command(command[0], command[1:]...)
	cmd.Env = []string{} // not the token
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, childOut, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdout = childOut
	err = cmd.Start()
	childOut.Close()
	if err != nil {
		out.Close()
		return nil, err
	}
	p := &process{cmd: cmd, in: in, out: out, exited: make(chan struct{})}
	safego.Go("transcribe.wait", safego.Crash, func() {
		p.err = cmd.Wait()
		close(p.exited)
	})
	return p, nil
}

func (p *process) gone() bool {
	select {
	case <-p.exited:
		return true
	default:
		return false
	}
}

func (p *process) kill() { _ = p.cmd.Process.Kill() }

// end makes sure that the process is gone and says why. cause is what made the
// caller give up on it, nil when it is only no longer needed.
func (p *process) end(cause error) error {
	if errors.Is(cause, io.EOF) || errors.Is(cause, io.ErrUnexpectedEOF) {
		// It closed its side, so it is ending. Let it, to see how.
		select {
		case <-p.exited:
		case <-time.After(time.Second):
		}
	}
	byItself := p.gone()
	p.kill()
	<-p.exited
	p.out.Close()
	status, ok := p.cmd.ProcessState.Sys().(syscall.WaitStatus)
	if byItself && ok && status.Signaled() && status.Signal() == syscall.SIGKILL {
		return errMemory
	}
	return errors.Join(errEngine, p.err)
}

func (p *process) recognize(ctx context.Context, parts [][]int16) (string, error) {
	if !p.loaded {
		word, err := p.number()
		if err != nil || word != ready {
			return "", errors.Join(errEngine, err)
		}
		p.loaded = true
	}
	var texts []string
	for _, part := range parts {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		text, err := p.piece(part)
		if err != nil {
			return "", err
		}
		if text = clean(text); text != "" {
			texts = append(texts, text)
		}
	}
	return strings.Join(texts, " "), nil
}

func (p *process) piece(pcm []int16) (string, error) {
	msg := make([]byte, 4, 4+2*len(pcm))
	binary.LittleEndian.PutUint32(msg, uint32(len(pcm)))
	for _, s := range pcm {
		msg = binary.LittleEndian.AppendUint16(msg, uint16(s))
	}
	// A write fails only when the process has ended, and then the read says so.
	_, _ = p.in.Write(msg)
	n, err := p.number()
	if err != nil {
		return "", err
	}
	if n > maxAnswer {
		return "", errEngine
	}
	text := make([]byte, n)
	if _, err := io.ReadFull(p.out, text); err != nil {
		return "", err
	}
	return string(text), nil
}

func (p *process) number() (uint32, error) {
	var b [4]byte
	if _, err := io.ReadFull(p.out, b[:]); err != nil {
		return 0, err
	}
	return binary.LittleEndian.Uint32(b[:]), nil
}

// clean keeps one line of valid text without control characters.
func clean(s string) string {
	s = strings.ToValidUTF8(s, "")
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool { return r <= ' ' || r == 0x7f }), " ")
}

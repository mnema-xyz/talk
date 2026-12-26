package auth

import (
	"context"
	"runtime"
	"sync/atomic"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"golang.org/x/crypto/bcrypt"
)

// ErrServerBusy answers an unauthenticated password check that could not get a
// hashing slot in time. It is not a verdict on the credentials.
var ErrServerBusy = httpx.ErrUnavailable("the server is busy, try again shortly")

// bcryptSlots bounds how many password hashes run at once across login,
// register, reauth and password changes, so a flood of attempts cannot starve
// the CPU of everything else.
var bcryptSlots = make(chan struct{}, max(2, runtime.NumCPU()))

// anonSlots caps how many of those slots unauthenticated checks (login
// attempts from a device the account has not signed in from before) may hold
// at once. A quarter of the slots, at least one, stay free for devices a
// previous sign-in vouched for (WithKnownDevice) and for callers that are
// signed in, so a flood from many addresses fills anonSlots and gets the 503
// while the owner's own devices still sign in.
var anonSlots = make(chan struct{}, cap(bcryptSlots)-max(1, cap(bcryptSlots)/4))

type knownDeviceKey struct{}

// WithKnownDevice marks ctx as a login attempt from a device that signed in to
// the account before (a valid signed known-device cookie), so its password
// check may use the slots reserved against floods of anonymous attempts.
func WithKnownDevice(ctx context.Context) context.Context {
	return context.WithValue(ctx, knownDeviceKey{}, true)
}

func isKnownDevice(ctx context.Context) bool {
	v, _ := ctx.Value(knownDeviceKey{}).(bool)
	return v
}

var (
	// bcryptWaiting counts requests queued for a slot.
	bcryptWaiting atomic.Int32
	// bcryptMaxQueue is how many may queue; more are refused at once.
	bcryptMaxQueue = int32(4 * cap(bcryptSlots))
	// bcryptMaxWait is how long a queued request waits before giving up.
	bcryptMaxWait = 2 * time.Second
)

// acquireBcrypt blocks until a slot is free. It is for callers that already
// passed authentication and their own per-user limits.
func acquireBcrypt() func() {
	bcryptSlots <- struct{}{}
	return func() { <-bcryptSlots }
}

// acquireBcryptCtx is the variant for unauthenticated work: it gives up when
// ctx ends, after bcryptMaxWait, or at once when the queue is already full, so
// a flood of attempts cannot pile up goroutines behind the CPU.
func acquireBcryptCtx(ctx context.Context) (func(), error) {
	if isKnownDevice(ctx) {
		return acquireSlotCtx(ctx, bcryptSlots, nil)
	}
	return acquireSlotCtx(ctx, anonSlots, bcryptSlots)
}

// acquireSlotCtx takes a slot of first and then, if given, of second (held
// until the returned release), waiting as acquireBcryptCtx describes.
func acquireSlotCtx(ctx context.Context, first, second chan struct{}) (func(), error) {
	rel1, err := acquireOneCtx(ctx, first)
	if err != nil || second == nil {
		return rel1, err
	}
	rel2, err := acquireOneCtx(ctx, second)
	if err != nil {
		rel1()
		return nil, err
	}
	return func() { rel2(); rel1() }, nil
}

func acquireOneCtx(ctx context.Context, slots chan struct{}) (func(), error) {
	release := func() { <-slots }
	select {
	case slots <- struct{}{}:
		return release, nil
	default:
	}
	if bcryptWaiting.Add(1) > bcryptMaxQueue {
		bcryptWaiting.Add(-1)
		return nil, ErrServerBusy
	}
	defer bcryptWaiting.Add(-1)
	timer := time.NewTimer(bcryptMaxWait)
	defer timer.Stop()
	select {
	case slots <- struct{}{}:
		return release, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, ErrServerBusy
	}
}

// BurnPasswordCheck spends the same bcrypt work as checking a real password.
func BurnPasswordCheck(ctx context.Context, password string) error {
	release, err := acquireBcryptCtx(ctx)
	if err != nil {
		return err
	}
	defer release()
	_ = bcrypt.CompareHashAndPassword(dummyHash, []byte(password))
	return nil
}

// checkPasswordCtx is CheckPassword with a bounded wait for a hashing slot.
func checkPasswordCtx(ctx context.Context, password, hash string) (bool, error) {
	release, err := acquireBcryptCtx(ctx)
	if err != nil {
		return false, err
	}
	defer release()
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) == nil, nil
}

// HashPasswordCtx is HashPassword with a bounded wait for a hashing slot.
func HashPasswordCtx(ctx context.Context, password string) (string, error) {
	release, err := acquireBcryptCtx(ctx)
	if err != nil {
		return "", err
	}
	defer release()
	b, err := bcrypt.GenerateFromPassword([]byte(password), passwordCost)
	return string(b), err
}

// HashPassword hashes password with bcrypt, waiting for a free slot.
func HashPassword(password string) (string, error) {
	defer acquireBcrypt()()
	b, err := bcrypt.GenerateFromPassword([]byte(password), passwordCost)
	return string(b), err
}

// CheckPassword reports whether password matches hash, waiting for a free slot.
func CheckPassword(password, hash string) bool {
	defer acquireBcrypt()()
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) == nil
}

// OccupyHashingSlots takes every hashing slot and returns the function that
// frees them. A test uses it to prove that a request is answered without
// waiting for a password hash.
func OccupyHashingSlots() (release func()) {
	n := cap(bcryptSlots)
	for i := 0; i < n; i++ {
		bcryptSlots <- struct{}{}
	}
	return func() {
		for i := 0; i < n; i++ {
			<-bcryptSlots
		}
	}
}

package guest

import (
	"net/http"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// doorLimits hold for one address, before anybody is a guest.
type doorLimits struct {
	// These bound challenges, questions and entries. checksSite is for a whole
	// IPv6 /48, which one person can have: a question costs work that all share.
	challenges, checks, checksSite, entries *httpx.RateLimiter
	// asks and asksAtLink bound the questions the members get, from one address
	// and through one link. waits and waitsEach bound how often a page asks
	// whether there is an answer: an address, and one handle.
	asks, asksAtLink, waits, waitsEach *httpx.RateLimiter
	// signups bounds attempts to become a member, as at the other sign-up.
	signups, signupsSite *httpx.RateLimiter
	// wrong bounds wrong codes: 10 an hour for an address (an IPv6 /64), and
	// four times that for a whole IPv6 /48.
	wrong, wrongSite *httpx.RateLimiter
}

func newDoorLimits() doorLimits {
	return doorLimits{
		challenges:  httpx.NewRateLimiter(40, 10*time.Minute).Named("guest_challenge"),
		checks:      httpx.NewRateLimiter(20, 10*time.Minute).Named("guest_check"),
		checksSite:  httpx.NewRateLimiter(80, 10*time.Minute).Named("guest_check"),
		entries:     httpx.NewRateLimiter(20, 10*time.Minute).Named("guest_enter"),
		asks:        httpx.NewRateLimiter(5, 10*time.Minute).Named("guest_ask"),
		asksAtLink:  httpx.NewRateLimiter(newPerLink, newWindow).Named("guest_ask"),
		waits:       httpx.NewRateLimiter(80, time.Minute).Named("guest_wait"),
		waitsEach:   httpx.NewRateLimiter(40, time.Minute).Named("guest_wait"),
		signups:     httpx.NewRateLimiter(10, time.Hour).Named("guest_signup"),
		signupsSite: httpx.NewRateLimiter(40, time.Hour).Named("guest_signup"),
		wrong:       httpx.NewRateLimiter(10, time.Hour).Named("guest_wrong_code"),
		wrongSite:   httpx.NewRateLimiter(40, time.Hour).Named("guest_wrong_code"),
	}
}

// chargeWrong counts a question as a wrong code before it is answered, so
// that many at once cannot all slip through; forgiveWrong takes it back when
// the code was right.
func (d doorLimits) chargeWrong(r *http.Request) (ok bool, by *httpx.RateLimiter, retry time.Duration) {
	return httpx.TryChain(d.wrong, httpx.ClientIPKey(r), d.wrongSite, httpx.ClientAggregateKey(r))
}

func (d doorLimits) forgiveWrong(r *http.Request) {
	d.wrong.Refund(httpx.ClientIPKey(r))
	d.wrongSite.Refund(httpx.ClientAggregateKey(r))
}

// visitLimits hold for one guest.
type visitLimits struct{ reads, writes *httpx.RateLimiter }

func newVisitLimits() visitLimits {
	return visitLimits{
		reads:  httpx.NewRateLimiter(300, time.Minute).Named("guest_read"),
		writes: httpx.NewRateLimiter(60, time.Minute).Named("guest_write"),
	}
}

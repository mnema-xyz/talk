package auth

import (
	"errors"
	"net/http"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

// Claims identify a session. Authorization data (role, names) is deliberately not
// trusted from the token: the middleware reloads the user on every request, and
// TokenVersion lets the server revoke all sessions of a user at once.
type Claims struct {
	UserID       uuid.UUID `json:"uid"`
	TokenVersion int       `json:"tv"`
	jwt.RegisteredClaims
}

const issuer = "mnema-talk"

// IssueToken signs a session token valid for ttl.
func IssueToken(userID uuid.UUID, tokenVersion int, secret string, ttl time.Duration) (string, error) {
	now := time.Now()
	claims := Claims{
		UserID:       userID,
		TokenVersion: tokenVersion,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    issuer,
			Subject:   userID.String(),
			ID:        uuid.NewString(),
			IssuedAt:  jwt.NewNumericDate(now),
			NotBefore: jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
		},
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
}

// parseToken validates a session token signed with the session secret or,
// while a rotation is under way, with the previous one.
// expiredClaims is the token's claims when it is genuine and merely past its expiry.
func (s *Sessions) expiredClaims(tokenString string) (*Claims, bool) {
	claims, err := ParseExpiredToken(tokenString, s.Secret)
	if err != nil && s.PreviousSecret != "" {
		claims, err = ParseExpiredToken(tokenString, s.PreviousSecret)
	}
	return claims, err == nil
}

func (s *Sessions) parseToken(tokenString string) (*Claims, error) {
	claims, err := ParseToken(tokenString, s.Secret)
	if err != nil && s.PreviousSecret != "" {
		return ParseToken(tokenString, s.PreviousSecret)
	}
	return claims, err
}

// ParseExpiredToken verifies signature, algorithm and issuer of a token whose
// expiry has passed, and returns its claims; any other token (valid, forged,
// malformed, without expiry) is an error.
func ParseExpiredToken(tokenString, secret string) (*Claims, error) {
	claims := &Claims{}
	_, err := jwt.ParseWithClaims(tokenString, claims, func(t *jwt.Token) (any, error) {
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}), jwt.WithoutClaimsValidation())
	if err != nil {
		return nil, err
	}
	if claims.Issuer != issuer || claims.UserID == uuid.Nil || claims.ExpiresAt == nil || claims.ExpiresAt.After(time.Now()) {
		return nil, errors.New("not an expired session token")
	}
	return claims, nil
}

// ParseToken validates signature, algorithm, issuer and expiry.
func ParseToken(tokenString, secret string) (*Claims, error) {
	claims := &Claims{}
	_, err := jwt.ParseWithClaims(tokenString, claims, func(t *jwt.Token) (any, error) {
		return []byte(secret), nil
	},
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithIssuer(issuer),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		return nil, err
	}
	if claims.UserID == uuid.Nil {
		return nil, errors.New("token has no user id")
	}
	return claims, nil
}

// A guest (internal/guest) has a session in a cookie of their own, signed with
// the same key as a member's. The key does not tell the two apart: who takes a
// token must ask the account. sessionUser refuses guests, and the guests' door
// refuses everybody else.

// guestCookieName is CookieName for guests.
func (s *Sessions) guestCookieName() string {
	if s.Secure {
		return "__Host-mnema_guest"
	}
	return "mnema_guest"
}

// StartGuest issues a session for a new guest and sets the guest cookie.
func (s *Sessions) StartGuest(w http.ResponseWriter, id uuid.UUID, ttl time.Duration) error {
	token, err := IssueToken(id, 0, s.Secret, ttl) // the account is new: its token version is 0
	if err != nil {
		return err
	}
	http.SetCookie(w, s.cookie(s.guestCookieName(), token, int(ttl.Seconds())))
	return nil
}

// EndGuest clears the guest cookie.
func (s *Sessions) EndGuest(w http.ResponseWriter) {
	http.SetCookie(w, s.cookie(s.guestCookieName(), "", -1))
}

// GuestClaims returns what the request's guest cookie claims, nil without a
// valid one. Nothing about the account has been checked yet.
func (s *Sessions) GuestClaims(r *http.Request) *Claims {
	c, err := r.Cookie(s.guestCookieName())
	if err != nil || c.Value == "" {
		return nil
	}
	claims, err := s.parseToken(c.Value)
	if err != nil {
		return nil
	}
	return claims
}

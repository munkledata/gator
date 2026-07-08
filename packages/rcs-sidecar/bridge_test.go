// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
)

// TestIsAuthError pins the classification that decides whether a failed send is
// auto-retried after a token refresh. Google auth failures (expired token/cookies)
// must be true; timeouts / server errors / generic failures must be false.
func TestIsAuthError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"invalid credentials", events.ErrInvalidCredentials, true},
		{"caller no permission", events.ErrCallerNoPermission, true},
		{"wrapped invalid credentials", fmt.Errorf("send failed: %w", events.ErrInvalidCredentials), true},
		{"http 401", events.HTTPError{Resp: &http.Response{StatusCode: http.StatusUnauthorized}}, true},
		{"http 403", events.HTTPError{Resp: &http.Response{StatusCode: http.StatusForbidden}}, true},
		{"wrapped http 403", fmt.Errorf("lookup: %w", events.HTTPError{Resp: &http.Response{StatusCode: http.StatusForbidden}}), true},
		{"http 500", events.HTTPError{Resp: &http.Response{StatusCode: http.StatusInternalServerError}}, false},
		{"http 404", events.HTTPError{Resp: &http.Response{StatusCode: http.StatusNotFound}}, false},
		{"rpc timeout", errRPCTimeout, false},
		{"generic error", errors.New("phone offline"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isAuthError(tc.err); got != tc.want {
				t.Fatalf("isAuthError(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// TestCallRPC covers the hard-timeout guard that stops a dead libgm long-poll from
// hanging the send forever: fast calls pass through their value/error; a call that
// outlives the timeout returns errRPCTimeout instead of blocking.
func TestCallRPC(t *testing.T) {
	t.Run("returns value on success", func(t *testing.T) {
		v, err := callRPC(50*time.Millisecond, func() (int, error) { return 42, nil })
		if err != nil || v != 42 {
			t.Fatalf("got (%d, %v), want (42, nil)", v, err)
		}
	})

	t.Run("propagates the call's error", func(t *testing.T) {
		boom := errors.New("boom")
		v, err := callRPC(50*time.Millisecond, func() (int, error) { return 0, boom })
		if !errors.Is(err, boom) || v != 0 {
			t.Fatalf("got (%d, %v), want (0, boom)", v, err)
		}
	})

	t.Run("times out a slow call", func(t *testing.T) {
		_, err := callRPC(20*time.Millisecond, func() (int, error) {
			time.Sleep(200 * time.Millisecond)
			return 1, nil
		})
		if !errors.Is(err, errRPCTimeout) {
			t.Fatalf("got %v, want errRPCTimeout", err)
		}
	})

	t.Run("void: success is nil, slow is timeout", func(t *testing.T) {
		if err := callRPCVoid(50*time.Millisecond, func() error { return nil }); err != nil {
			t.Fatalf("void success: got %v, want nil", err)
		}
		err := callRPCVoid(20*time.Millisecond, func() error {
			time.Sleep(200 * time.Millisecond)
			return nil
		})
		if !errors.Is(err, errRPCTimeout) {
			t.Fatalf("void slow: got %v, want errRPCTimeout", err)
		}
	})
}

// TestWithReauthRetry exercises the auto-reauth wrapper via an injected reconnect
// stub (b.reconnectFn) so no live libgm session is needed.
func TestWithReauthRetry(t *testing.T) {
	authErr := events.ErrInvalidCredentials

	t.Run("success on first try: no reconnect", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		err := b.withReauthRetry("send", func() error { calls++; return nil })
		if err != nil || calls != 1 || reconnects != 0 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want nil/1/0", err, calls, reconnects)
		}
	})

	t.Run("non-auth error passes straight through: no reconnect", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		boom := errors.New("phone offline")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		err := b.withReauthRetry("send", func() error { calls++; return boom })
		if !errors.Is(err, boom) || calls != 1 || reconnects != 0 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want boom/1/0", err, calls, reconnects)
		}
	})

	t.Run("auth error → refresh → retry succeeds", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		err := b.withReauthRetry("send", func() error {
			calls++
			if calls == 1 {
				return authErr
			}
			return nil
		})
		if err != nil || calls != 2 || reconnects != 1 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want nil/2/1", err, calls, reconnects)
		}
	})

	t.Run("auth error → refresh ok → retry still fails: returns retry error", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		err := b.withReauthRetry("send", func() error { calls++; return authErr })
		if !errors.Is(err, authErr) || calls != 2 || reconnects != 1 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want authErr/2/1", err, calls, reconnects)
		}
	})

	t.Run("auth error → refresh rejected (cookies dead): no retry, actionable error", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return false, errors.New("reconnect for token refresh failed") }
		err := b.withReauthRetry("send", func() error { calls++; return authErr })
		if err == nil || calls != 1 || reconnects != 1 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want non-nil/1/1", err, calls, reconnects)
		}
		if got := err.Error(); !contains(got, "refresh the Google Messages cookies on the server dashboard") {
			t.Fatalf("error not actionable: %q", got)
		}
	})
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

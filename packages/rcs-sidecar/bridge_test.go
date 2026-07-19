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

// TestWithReauthRetrySettleLoop exercises the multi-attempt settle loop added to fix the
// "fails this send, works the next" race: when the token refresh reconnects but the long-poll
// hasn't come up yet (connected=false), the op is retried across several settle waits instead
// of a single one. Uses injected reconnectFn + settleFn so no live session is needed.
func TestWithReauthRetrySettleLoop(t *testing.T) {
	authErr := events.ErrInvalidCredentials

	t.Run("not-connected refresh: retries across settle waits until the long-poll comes up", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, settles, calls := 0, 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return false, nil } // refreshed, but not connected yet
		b.settleFn = func() bool { settles++; return settles >= 2 }              // long-poll comes up on the 2nd await
		err := b.withReauthRetry("send", func() error {
			calls++
			if settles >= 2 {
				return nil // only succeeds once the session is actually connected
			}
			return authErr
		})
		// initial call (authErr) + attempt1 (settle=false, authErr) + attempt2 (settle=true, ok) = 3
		if err != nil || calls != 3 || reconnects != 1 || settles != 2 {
			t.Fatalf("got err=%v calls=%d reconnects=%d settles=%d; want nil/3/1/2", err, calls, reconnects, settles)
		}
	})

	t.Run("never settles: gives up after maxPostRefreshAttempts with the last error", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, settles, calls := 0, 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return false, nil }
		b.settleFn = func() bool { settles++; return false } // long-poll never comes up
		err := b.withReauthRetry("send", func() error { calls++; return authErr })
		if !errors.Is(err, authErr) || calls != 1+maxPostRefreshAttempts || reconnects != 1 || settles != maxPostRefreshAttempts {
			t.Fatalf("got err=%v calls=%d reconnects=%d settles=%d; want authErr/%d/1/%d",
				err, calls, reconnects, settles, 1+maxPostRefreshAttempts, maxPostRefreshAttempts)
		}
	})

	t.Run("connected refresh + persistent auth error: one retry then stop, no settle spin", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects, settles, calls := 0, 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil } // already connected
		b.settleFn = func() bool { settles++; return true }
		err := b.withReauthRetry("send", func() error { calls++; return authErr })
		// connected → settle never called → one retry against the live session → break (dead cookies)
		if !errors.Is(err, authErr) || calls != 2 || reconnects != 1 || settles != 0 {
			t.Fatalf("got err=%v calls=%d reconnects=%d settles=%d; want authErr/2/1/0", err, calls, reconnects, settles)
		}
	})
}

// TestCookiesEqual pins the diff that lets ReauthCookies skip a redundant reconnect when a
// scheduled scrape re-POSTs unchanged cookies.
func TestCookiesEqual(t *testing.T) {
	cases := []struct {
		name string
		a, b map[string]string
		want bool
	}{
		{"both nil", nil, nil, true},
		{"nil vs empty", nil, map[string]string{}, true},
		{"identical (order-independent)", map[string]string{"SID": "x", "HSID": "y"}, map[string]string{"HSID": "y", "SID": "x"}, true},
		{"different value", map[string]string{"SID": "x"}, map[string]string{"SID": "z"}, false},
		{"different length", map[string]string{"SID": "x"}, map[string]string{"SID": "x", "HSID": "y"}, false},
		{"same length, different key", map[string]string{"SID": "x", "HSID": "y"}, map[string]string{"SID": "x", "OSID": "y"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := cookiesEqual(tc.a, tc.b); got != tc.want {
				t.Fatalf("cookiesEqual(%v, %v) = %v, want %v", tc.a, tc.b, got, tc.want)
			}
		})
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

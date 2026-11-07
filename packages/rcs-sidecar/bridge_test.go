// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestLiveMessageEventCarriesCurrentPhoneIdentityAndDropsStaleGeneration(t *testing.T) {
	log := zerolog.Nop()
	b := NewBridge(log, "")
	b.mu.Lock()
	b.sessionGeneration = 7
	b.phoneID = "phone-current"
	b.providerEpoch = "gpe1_current"
	b.mu.Unlock()
	subID, eventCh := b.Subscribe()
	defer b.Unsubscribe(subID)

	message := &gmproto.Message{
		MessageID:         "message-42",
		ConversationID:    "conversation-1",
		TmpID:             "attempt-correlation",
		SenderParticipant: &gmproto.Participant{IsMe: true},
		MessageStatus:     &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_SENDING},
	}
	b.handleEvent(7, &libgm.WrappedMessage{Message: message})

	select {
	case line := <-eventCh:
		var event struct {
			Kind          string `json:"kind"`
			PhoneID       string `json:"phoneID"`
			ProviderEpoch string `json:"providerEpoch"`
			TmpID         string `json:"tmpID"`
		}
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatalf("decode message event: %v", err)
		}
		if event.Kind != "message" || event.PhoneID != "phone-current" ||
			event.ProviderEpoch != "gpe1_current" || event.TmpID != "attempt-correlation" {
			t.Fatalf("message event lost its generation-bound correlation scope: %+v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("current-generation message event was not broadcast")
	}

	b.handleEvent(6, &libgm.WrappedMessage{Message: message})
	select {
	case line := <-eventCh:
		t.Fatalf("stale-generation message event was broadcast: %s", line)
	default:
	}
}

func TestLiveIdentityEventsCarryCurrentProviderEpoch(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.sessionGeneration = 11
	b.providerEpoch = "gpe1_live"
	b.mu.Unlock()
	subID, eventCh := b.Subscribe()
	defer b.Unsubscribe(subID)

	eventsToPublish := []any{
		&gmproto.Conversation{ConversationID: "conversation-live"},
		&gmproto.TypingData{ConversationID: "conversation-live", Type: gmproto.TypingTypes_STARTED_TYPING},
		&events.ClientReady{
			SessionID:     "session-live",
			Conversations: []*gmproto.Conversation{{ConversationID: "conversation-ready"}},
		},
		&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_BROWSER_ACTIVE},
		&events.PhoneNotResponding{},
		&events.PhoneRespondingAgain{},
		&events.GaiaLoggedOut{},
		&events.ListenFatalError{Error: errors.New("expected test failure")},
	}
	for _, event := range eventsToPublish {
		b.handleEvent(11, event)
		select {
		case line := <-eventCh:
			var decoded struct {
				Kind          string `json:"kind"`
				ProviderEpoch string `json:"providerEpoch"`
				Conversations []struct {
					ProviderEpoch string `json:"providerEpoch"`
				} `json:"conversations"`
			}
			if err := json.Unmarshal(line, &decoded); err != nil {
				t.Fatalf("decode live identity event: %v", err)
			}
			if decoded.ProviderEpoch != "gpe1_live" {
				t.Fatalf("%s event providerEpoch = %q, want captured live epoch", decoded.Kind, decoded.ProviderEpoch)
			}
			if decoded.Kind == "ready" &&
				(len(decoded.Conversations) != 1 || decoded.Conversations[0].ProviderEpoch != "gpe1_live") {
				t.Fatalf("ready conversations lost provider epoch: %+v", decoded.Conversations)
			}
		case <-time.After(time.Second):
			t.Fatal("current-generation identity event was not broadcast")
		}
	}
}

func TestProviderEpochDerivesFromPersistedPairingID(t *testing.T) {
	pairingID := uuid.MustParse("11111111-1111-4111-8111-111111111111")
	phoneID := uuid.MustParse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
	sess := &libgm.AuthData{DestRegID: phoneID, PairingID: pairingID}
	const want = "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4"

	if got := providerEpochFromSession(sess); got != want {
		t.Fatalf("provider epoch = %q, want %q", got, want)
	}
	if got := providerEpochFromSession(nil); got != "" {
		t.Fatalf("nil session provider epoch = %q, want empty", got)
	}
	if got := providerEpochFromSession(&libgm.AuthData{}); got != "" {
		t.Fatalf("legacy session provider epoch = %q, want empty", got)
	}

	samePhoneNewPair := &libgm.AuthData{
		DestRegID: phoneID,
		PairingID: uuid.MustParse("22222222-2222-4222-8222-222222222222"),
	}
	if got := providerEpochFromSession(samePhoneNewPair); got == want || got == "" {
		t.Fatalf("same-phone re-pair provider epoch = %q, want a different non-empty epoch", got)
	}
}

func TestPairSuccessfulUsesOnePersistedPhoneIdentityAcrossSaveAndReload(t *testing.T) {
	sessionFile := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
	destinationID := uuid.MustParse("11111111-1111-4111-8111-111111111111")
	pairingID := uuid.MustParse("22222222-2222-4222-8222-222222222222")
	sess := &libgm.AuthData{
		Mobile:    &gmproto.Device{SourceID: "shared-account-source"},
		DestRegID: destinationID,
		PairingID: pairingID,
	}
	b := NewBridge(zerolog.Nop(), sessionFile)
	b.mu.Lock()
	b.sessionGeneration = 9
	b.sess = sess
	b.mu.Unlock()

	// FinishGaiaPairing returns this transient composite. The public/live namespace must instead
	// match the physical destination UUID that AuthData persists and startup restores.
	b.handleEvent(9, &events.PairSuccessful{PhoneID: "shared-account-source/314159"})
	if got := b.Status().PhoneID; got != destinationID.String() {
		t.Fatalf("fresh-pair phoneID = %q, want destination UUID", got)
	}

	if err := b.persistSession(sess); err != nil {
		t.Fatalf("persist paired session: %v", err)
	}
	restored, err := b.loadSession()
	if err != nil {
		t.Fatalf("reload paired session: %v", err)
	}
	if got := phoneIDFromSession(restored); got != destinationID.String() {
		t.Fatalf("reloaded phoneID = %q, want fresh-pair identity", got)
	}
	if got := providerEpochFromSession(restored); got != providerEpochFromSession(sess) {
		t.Fatalf("reloaded provider epoch = %q, want %q", got, providerEpochFromSession(sess))
	}

	legacy := &libgm.AuthData{Mobile: &gmproto.Device{SourceID: "legacy-phone-source"}}
	if got := phoneIDFromSession(legacy); got != "legacy-phone-source" {
		t.Fatalf("legacy phoneID = %q, want source-id fallback", got)
	}
}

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
		// The media-upload path: libgm returns UNTYPED "unexpected status code N" strings
		// (media.go), which classifyUploadError re-tags. A classified 401/403 must be an auth
		// error (the picture-send-dies-while-text-heals regression); 500 must not; and the RAW
		// string without classification must not — the SendMedia wrap is load-bearing.
		{"media upload 401 (classified)", fmt.Errorf("failed to upload media: %w", classifyUploadError(errors.New("failed to start upload: unexpected status code 401"))), true},
		{"media upload 403 (classified)", classifyUploadError(errors.New("unexpected status code 403")), true},
		{"media upload 500 (classified)", classifyUploadError(errors.New("failed to finalize upload: unexpected status code 500")), false},
		{"media upload 401 (raw, unclassified)", errors.New("failed to start upload: unexpected status code 401"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isAuthError(tc.err); got != tc.want {
				t.Fatalf("isAuthError(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// TestClassifyUploadError pins the re-tagging of libgm's untyped media-upload
// failures: a status-carrying message becomes an errors.As-able httpStatusError
// (original message + unwrap preserved); anything else passes through unchanged.
func TestClassifyUploadError(t *testing.T) {
	if classifyUploadError(nil) != nil {
		t.Fatal("nil must stay nil")
	}
	plain := errors.New("connection reset by peer")
	if got := classifyUploadError(plain); got != plain {
		t.Fatalf("statusless error must pass through unchanged, got %v", got)
	}
	orig := errors.New("failed to start upload: unexpected status code 401")
	got := classifyUploadError(orig)
	var statusErr *httpStatusError
	if !errors.As(got, &statusErr) || statusErr.status != 401 {
		t.Fatalf("expected httpStatusError{401}, got %v", got)
	}
	if got.Error() != orig.Error() {
		t.Fatalf("message must be preserved: %q vs %q", got.Error(), orig.Error())
	}
	if !errors.Is(got, orig) {
		t.Fatal("classified error must unwrap to the original")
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

	t.Run("MEDIA regression: an untyped upload-401 (as SendMedia wraps it) refreshes and retries", func(t *testing.T) {
		// Exactly the error shape bridge.SendMedia produces from libgm's opaque upload failure.
		// Before classifyUploadError, this took the not-an-auth-error fast path: no refresh, no
		// retry, straight 502 — the root cause of "picture never sent, text self-healed".
		b := NewBridge(zerolog.Nop(), "")
		reconnects, calls := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		err := b.withReauthRetry("send-media", func() error {
			calls++
			if calls == 1 {
				return fmt.Errorf("failed to upload media: %w",
					classifyUploadError(errors.New("failed to start upload: unexpected status code 401")))
			}
			return nil
		})
		if err != nil || calls != 2 || reconnects != 1 {
			t.Fatalf("got err=%v calls=%d reconnects=%d; want nil/2/1", err, calls, reconnects)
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

// pairedDisconnectedBridge builds a Bridge that LOOKS paired (client + Browser +
// phoneID set) but whose long-poll is down (zero-value libgm.Client → IsConnected
// false) — the exact state a valid-token/dead-long-poll send used to hang 30s in.
func pairedDisconnectedBridge() *Bridge {
	b := NewBridge(zerolog.Nop(), "")
	b.cli = &libgm.Client{}
	b.sess = &libgm.AuthData{Browser: &gmproto.Device{}}
	b.phoneID = "phone-1"
	return b
}

// TestEnsureConnectedForSend covers the pre-flight reconnect that turns a send
// against an OBSERVED-dead long-poll into a self-heal instead of a 30s rpcTimeout
// → 502 (a timeout is deliberately not an auth error, so nothing else retries it).
func TestEnsureConnectedForSend(t *testing.T) {
	t.Run("unpaired: no reconnect (pairing is not this path's job)", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		reconnects := 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		b.ensureConnectedForSend("send")
		if reconnects != 0 {
			t.Fatalf("reconnects = %d, want 0", reconnects)
		}
	})

	t.Run("paired but disconnected: kicks the debounced reconnect once", func(t *testing.T) {
		b := pairedDisconnectedBridge()
		reconnects, settles := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil } // reconnect reports connected
		b.settleFn = func() bool { settles++; return true }
		b.ensureConnectedForSend("send")
		if reconnects != 1 || settles != 0 {
			t.Fatalf("reconnects=%d settles=%d; want 1/0 (connected → no settle wait)", reconnects, settles)
		}
	})

	t.Run("reconnect returns not-yet-connected: waits one settle window", func(t *testing.T) {
		b := pairedDisconnectedBridge()
		reconnects, settles := 0, 0
		b.reconnectFn = func() (bool, error) { reconnects++; return false, nil }
		b.settleFn = func() bool { settles++; return true }
		b.ensureConnectedForSend("send-media")
		if reconnects != 1 || settles != 1 {
			t.Fatalf("reconnects=%d settles=%d; want 1/1", reconnects, settles)
		}
	})

	t.Run("reconnect fails: proceeds (the send surfaces its own error)", func(t *testing.T) {
		b := pairedDisconnectedBridge()
		settles := 0
		b.reconnectFn = func() (bool, error) { return false, errors.New("network down") }
		b.settleFn = func() bool { settles++; return true }
		b.ensureConnectedForSend("send")
		if settles != 0 {
			t.Fatalf("settles = %d, want 0 (no settle after a failed reconnect)", settles)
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

// The fix for the recurring RCS 502s. A cookie scrape that rotates only Google's short-lived
// bookkeeping cookies must NOT be treated as a session change, because acting on it means
// cli.Reconnect() -> closeLongPolling(), which orphans any in-flight RPC (libgm never drains its
// responseWaiters) until our 30s rpcTimeout turns it into a 502.
func TestMaterialCookiesEqual(t *testing.T) {
	// A realistic jar: identity cookies plus the ones Firefox re-sets every ~10 minutes.
	base := map[string]string{
		"SID": "sid-1", "HSID": "hsid-1", "SSID": "ssid-1", "APISID": "apisid-1", "SAPISID": "sapisid-1",
		"__Secure-1PSID": "1psid-1", "__Secure-3PSID": "3psid-1",
		"__Secure-1PSIDTS": "ts-aaa", "__Secure-3PSIDTS": "ts-bbb", "SIDCC": "sidcc-aaa", "NID": "nid-1",
	}
	rotate := func(mut func(map[string]string)) map[string]string {
		out := mergeCookies(base, nil)
		mut(out)
		return out
	}

	cases := []struct {
		name string
		b    map[string]string
		want bool
	}{
		{"identical", mergeCookies(base, nil), true},
		// THE case this exists for: the every-10-minute rotation, which must be a no-op.
		{"only 1PSIDTS rotated", rotate(func(m map[string]string) { m["__Secure-1PSIDTS"] = "ts-zzz" }), true},
		{"only 3PSIDTS rotated", rotate(func(m map[string]string) { m["__Secure-3PSIDTS"] = "ts-zzz" }), true},
		{"only SIDCC rotated", rotate(func(m map[string]string) { m["SIDCC"] = "sidcc-zzz" }), true},
		{"all bookkeeping rotated at once", rotate(func(m map[string]string) {
			m["__Secure-1PSIDTS"] = "ts-z"
			m["__Secure-3PSIDTS"] = "ts-y"
			m["SIDCC"] = "sidcc-z"
			m["NID"] = "nid-z"
		}), true},
		// A genuine session change MUST still force a reconnect.
		{"SID changed (different login)", rotate(func(m map[string]string) { m["SID"] = "sid-2" }), false},
		{"SAPISID changed", rotate(func(m map[string]string) { m["SAPISID"] = "sapisid-2" }), false},
		{"__Secure-1PSID changed", rotate(func(m map[string]string) { m["__Secure-1PSID"] = "1psid-2" }), false},
		{"an identity cookie disappeared (logged out)", rotate(func(m map[string]string) { delete(m, "SID") }), false},
		{"empty jar vs populated", map[string]string{}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := materialCookiesEqual(base, tc.b); got != tc.want {
				t.Fatalf("materialCookiesEqual = %v, want %v", got, tc.want)
			}
		})
	}
}

// SetCookies replaces libgm's whole jar, so a bare scrape would drop cookies libgm learned from
// Set-Cookie response headers. We overlay instead.
func TestMergeCookies(t *testing.T) {
	base := map[string]string{"SID": "sid-1", "LEARNED_BY_LIBGM": "keep-me"}
	incoming := map[string]string{"SID": "sid-2", "SIDCC": "new"}
	got := mergeCookies(base, incoming)

	if got["SID"] != "sid-2" {
		t.Fatalf("incoming must win for a shared key, got %q", got["SID"])
	}
	if got["LEARNED_BY_LIBGM"] != "keep-me" {
		t.Fatal("a cookie only libgm knows about must survive the merge")
	}
	if got["SIDCC"] != "new" {
		t.Fatal("a new incoming cookie must be added")
	}
	// The inputs must not be mutated — base is the Bridge's retained lastCookies.
	if len(base) != 2 || base["SID"] != "sid-1" {
		t.Fatalf("mergeCookies mutated its base argument: %v", base)
	}
}

// The daemon budgets 35s for a sidecar request, but the auth ladder could legitimately run
// 2.5 + 3x(8+30) = 116.5s. Everything past the caller's budget is work whose result nobody is
// waiting for, while the operation stays open.
func TestWithReauthRetryRespectsOverallBudget(t *testing.T) {
	b := &Bridge{log: zerolog.Nop()}
	b.reconnectFn = func() (bool, error) { return false, nil }
	// A settle that burns more than the whole budget on its first call.
	settles := 0
	b.settleFn = func() bool {
		settles++
		time.Sleep(reauthLadderBudget + 50*time.Millisecond)
		return false
	}
	calls := 0
	start := time.Now()
	err := b.withReauthRetry("budget-probe", func() error {
		calls++
		return errAuthProbe
	})
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("expected an error once the budget is exhausted")
	}
	// One initial call + at most one post-refresh attempt before the deadline check trips.
	if calls > 2 {
		t.Fatalf("ladder kept retrying past its budget: %d calls", calls)
	}
	if settles > 1 {
		t.Fatalf("ladder settled %d times; the budget should stop it after the first", settles)
	}
	// Generous ceiling — the point is that it terminates, not that it is fast.
	if elapsed > 3*reauthLadderBudget {
		t.Fatalf("ladder ran %s, far beyond its %s budget", elapsed, reauthLadderBudget)
	}
}

// reconnectForAuth's whole purpose is refreshing the tachyon token, but libgm skips the refresh
// unless the token is within 1h of a 24h expiry — so for ~23h/day it refreshed nothing and the
// ladder replayed identical credentials. Expiring our copy first is what makes it real.
func TestReconnectForAuthForcesTokenRefresh(t *testing.T) {
	sess := &libgm.AuthData{TachyonExpiry: time.Now().UTC().Add(20 * time.Hour)}
	b := &Bridge{log: zerolog.Nop(), sess: sess}
	before := sess.TachyonExpiry

	// client() fails (no real client wired), which is fine: the expiry must already have been
	// moved by the time we get there, and that is the property under test.
	_, _ = b.reconnectForAuth()

	if !sess.TachyonExpiry.Before(before) {
		t.Fatalf("TachyonExpiry was not brought forward (%s -> %s); libgm's 1h guard would skip the refresh",
			before, sess.TachyonExpiry)
	}
	if time.Until(sess.TachyonExpiry) > libgm.RefreshTachyonBuffer {
		t.Fatalf("expiry %s is still outside the %s refresh window — the refresh would be a no-op",
			sess.TachyonExpiry, libgm.RefreshTachyonBuffer)
	}
}

var errAuthProbe = &authProbeErr{}

type authProbeErr struct{}

func (*authProbeErr) Error() string {
	return "HTTP 401: 16: Request had invalid authentication credentials"
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func privateBridgeTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

// TestStartNeverFatalOnBadSession pins the fix for the 2026-07-23 four-day RCS outage.
//
// Start() used to return an error whenever the saved session could not be resumed, and
// main() turned that into log.Fatal — so an expired credential made the process
// un-bootable, which meant POST /reauth-cookies (the ONLY way to install fresh cookies)
// never came into being, which meant the credential stayed expired. bbd's supervisor gave
// up 62s later and RCS was dead for four days.
//
// The contract now: Start() reports a credential/session problem through STATE, never
// through an error, so main() always reaches net.Listen and the repair route exists.
func TestStartNeverFatalOnBadSession(t *testing.T) {
	log := zerolog.Nop()

	t.Run("missing session file comes up unpaired", func(t *testing.T) {
		b := NewBridge(log, filepath.Join(privateBridgeTestDir(t), "does-not-exist.json"))
		if err := b.Start(); err != nil {
			t.Fatalf("Start() must not error on a missing session file, got %v", err)
		}
		if got := b.PairStatus().State; got != string(StateAwaitingCookies) {
			t.Fatalf("state = %q, want %q", got, StateAwaitingCookies)
		}
	})

	t.Run("corrupt session file stays up so it can be repaired", func(t *testing.T) {
		p := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
		if err := os.WriteFile(p, []byte("{ this is not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		b := NewBridge(log, p)
		if err := b.Start(); err != nil {
			t.Fatalf("Start() must not error on a corrupt session file, got %v", err)
		}
		st := b.PairStatus()
		if st.State != string(StateFailed) {
			t.Fatalf("state = %q, want %q", st.State, StateFailed)
		}
		if st.LastError == "" {
			t.Fatal("a corrupt session must be explained in lastError, got empty")
		}
		// The file must be left alone: a re-pair overwriting a possibly-recoverable
		// session is a worse outcome than staying failed and telling the operator.
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("session file must not be deleted or moved: %v", err)
		}
	})
}

// TestUnpairWaitsForHeldStartLoad closes the startup variant of the same lifecycle
// race. main starts the HTTP server before Bridge.Start, so Unpair can arrive while
// the session file is being read. Start must own sessionMu before that read; otherwise
// it could install the stale snapshot after Unpair had deleted the file.
func TestUnpairWaitsForHeldStartLoad(t *testing.T) {
	sessionFile := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
	if err := os.WriteFile(sessionFile, []byte(`{"startupSessionCanary":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	b := NewBridge(zerolog.Nop(), sessionFile)
	loadStarted := make(chan struct{})
	releaseLoad := make(chan struct{})
	b.loadSessionFn = func() (*libgm.AuthData, error) {
		close(loadStarted)
		<-releaseLoad
		// Browser makes this a paired-looking session, while the absent auth token
		// keeps safeConnect deterministic and offline (it fails closed immediately).
		return &libgm.AuthData{Browser: &gmproto.Device{}}, nil
	}

	startDone := make(chan error, 1)
	go func() { startDone <- b.Start() }()
	select {
	case <-loadStarted:
	case <-time.After(time.Second):
		t.Fatal("held session load did not start")
	}

	unpairDone := make(chan error, 1)
	go func() { unpairDone <- b.Unpair() }()
	select {
	case err := <-unpairDone:
		t.Fatalf("Unpair returned before the held startup load released sessionMu: %v", err)
	case <-time.After(50 * time.Millisecond):
		// Expected: Start owns the complete load/install lifecycle.
	}

	close(releaseLoad)
	if err := <-startDone; err != nil {
		t.Fatalf("Start() returned an unexpected process-fatal error: %v", err)
	}
	if err := <-unpairDone; err != nil {
		t.Fatalf("Unpair() failed: %v", err)
	}

	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("startup snapshot survived ordered Unpair: %v", err)
	}
	if _, err := b.SessionBytes(); err == nil {
		t.Fatal("Start repopulated the in-memory session after Unpair")
	}
	if status := b.PairStatus(); status.State != string(StateAwaitingCookies) {
		t.Fatalf("final state = %q, want %q", status.State, StateAwaitingCookies)
	}
}

// TestUnpairInvalidatesHeldPairing is the regression guard for the destructive
// lifecycle race: a pairing request may finish after POST /unpair has deleted the
// session. The pairing seam deliberately ignores cancellation and invokes both its
// emoji and success paths late, proving the generation check—not cooperative network
// cancellation alone—prevents the session file and in-memory state from returning.
func TestUnpairInvalidatesHeldPairing(t *testing.T) {
	sessionFile := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
	if err := os.WriteFile(sessionFile, []byte(`{"oldSessionCanary":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	b := NewBridge(zerolog.Nop(), sessionFile)
	started := make(chan context.Context, 1)
	release := make(chan struct{})
	finished := make(chan struct{})
	b.pairFn = func(ctx context.Context, _ *libgm.Client, emojiCallback func(string)) error {
		started <- ctx
		<-release
		// Simulate a dependency that reports late progress and success even after
		// its context was canceled. Both callbacks must be harmless.
		emojiCallback("late-emoji-canary")
		return nil
	}
	b.pairingFinishedFn = func() { close(finished) }

	if err := b.StartPairing(map[string]string{"SID": "pair-cookie-canary"}); err != nil {
		t.Fatalf("StartPairing() failed: %v", err)
	}
	var pairCtx context.Context
	select {
	case pairCtx = <-started:
	case <-time.After(time.Second):
		t.Fatal("pairing seam did not start")
	}
	b.mu.RLock()
	staleGeneration := b.sessionGeneration
	b.mu.RUnlock()
	subID, eventsCh := b.Subscribe()
	defer b.Unsubscribe(subID)

	unpairDone := make(chan error, 1)
	go func() { unpairDone <- b.Unpair() }()
	select {
	case <-pairCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("Unpair did not cancel the in-flight pairing context")
	}
	deadline := time.Now().Add(time.Second)
	for {
		b.mu.RLock()
		invalidated := b.sessionGeneration != staleGeneration
		b.mu.RUnlock()
		if invalidated {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Unpair did not invalidate the in-flight pairing generation")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file still exists immediately after Unpair: %v", err)
	}
	// Simulate callbacks already queued by the old libgm client. They must neither
	// mutate status nor leak an event into a resumed host listener.
	b.handleEvent(staleGeneration, &events.PairSuccessful{PhoneID: "late-phone-canary"})
	b.handleEvent(staleGeneration, &gmproto.Conversation{})
	select {
	case evt := <-eventsCh:
		t.Fatalf("stale client callback was broadcast after Unpair: %s", evt)
	default:
	}
	select {
	case err := <-unpairDone:
		t.Fatalf("Unpair returned before the held pairing call finished: %v", err)
	case <-time.After(50 * time.Millisecond):
		// Expected: Unpair invalidates publication first, then joins the physical call.
	}

	close(release)
	select {
	case err := <-unpairDone:
		if err != nil {
			t.Fatalf("Unpair() failed: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Unpair did not return after the held pairing call released")
	}
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("held pairing did not finish after release")
	}

	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late pairing completion recreated the session file: %v", err)
	}
	if _, err := b.SessionBytes(); err == nil {
		t.Fatal("late pairing completion repopulated the in-memory session")
	}
	status := b.PairStatus()
	if status.State != string(StateAwaitingCookies) || status.Emoji != "" || status.LastError != "" {
		t.Fatalf("late pairing changed cleared state: %+v", status)
	}
}

// TestUnpairWaitsForHeldReauthSave proves the other valid ordering: if a reauth
// already owns the lifecycle barrier, it may persist first, but Unpair must wait and
// then remove that exact file before returning. No completion can save afterwards.
func TestUnpairWaitsForHeldReauthSave(t *testing.T) {
	sessionFile := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
	b := NewBridge(zerolog.Nop(), sessionFile)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	b.mu.Lock()
	b.sessionGeneration = 1
	b.sess = sess
	b.cli = b.newClient(sess, b.sessionGeneration)
	b.state = StatePaired
	b.mu.Unlock()

	started := make(chan struct{})
	release := make(chan struct{})
	b.reauthCookiesFn = func(_ *libgm.Client, _ *libgm.AuthData, _ map[string]string) (bool, error) {
		close(started)
		<-release
		b.saveSession()
		if _, err := os.Stat(sessionFile); err != nil {
			return false, fmt.Errorf("held reauth did not persist its session: %w", err)
		}
		return true, nil
	}

	reauthDone := make(chan error, 1)
	go func() {
		_, err := b.ReauthCookies(map[string]string{"SID": "reauth-cookie-canary"})
		reauthDone <- err
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("reauth seam did not start")
	}

	unpairDone := make(chan error, 1)
	go func() { unpairDone <- b.Unpair() }()
	select {
	case err := <-unpairDone:
		t.Fatalf("Unpair returned before held reauth released its session lock: %v", err)
	case <-time.After(50 * time.Millisecond):
		// Expected: the session mutation barrier is still held by ReauthCookies.
	}

	close(release)
	if err := <-reauthDone; err != nil {
		t.Fatalf("ReauthCookies() failed: %v", err)
	}
	if err := <-unpairDone; err != nil {
		t.Fatalf("Unpair() failed: %v", err)
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file survived ordered reauth then unpair: %v", err)
	}
	if _, err := b.SessionBytes(); err == nil {
		t.Fatal("Unpair left the reauthenticated session in memory")
	}
}

// TestUnpairIsIdempotentWithoutSessionFile ensures cleanup remains safe to retry
// after a previous request (or operator action) already removed the file.
func TestUnpairIsIdempotentWithoutSessionFile(t *testing.T) {
	sessionFile := filepath.Join(privateBridgeTestDir(t), "missing-session.json")
	b := NewBridge(zerolog.Nop(), sessionFile)
	ctx, cancel := context.WithCancel(context.Background())
	b.pairCancel = cancel
	b.lastCookies = map[string]string{"SID": "memory-only-canary"}
	b.lastReauth = time.Now()
	b.mu.Lock()
	b.state = StateFailed
	b.emoji = "stale-emoji"
	b.lastError = "stale error"
	b.phoneID = "stale-phone"
	b.providerEpoch = "gpe1_stale"
	b.browserActive = true
	b.phoneResponding = true
	b.lastPhoneResponse = time.Now()
	b.mu.Unlock()

	if err := b.Unpair(); err != nil {
		t.Fatalf("first Unpair() on missing file failed: %v", err)
	}
	if err := b.Unpair(); err != nil {
		t.Fatalf("second Unpair() on missing file failed: %v", err)
	}
	select {
	case <-ctx.Done():
	default:
		t.Fatal("Unpair did not cancel the retained pairing context")
	}
	if b.lastCookies != nil || !b.lastReauth.IsZero() || b.pairCancel != nil {
		t.Fatalf("Unpair retained session metadata: cookies=%v lastReauth=%v cancelSet=%v",
			b.lastCookies, b.lastReauth, b.pairCancel != nil)
	}
	status := b.Status()
	if status.Paired || status.State != string(StateAwaitingCookies) || status.PhoneID != "" ||
		status.ProviderEpoch != "" ||
		status.BrowserActive || status.PhoneResponding || status.LastPhoneResponse != "" {
		t.Fatalf("Unpair did not fully reset status: %+v", status)
	}
	pairStatus := b.PairStatus()
	if pairStatus.Emoji != "" || pairStatus.LastError != "" {
		t.Fatalf("Unpair retained pairing metadata: %+v", pairStatus)
	}
}

// pairedBridgeWithSessionFile builds a Bridge that looks paired and has a session file on disk,
// so a test can tell whether an Unpair deleted the session.
func pairedBridgeWithSessionFile(t *testing.T) (*Bridge, string) {
	t.Helper()
	sessionFile := filepath.Join(privateBridgeTestDir(t), "rcs-session.json")
	if err := os.WriteFile(sessionFile, []byte(`{"sessionCanary":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	b := NewBridge(zerolog.Nop(), sessionFile)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	b.mu.Lock()
	b.sessionGeneration = 1
	b.sess = sess
	b.cli = b.newClient(sess, b.sessionGeneration)
	b.state = StatePaired
	b.mu.Unlock()
	return b, sessionFile
}

// startStuckRequest reproduces a send or media transfer that has not finished: libgm's media upload
// and download take no context and have no overall timeout, so a stalled one keeps its handler,
// and with it its mutation lease, until the transfer ends. The returned function finishes the
// request; it also runs when the test ends.
func startStuckRequest(t *testing.T, b *Bridge) (finish func()) {
	t.Helper()
	lease, err := b.beginMutation()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.release)
	return lease.release
}

// mutationsAdmitted reports whether the mutation gate would accept a new send, reaction, read
// receipt, typing update or media download right now.
func mutationsAdmitted(b *Bridge) bool {
	lease, err := b.beginMutation()
	if err != nil {
		return false
	}
	lease.release()
	return true
}

// mutationsIdle reports whether no admitted mutation holds the gate any more.
func mutationsIdle(b *Bridge) bool {
	b.mutations.mu.Lock()
	defer b.mutations.mu.Unlock()
	return b.mutations.active == 0
}

// eventually polls cond for up to two seconds and reports whether it became true.
func eventually(cond func() bool) bool {
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Millisecond)
	}
	return true
}

// TestUnpairGivesUpOnAStuckRequest is the regression guard for a stuck request blocking Unpair.
// Unpair used to wait for it with no limit while holding the mutation gate closed, so every send,
// reaction, read receipt and media download answered 503 until the sidecar restarted. Unpair must
// instead give up after mutationDrainTimeout, reopen the gate, and leave the session alone, even
// when the stuck request finishes later.
func TestUnpairGivesUpOnAStuckRequest(t *testing.T) {
	b, sessionFile := pairedBridgeWithSessionFile(t)
	b.mutationDrainTimeoutOverride = 50 * time.Millisecond
	finishStuckRequest := startStuckRequest(t, b)

	unpairDone := make(chan error, 1)
	go func() { unpairDone <- b.Unpair() }()
	select {
	case err := <-unpairDone:
		if !errors.Is(err, errMutationAdmissionClosed) {
			t.Fatalf("Unpair with a stuck request = %v, want a mutation-admission error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Unpair was still waiting for the stuck request after 2s")
	}
	if !mutationsAdmitted(b) {
		t.Fatal("mutations are still paused after Unpair gave up")
	}

	// The request finally finishes. Nothing may delete the session now that Unpair has failed.
	finishStuckRequest()
	if !mutationsIdle(b) {
		t.Fatal("the stuck request still held the mutation gate after it finished")
	}
	if _, err := os.Stat(sessionFile); err != nil {
		t.Fatalf("session file is gone after the failed Unpair: %v", err)
	}
	if state := b.PairStatus().State; state != string(StatePaired) {
		t.Fatalf("state = %q after the failed Unpair, want %q", state, StatePaired)
	}

	// With nothing stuck any more, a retried Unpair works normally.
	if err := b.Unpair(); err != nil {
		t.Fatalf("Unpair after the stuck request finished: %v", err)
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file survived a successful Unpair: %v", err)
	}
}

// TestAbandonedUnpairRequestStopsWaiting covers the HTTP side of the same failure. bbd gives up on
// POST /unpair after its own timeout, but Go's HTTP server only notices that a client has gone
// away once the request body has been read to the end, and handleUnpair never read bbd's "{}".
// So the abandoned Unpair kept the mutation gate closed, and when the stuck request finally finished
// it deleted the session, long after bbd had reported the unpair as failed. This needs a real
// socket: an in-memory test request can never hang up.
func TestAbandonedUnpairRequestStopsWaiting(t *testing.T) {
	b, sessionFile := pairedBridgeWithSessionFile(t)
	// Keep the real 30s drain limit, so only noticing the hang-up can end the wait within this test.
	srv := httptest.NewServer(NewServer(b, "secret", zerolog.Nop()).Handler())
	t.Cleanup(srv.Close)
	finishStuckRequest := startStuckRequest(t, b)

	ctx, hangUp := context.WithCancel(context.Background())
	defer hangUp()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/unpair", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer secret")
	req.Header.Set("Content-Type", "application/json")
	clientErr := make(chan error, 1)
	go func() {
		resp, err := srv.Client().Do(req)
		if err == nil {
			resp.Body.Close()
		}
		clientErr <- err
	}()

	// Once Unpair is waiting for the stuck request, hang up the way bbd does when its timeout fires.
	if !eventually(func() bool { return !mutationsAdmitted(b) }) {
		t.Fatal("Unpair never paused mutations")
	}
	hangUp()
	if err := <-clientErr; err == nil {
		t.Fatal("Unpair answered while a request was stuck; want it still waiting when the client hung up")
	}
	if !eventually(func() bool { return mutationsAdmitted(b) }) {
		t.Error("mutations were still paused 2s after the client abandoned /unpair")
	}

	// The request finally finishes. srv.Close waits for every handler to finish, so afterwards we
	// know whether the abandoned Unpair went on to delete the session.
	finishStuckRequest()
	srv.Close()
	if _, err := os.Stat(sessionFile); err != nil {
		t.Fatalf("abandoned Unpair deleted the session after the stuck request finished: %v", err)
	}
	if state := b.PairStatus().State; state != string(StatePaired) {
		t.Fatalf("state = %q after the abandoned Unpair, want %q", state, StatePaired)
	}
}

// TestSessionChangeRoutesAnswer503WhileARequestIsStuck pins the answer bbd relies on. When a stuck
// request keeps Unpair or re-pairing from starting, both routes must answer 503 (/pair/start used
// to answer 409): bbd reacts to exactly that 503 by restarting the sidecar, which ends the stuck
// request, and trying once more. Giving up is logged with the number of requests still running.
func TestSessionChangeRoutesAnswer503WhileARequestIsStuck(t *testing.T) {
	for _, route := range []struct{ path, body, operation string }{
		{"/unpair", `{}`, "unpair"},
		{"/pair/start", `{"cookies":"SID=a; HSID=a; SSID=a; OSID=a; APISID=a; SAPISID=a"}`, "pair"},
	} {
		t.Run(route.operation, func(t *testing.T) {
			b, sessionFile := pairedBridgeWithSessionFile(t)
			log, sink := captureLogger()
			b.log = log
			b.mutationDrainTimeoutOverride = 50 * time.Millisecond
			b.pairFn = func(context.Context, *libgm.Client, func(string)) error {
				return errors.New("pairing must not start while a request is stuck")
			}
			startStuckRequest(t, b)

			req := httptest.NewRequest(http.MethodPost, route.path, strings.NewReader(route.body))
			req.Header.Set("Authorization", "Bearer secret")
			rec := httptest.NewRecorder()
			handlerDone := make(chan struct{})
			go func() {
				defer close(handlerDone)
				NewServer(b, "secret", zerolog.Nop()).Handler().ServeHTTP(rec, req)
			}()
			select {
			case <-handlerDone:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s was still waiting for the stuck request after 2s", route.path)
			}

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s with a stuck request = %d, want 503; body: %s", route.path, rec.Code, rec.Body.String())
			}
			if _, err := os.Stat(sessionFile); err != nil {
				t.Fatalf("session file is gone after %s gave up: %v", route.path, err)
			}
			entry := decodeFirstLogEntry(t, sink)
			if entry["level"] != "warn" || entry["operation"] != route.operation || entry["active_mutations"] != float64(1) {
				t.Fatalf("log entry = %v, want a warning for %q with active_mutations 1", entry, route.operation)
			}
		})
	}
}

// TestUnpairDoesNotWaitForAnAbandonedLibgmCall: once a request has stopped waiting for a libgm call
// (errRPCTimeout) and returned, nothing holds the mutation gate any more. libgm ends each call at
// its own context deadline, which is the same as the request's, so Unpair goes ahead at once. It
// used to wait until the abandoned call physically returned.
func TestUnpairDoesNotWaitForAnAbandonedLibgmCall(t *testing.T) {
	b, sessionFile := pairedBridgeWithSessionFile(t)
	lease, err := b.beginMutation()
	if err != nil {
		t.Fatal(err)
	}
	neverAnswered := make(chan struct{})
	defer close(neverAnswered)
	_, err = callRPC(10*time.Millisecond, func() (struct{}, error) {
		<-neverAnswered
		return struct{}{}, nil
	})
	if !errors.Is(err, errRPCTimeout) {
		t.Fatalf("abandoned call returned %v, want errRPCTimeout", err)
	}
	lease.release()

	unpairDone := make(chan error, 1)
	go func() { unpairDone <- b.Unpair() }()
	select {
	case err := <-unpairDone:
		if err != nil {
			t.Fatalf("Unpair after the request returned: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Unpair waited for a libgm call its request had already abandoned")
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file survived a successful Unpair: %v", err)
	}
}

// TestShutdownStopsWaitingForAStuckRequest: shutdown waits for admitted requests for at most the
// drain timeout, then still disconnects, saves the session and closes the event streams. It used
// to wait with no limit.
func TestShutdownStopsWaitingForAStuckRequest(t *testing.T) {
	b, sessionFile := pairedBridgeWithSessionFile(t)
	log, sink := captureLogger()
	b.log = log
	b.mutationDrainTimeoutOverride = 50 * time.Millisecond
	startStuckRequest(t, b)
	_, events := b.Subscribe()

	shutdownDone := make(chan struct{})
	go func() {
		b.Shutdown()
		close(shutdownDone)
	}()
	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown was still waiting for the stuck request after 2s")
	}

	select {
	case _, open := <-events:
		if open {
			t.Fatal("Shutdown left an /events stream open")
		}
	case <-time.After(time.Second):
		t.Fatal("Shutdown did not close the /events stream")
	}
	data, err := os.ReadFile(sessionFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "sessionCanary") {
		t.Fatal("Shutdown did not save the session after it stopped waiting")
	}
	if mutationsAdmitted(b) {
		t.Fatal("a mutation was admitted after shutdown")
	}
	entry := decodeFirstLogEntry(t, sink)
	if entry["level"] != "warn" || entry["active_mutations"] != float64(1) {
		t.Fatalf("log entry = %v, want a warning with active_mutations 1", entry)
	}
}

func TestRESTIdentityResultsRejectEpochChangeDuringAwait(t *testing.T) {
	t.Run("conversations", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		b.mu.Lock()
		b.providerEpoch = "gpe1_before"
		b.mu.Unlock()

		started := make(chan struct{})
		release := make(chan struct{})
		b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
			close(started)
			<-release
			return &gmproto.ListConversationsResponse{
				Conversations: []*gmproto.Conversation{{ConversationID: "conversation-1"}},
			}, nil
		}
		type result struct {
			conversations []NormConversation
			err           error
		}
		resultCh := make(chan result, 1)
		go func() {
			conversations, err := b.ListConversations(1, gmproto.ListConversationsRequest_INBOX)
			resultCh <- result{conversations: conversations, err: err}
		}()
		<-started
		b.mu.Lock()
		b.providerEpoch = "gpe1_after"
		b.mu.Unlock()
		close(release)
		got := <-resultCh
		if !errors.Is(got.err, errSessionIdentityChanged) || got.conversations != nil {
			t.Fatalf("conversation result = (%+v, %v), want nil stale-identity error", got.conversations, got.err)
		}
	})

	t.Run("messages", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		b.mu.Lock()
		b.providerEpoch = "gpe1_before"
		b.mu.Unlock()

		started := make(chan struct{})
		release := make(chan struct{})
		b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
			close(started)
			<-release
			return &gmproto.ListMessagesResponse{
				Messages: []*gmproto.Message{{MessageID: "message-1", ConversationID: "conversation-1"}},
			}, nil
		}
		type result struct {
			messages []NormMessage
			err      error
		}
		resultCh := make(chan result, 1)
		go func() {
			messages, _, _, _, err := b.FetchMessages("conversation-1", 1, "", 0)
			resultCh <- result{messages: messages, err: err}
		}()
		<-started
		b.mu.Lock()
		b.providerEpoch = "gpe1_after"
		b.mu.Unlock()
		close(release)
		got := <-resultCh
		if !errors.Is(got.err, errSessionIdentityChanged) || got.messages != nil {
			t.Fatalf("message result = (%+v, %v), want nil stale-identity error", got.messages, got.err)
		}
	})
}

func TestRESTIdentityResultsCarryStableCapturedProviderEpoch(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = "gpe1_stable"
	b.mu.Unlock()
	b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
		return &gmproto.ListConversationsResponse{
			Conversations: []*gmproto.Conversation{{ConversationID: "conversation-1"}},
		}, nil
	}
	b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		return &gmproto.ListMessagesResponse{
			Messages: []*gmproto.Message{{MessageID: "message-1", ConversationID: "conversation-1"}},
		}, nil
	}

	conversations, err := b.ListConversations(1, gmproto.ListConversationsRequest_INBOX)
	if err != nil {
		t.Fatal(err)
	}
	if len(conversations) != 1 || conversations[0].ProviderEpoch != "gpe1_stable" {
		t.Fatalf("conversation epoch = %+v, want stable captured epoch", conversations)
	}
	messages, _, _, pageEpoch, err := b.FetchMessages("conversation-1", 1, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if pageEpoch != "gpe1_stable" || len(messages) != 1 || messages[0].ProviderEpoch != pageEpoch {
		t.Fatalf("message page epoch = %q, messages = %+v", pageEpoch, messages)
	}
}

func TestMessagePageIncludesProviderEpochWhenEmpty(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = "gpe1_empty_page"
	b.mu.Unlock()
	b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		return &gmproto.ListMessagesResponse{TotalMessages: 7}, nil
	}
	server := NewServer(b, "", zerolog.Nop())
	req := httptest.NewRequest(http.MethodGet, "/conversations/conversation-1/messages", nil)
	req.SetPathValue("id", "conversation-1")
	recorder := httptest.NewRecorder()

	server.handleMessages(recorder, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	var body struct {
		ProviderEpoch string        `json:"providerEpoch"`
		Messages      []NormMessage `json:"messages"`
		TotalMessages int64         `json:"totalMessages"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.ProviderEpoch != "gpe1_empty_page" || len(body.Messages) != 0 || body.TotalMessages != 7 {
		t.Fatalf("empty message page lost identity evidence: %+v", body)
	}
}

// TestPagingRPCsAreTimeoutBounded is the regression guard for Phase 1 of the forward-
// reconcile plan. ListConversations and FetchMessages were the only libgm reads wrapped
// in NEITHER callRPC NOR withReauthRetry, and libgm's response wait has no hard timeout
// (`return <-ch, nil` under a literal "// TODO hard timeout?"). A phone that never
// answered one page therefore blocked the caller forever — and on the bbd side that
// caller is #backfillOne, running inside a `#backfilling` boolean whose `finally` cannot
// run if the await never returns. ONE unanswered page permanently disabled all history
// recovery for the life of the process, with no error, no log, and no crash.
//
// Both halves of the wrapping are asserted, because either alone leaves a real hole:
// the timeout stops the hang, and the reauth retry stops an expired token from turning a
// recoverable page into a permanent one.
func TestPagingRPCsAreTimeoutBounded(t *testing.T) {
	log := zerolog.Nop()

	t.Run("ListConversations abandons a call that never returns", func(t *testing.T) {
		b := NewBridge(log, filepath.Join(t.TempDir(), "s.json"))
		b.rpcTimeoutOverride = 20 * time.Millisecond
		released := make(chan struct{})
		defer close(released)
		b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
			<-released // never returns within the test's timeout
			return nil, nil
		}
		start := time.Now()
		_, err := b.ListConversations(25, gmproto.ListConversationsRequest_INBOX)
		if !errors.Is(err, errRPCTimeout) {
			t.Fatalf("got %v, want errRPCTimeout", err)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("took %v — the call was not actually bounded", elapsed)
		}
	})

	t.Run("FetchMessages abandons a call that never returns", func(t *testing.T) {
		b := NewBridge(log, filepath.Join(t.TempDir(), "s.json"))
		b.rpcTimeoutOverride = 20 * time.Millisecond
		released := make(chan struct{})
		defer close(released)
		b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
			<-released
			return nil, nil
		}
		start := time.Now()
		_, _, _, _, err := b.FetchMessages("conv-1", 50, "", 0)
		if !errors.Is(err, errRPCTimeout) {
			t.Fatalf("got %v, want errRPCTimeout", err)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("took %v — the call was not actually bounded", elapsed)
		}
	})

	// A timeout must NOT be treated as an auth failure: a page that timed out tells us
	// nothing about the credentials, and tearing down the long-poll to "fix" it would
	// make a slow phone look like an expired login.
	t.Run("a timeout does not trigger a token refresh", func(t *testing.T) {
		b := NewBridge(log, filepath.Join(t.TempDir(), "s.json"))
		b.rpcTimeoutOverride = 20 * time.Millisecond
		reconnects := 0
		b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
		released := make(chan struct{})
		defer close(released)
		b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
			<-released
			return nil, nil
		}
		if _, err := b.ListConversations(25, gmproto.ListConversationsRequest_INBOX); !errors.Is(err, errRPCTimeout) {
			t.Fatalf("got %v, want errRPCTimeout", err)
		}
		if reconnects != 0 {
			t.Fatalf("a timed-out page triggered %d token refresh(es); want 0", reconnects)
		}
	})

	// The other half: an EXPIRED token must be refreshed and the page retried, exactly
	// as a send already is. Without this, a token that lapsed mid-backfill left the rest
	// of history unrecoverable until the process happened to restart.
	t.Run("an auth error refreshes the token and retries the page", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			run  func(*Bridge) error
		}{
			{"ListConversations", func(b *Bridge) error {
				_, err := b.ListConversations(25, gmproto.ListConversationsRequest_INBOX)
				return err
			}},
			{"FetchMessages", func(b *Bridge) error {
				_, _, _, _, err := b.FetchMessages("conv-1", 50, "", 0)
				return err
			}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				b := NewBridge(log, filepath.Join(t.TempDir(), "s.json"))
				reconnects, calls := 0, 0
				b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
				b.settleFn = func() bool { return true }
				fail := func() error {
					calls++
					if calls == 1 {
						return events.ErrInvalidCredentials
					}
					return nil
				}
				b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
					return &gmproto.ListConversationsResponse{}, fail()
				}
				b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
					return &gmproto.ListMessagesResponse{}, fail()
				}
				if err := tc.run(b); err != nil {
					t.Fatalf("want the retry to succeed, got %v", err)
				}
				if reconnects != 1 || calls != 2 {
					t.Fatalf("reconnects=%d calls=%d, want 1 and 2", reconnects, calls)
				}
			})
		}
	})

	// The folder argument must default to today's behaviour, so an old bbd (which sends
	// no ?folder=) against a new sidecar keeps reading the inbox and nothing else.
	t.Run("the folder argument reaches libgm", func(t *testing.T) {
		b := NewBridge(log, filepath.Join(t.TempDir(), "s.json"))
		var got gmproto.ListConversationsRequest_Folder
		b.listConvsFn = func(_ int, f gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
			got = f
			return &gmproto.ListConversationsResponse{}, nil
		}
		if _, err := b.ListConversations(25, gmproto.ListConversationsRequest_ARCHIVE); err != nil {
			t.Fatal(err)
		}
		if got != gmproto.ListConversationsRequest_ARCHIVE {
			t.Fatalf("folder = %v, want ARCHIVE", got)
		}
	})
}

// TestParseFolder pins the ?folder= mapping, including the deliberate REJECTION of an
// unrecognised value: silently serving the inbox for a typo'd folder would look exactly
// like "that folder is empty" — the same class of silent false-negative this phase exists
// to eliminate.
// TestLastErrorIsCutTo1024Bytes: bbd refuses a /pair/status answer whose lastError is longer than
// 1,024 characters and then shows the bridge as unreachable, so a long Google error must arrive
// cut, and cut on a character boundary.
func TestLastErrorIsCutTo1024Bytes(t *testing.T) {
	exact := strings.Repeat("a", maxLastErrorBytes)
	if got := truncateLastError(exact); got != exact {
		t.Fatalf("a %d-byte error was cut to %d bytes", len(exact), len(got))
	}
	if got := truncateLastError(exact + "b"); got != exact {
		t.Fatalf("a %d-byte error became %d bytes, want %d", len(exact)+1, len(got), maxLastErrorBytes)
	}
	// "€" is three bytes and 1,024 is not a multiple of three, so the cut steps back to 1,023.
	if got := truncateLastError(strings.Repeat("€", maxLastErrorBytes)); len(got) != 1023 || !utf8.ValidString(got) {
		t.Fatalf("multi-byte cut = %d bytes (valid UTF-8: %v), want 1023 valid bytes", len(got), utf8.ValidString(got))
	}

	longGoogleError := errors.New(strings.Repeat("google said no. ", 400)) // 6,400 bytes
	for _, setter := range []struct {
		name string
		set  func(t *testing.T, b *Bridge)
	}{
		{"session load failure", func(t *testing.T, b *Bridge) {
			b.loadSessionFn = func() (*libgm.AuthData, error) { return nil, longGoogleError }
			if err := b.Start(); err != nil {
				t.Fatal(err)
			}
		}},
		{"pairing failure", func(t *testing.T, b *Bridge) {
			finished := make(chan struct{})
			b.pairFn = func(context.Context, *libgm.Client, func(string)) error { return longGoogleError }
			b.pairingFinishedFn = func() { close(finished) }
			if err := b.StartPairing(map[string]string{"SID": "not-logged"}); err != nil {
				t.Fatal(err)
			}
			<-finished
		}},
		{"expired cookies", func(t *testing.T, b *Bridge) { b.markCookiesExpired(longGoogleError.Error()) }},
	} {
		t.Run(setter.name, func(t *testing.T) {
			b := NewBridge(zerolog.Nop(), filepath.Join(privateBridgeTestDir(t), "rcs-session.json"))
			setter.set(t, b)
			got := b.PairStatus().LastError
			if got == "" || len(got) > maxLastErrorBytes || !utf8.ValidString(got) {
				t.Fatalf("lastError is %d bytes (valid UTF-8: %v), want 1 to %d", len(got), utf8.ValidString(got), maxLastErrorBytes)
			}
		})
	}
}

func TestParseFolder(t *testing.T) {
	cases := []struct {
		in   string
		want gmproto.ListConversationsRequest_Folder
		ok   bool
	}{
		{"", gmproto.ListConversationsRequest_INBOX, true},
		{"inbox", gmproto.ListConversationsRequest_INBOX, true},
		{"  INBOX  ", gmproto.ListConversationsRequest_INBOX, true},
		{"archive", gmproto.ListConversationsRequest_ARCHIVE, true},
		{"spam_blocked", gmproto.ListConversationsRequest_SPAM_BLOCKED, true},
		{"spam", gmproto.ListConversationsRequest_SPAM_BLOCKED, true},
		{"archived", gmproto.ListConversationsRequest_INBOX, false},
		{"unknown", gmproto.ListConversationsRequest_INBOX, false},
		{"1", gmproto.ListConversationsRequest_INBOX, false},
	}
	for _, tc := range cases {
		got, ok := parseFolder(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Fatalf("parseFolder(%q) = (%v, %v), want (%v, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

// TestSetPingInterval pins the range check. libgm's own SetPingInterval SILENTLY ignores
// out-of-range values, which is how BBD_RCS_PING_MINUTES sat unread for the sidecar's
// whole life without anyone noticing; rejecting loudly here is the point.
func TestSetPingInterval(t *testing.T) {
	cases := []struct {
		d    time.Duration
		want bool
	}{
		{0, false},
		{30 * time.Second, false},
		{time.Minute, true},
		{20 * time.Minute, true},
		{239 * time.Minute, true},
		{4 * time.Hour, false},
		{25 * time.Hour, false},
		{-5 * time.Minute, false},
	}
	for _, tc := range cases {
		b := NewBridge(zerolog.Nop(), filepath.Join(t.TempDir(), "s.json"))
		if got := b.SetPingInterval(tc.d); got != tc.want {
			t.Fatalf("SetPingInterval(%v) = %v, want %v", tc.d, got, tc.want)
		}
		if tc.want && b.pingInterval != tc.d {
			t.Fatalf("accepted %v but stored %v", tc.d, b.pingInterval)
		}
		if !tc.want && b.pingInterval != 0 {
			t.Fatalf("rejected %v but still stored %v", tc.d, b.pingInterval)
		}
	}
}

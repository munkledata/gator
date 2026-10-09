// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
)

var (
	testProviderEpochCurrent = providerEpochFromSession(&libgm.AuthData{
		PairingID: uuid.MustParse("11111111-1111-4111-8111-111111111111"),
	})
	testProviderEpochStale = providerEpochFromSession(&libgm.AuthData{
		PairingID: uuid.MustParse("22222222-2222-4222-8222-222222222222"),
	})
)

func TestProviderEpochMiddlewareRequiresOneExactCurrentHeader(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = testProviderEpochCurrent
	b.mu.Unlock()
	s := NewServer(b, "", zerolog.Nop())

	tests := []struct {
		name   string
		values []string
		wantOK bool
	}{
		{name: "current", values: []string{testProviderEpochCurrent}, wantOK: true},
		{name: "missing"},
		{name: "empty", values: []string{""}},
		{name: "wrong prefix", values: []string{"phone_" + strings.Repeat("A", 43)}},
		{name: "too short", values: []string{"gpe1_A"}},
		{name: "too long", values: []string{"gpe1_" + strings.Repeat("A", 4096)}},
		{name: "padded", values: []string{testProviderEpochCurrent + "="}},
		{name: "folded", values: []string{testProviderEpochCurrent + "," + testProviderEpochStale}},
		{name: "duplicate", values: []string{testProviderEpochCurrent, testProviderEpochCurrent}},
		{name: "stale", values: []string{testProviderEpochStale}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			called := false
			handler := s.providerEpochMW(func(w http.ResponseWriter, _ *http.Request) {
				called = true
				w.WriteHeader(http.StatusNoContent)
			})
			req := httptest.NewRequest(http.MethodPost, "/effect", nil)
			for _, value := range tt.values {
				req.Header.Add(providerEpochHeader, value)
			}
			recorder := httptest.NewRecorder()

			handler(recorder, req)

			if tt.wantOK {
				if !called || recorder.Code != http.StatusNoContent {
					t.Fatalf("current epoch result = (called %v, status %d), want handler status 204", called, recorder.Code)
				}
				return
			}
			if called || recorder.Code != http.StatusConflict {
				t.Fatalf("rejected epoch result = (called %v, status %d), want untouched handler and 409", called, recorder.Code)
			}
			var body map[string]string
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode fixed conflict: %v", err)
			}
			if body["error"] != providerEpochConflictResponse || len(body) != 1 {
				t.Fatalf("conflict body = %#v, want only fixed provider-epoch error", body)
			}
		})
	}
}

func TestEveryProviderIDEffectRouteRejectsMissingEpochBeforeBodyParsing(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = testProviderEpochCurrent
	b.mu.Unlock()
	handler := NewServer(b, "secret", zerolog.Nop()).Handler()

	routes := []string{
		"/conversations",
		"/send",
		"/send-media",
		"/send-reaction",
		"/mark-read",
		"/typing",
		"/media/provider-media-id",
	}
	for _, route := range routes {
		t.Run(route, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, route, strings.NewReader("not-json"))
			req.Header.Set("Authorization", "Bearer secret")
			recorder := httptest.NewRecorder()

			handler.ServeHTTP(recorder, req)

			if recorder.Code != http.StatusConflict {
				t.Fatalf("status = %d, want epoch 409 before JSON parsing; body: %s", recorder.Code, recorder.Body.String())
			}
			if recorder.Body.String() != "{\"error\":\""+providerEpochConflictResponse+"\"}\n" {
				t.Fatalf("body = %q, want fixed provider-epoch conflict", recorder.Body.String())
			}
		})
	}
}

func TestRePairWaitsForPriorProviderEpochRequestToDrain(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = testProviderEpochCurrent
	b.mu.Unlock()
	b.pairFn = func(ctx context.Context, _ *libgm.Client, _ func(string)) error {
		<-ctx.Done()
		return ctx.Err()
	}
	s := NewServer(b, "", zerolog.Nop())
	requestStarted := make(chan struct{})
	releaseRequest := make(chan struct{})
	requestDone := make(chan struct{})
	protected := s.providerEpochMutationMW(func(w http.ResponseWriter, _ *http.Request) {
		close(requestStarted)
		<-releaseRequest
		w.WriteHeader(http.StatusNoContent)
	})
	req := httptest.NewRequest(http.MethodPost, "/effect", nil)
	req.Header.Set(providerEpochHeader, testProviderEpochCurrent)
	go func() {
		protected(httptest.NewRecorder(), req)
		close(requestDone)
	}()
	<-requestStarted

	pairDone := make(chan error, 1)
	go func() { pairDone <- b.StartPairing(map[string]string{"SID": "not-logged"}) }()
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	for {
		b.mutations.mu.Lock()
		closing := b.mutations.phase == mutationGateClosing
		b.mutations.mu.Unlock()
		if closing {
			break
		}
		select {
		case err := <-pairDone:
			t.Fatalf("re-pair crossed an active old-epoch request: %v", err)
		case <-deadline.C:
			t.Fatal("re-pair did not reach the mutation-drain barrier")
		case <-time.After(time.Millisecond):
		}
	}
	select {
	case err := <-pairDone:
		t.Fatalf("re-pair returned while the old-epoch request was still admitted: %v", err)
	default:
	}
	if got := b.Status().ProviderEpoch; got != testProviderEpochCurrent {
		t.Fatalf("provider epoch changed before the admitted request drained: %q", got)
	}

	close(releaseRequest)
	<-requestDone
	if err := <-pairDone; err != nil {
		t.Fatalf("re-pair after drain failed: %v", err)
	}
	if got := b.Status().ProviderEpoch; got != "" {
		t.Fatalf("replacement pairing retained prior provider epoch %q", got)
	}

	// Ensure the background pairing seam exits rather than leaking into later tests.
	b.sessionMu.Lock()
	done := b.cancelPairingLocked()
	b.joinPairingLocked(done)
	b.sessionMu.Unlock()
}

func TestCanceledRePairDrainPreservesCurrentProviderEpoch(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = testProviderEpochCurrent
	b.mu.Unlock()
	lease, err := b.beginMutation()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.release()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err = b.StartPairingContext(ctx, map[string]string{"SID": "not-logged"})
	if !errors.Is(err, errMutationAdmissionClosed) {
		t.Fatalf("canceled re-pair = %v, want mutation-admission error", err)
	}
	if got := b.Status().ProviderEpoch; got != testProviderEpochCurrent {
		t.Fatalf("canceled re-pair changed provider epoch to %q", got)
	}
}

// TestRePairGivesUpOnALibgmCallThatNeverReturns: re-pairing waits for the same drain as Unpair, so
// a libgm call the phone never answers must not block it forever or keep mutations paused either.
func TestRePairGivesUpOnALibgmCallThatNeverReturns(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.providerEpoch = testProviderEpochCurrent
	b.mu.Unlock()
	b.mutationDrainTimeoutOverride = 50 * time.Millisecond
	b.pairFn = func(context.Context, *libgm.Client, func(string)) error {
		return errors.New("pairing must not start while a libgm call is stuck")
	}
	startStuckLibgmCall(t, b)

	pairDone := make(chan error, 1)
	go func() { pairDone <- b.StartPairing(map[string]string{"SID": "not-logged"}) }()
	select {
	case err := <-pairDone:
		if !errors.Is(err, errMutationAdmissionClosed) {
			t.Fatalf("re-pair with a stuck libgm call = %v, want a mutation-admission error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("re-pair was still waiting for the stuck libgm call after 2s")
	}
	if got := b.Status().ProviderEpoch; got != testProviderEpochCurrent {
		t.Fatalf("failed re-pair changed provider epoch to %q", got)
	}
	if !mutationsAdmitted(b) {
		t.Fatal("mutations are still paused after re-pair gave up")
	}
}

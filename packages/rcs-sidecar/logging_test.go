// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
)

type loggerRuntimeTypeCanary struct{}

type loggerSignalCanary string

func (loggerSignalCanary) Signal() {}

func (signal loggerSignalCanary) String() string { return string(signal) }

func captureLogger() (zerolog.Logger, *bytes.Buffer) {
	var sink bytes.Buffer
	return zerolog.New(&sink).Level(zerolog.TraceLevel), &sink
}

func assertSinkOmits(t *testing.T, sink *bytes.Buffer, canaries ...string) {
	t.Helper()
	output := sink.String()
	for _, canary := range canaries {
		if strings.Contains(output, canary) {
			t.Fatalf("log sink exposed private canary %q: %s", canary, output)
		}
	}
}

func decodeFirstLogEntry(t *testing.T, sink *bytes.Buffer) map[string]any {
	t.Helper()
	line, _, _ := strings.Cut(strings.TrimSpace(sink.String()), "\n")
	if line == "" {
		t.Fatal("expected a log entry, got none")
	}
	var entry map[string]any
	if err := json.Unmarshal([]byte(line), &entry); err != nil {
		t.Fatalf("decode log entry: %v\nentry: %s", err, line)
	}
	return entry
}

func TestSafeErrorLoggerUsesClosedLabels(t *testing.T) {
	log, sink := captureLogger()
	const errorCanary = "PRIVATE_ERROR_DETAIL_CANARY"
	const operationCanary = "PRIVATE_OPERATION_CANARY"
	err := errors.New(errorCanary)

	withSafeError(log.Error(), err).
		Str("operation", reviewedOperation(operationCanary)).
		Msg("Operation failed")

	assertSinkOmits(t, sink, errorCanary, operationCanary)
	entry := decodeFirstLogEntry(t, sink)
	if entry["error_class"] != "other" {
		t.Fatalf("error_class = %v, want other", entry["error_class"])
	}
	if entry["operation"] != "unsupported" {
		t.Fatalf("operation = %v, want unsupported", entry["operation"])
	}
}

func TestLibGMLoggerIsIsolatedFromBridgeSink(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	client := bridge.newClient(nil, 0)
	const dependencyCanary = "PRIVATE_DECRYPTED_LIBGM_PAYLOAD_CANARY"

	client.Logger.Error().
		Str("decrypted_data", dependencyCanary).
		Msg("libgm dependency canary")
	bridge.log.Info().Msg("Bridge-owned logger remains active")

	assertSinkOmits(t, sink, dependencyCanary, "libgm dependency canary", "decrypted_data")
	entry := decodeFirstLogEntry(t, sink)
	if entry[zerolog.MessageFieldName] != "Bridge-owned logger remains active" {
		t.Fatalf("bridge-owned log entry = %v, want bridge message", entry)
	}
}

func TestSignalLoggerUsesClosedLabel(t *testing.T) {
	log, sink := captureLogger()
	const signalCanary = "PRIVATE_SIGNAL_CANARY"

	log.Info().Str("signal", reviewedSignal(loggerSignalCanary(signalCanary))).Msg("Shutting down")

	assertSinkOmits(t, sink, signalCanary)
	entry := decodeFirstLogEntry(t, sink)
	if entry["signal"] != "other" {
		t.Fatalf("signal = %v, want other", entry["signal"])
	}
}

func TestSessionLoadFailurePreservesStatusWithoutLoggingPathOrError(t *testing.T) {
	log, sink := captureLogger()
	const pathCanary = "PRIVATE_SESSION_PATH_CANARY"
	const errorCanary = "PRIVATE_SESSION_ERROR_CANARY"
	bridge := NewBridge(log, pathCanary)
	bridge.loadSessionFn = func() (*libgm.AuthData, error) {
		return nil, &os.PathError{Op: "open", Path: pathCanary, Err: errors.New(errorCanary)}
	}

	if err := bridge.Start(); err != nil {
		t.Fatalf("Start() = %v, want runtime failure reported through status", err)
	}
	status := bridge.PairStatus()
	if status.State != string(StateFailed) {
		t.Fatalf("state = %q, want %q", status.State, StateFailed)
	}
	if !strings.Contains(status.LastError, pathCanary) || !strings.Contains(status.LastError, errorCanary) {
		t.Fatalf("functional status lost detailed failure: %q", status.LastError)
	}
	assertSinkOmits(t, sink, pathCanary, errorCanary)
}

func TestRecoverMiddlewareKeepsPanicAndPathOutOfLogs(t *testing.T) {
	log, sink := captureLogger()
	srv := &Server{log: log}
	const panicCanary = "PRIVATE_PANIC_CANARY"
	const pathCanary = "private-path-canary"
	req := httptest.NewRequest(http.MethodGet, "http://localhost/"+pathCanary, nil)
	rec := httptest.NewRecorder()

	srv.recoverMW(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic(panicCanary)
	})).ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
	if !strings.Contains(rec.Body.String(), "internal error") {
		t.Fatalf("response body = %q, want stable internal-error response", rec.Body.String())
	}
	assertSinkOmits(t, sink, panicCanary, pathCanary)
	entry := decodeFirstLogEntry(t, sink)
	if _, exists := entry["panic"]; exists {
		t.Fatalf("panic field reached log sink: %v", entry)
	}
	if _, exists := entry["path"]; exists {
		t.Fatalf("path field reached log sink: %v", entry)
	}
}

func TestSendFailureKeepsMessageIdentifiersOutOfLogs(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	srv := NewServer(bridge, "test-secret", log)
	const conversationCanary = "PRIVATE_CONVERSATION_ID_CANARY"
	const textCanary = "PRIVATE_MESSAGE_TEXT_CANARY"
	const tmpIDCanary = "PRIVATE_TMP_ID_CANARY"
	body := fmt.Sprintf(
		`{"conversationID":%q,"text":%q,"tmpID":%q}`,
		conversationCanary,
		textCanary,
		tmpIDCanary,
	)
	req := httptest.NewRequest(http.MethodPost, "/send", strings.NewReader(body))
	rec := httptest.NewRecorder()

	srv.handleSend(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d; body: %s", rec.Code, http.StatusBadGateway, rec.Body.String())
	}
	assertSinkOmits(t, sink, conversationCanary, textCanary, tmpIDCanary)
	entry := decodeFirstLogEntry(t, sink)
	if entry["operation"] != "send" {
		t.Fatalf("operation = %v, want send", entry["operation"])
	}
	if entry["status"] != float64(http.StatusBadGateway) {
		t.Fatalf("status metadata = %v, want %d", entry["status"], http.StatusBadGateway)
	}
}

func TestReactionFailureKeepsMessageAndActionOutOfLogs(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	srv := NewServer(bridge, "test-secret", log)
	const conversationCanary = "PRIVATE_REACTION_CONVERSATION_CANARY"
	const messageCanary = "PRIVATE_REACTION_MESSAGE_CANARY"
	const emojiCanary = "PRIVATE_REACTION_EMOJI_CANARY"
	const actionCanary = "PRIVATE_REACTION_ACTION_CANARY"
	body := fmt.Sprintf(
		`{"conversationID":%q,"messageID":%q,"emoji":%q,"action":%q}`,
		conversationCanary,
		messageCanary,
		emojiCanary,
		actionCanary,
	)
	req := httptest.NewRequest(http.MethodPost, "/send-reaction", strings.NewReader(body))
	rec := httptest.NewRecorder()

	srv.handleSendReaction(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d; body: %s", rec.Code, http.StatusBadGateway, rec.Body.String())
	}
	assertSinkOmits(t, sink, conversationCanary, messageCanary, emojiCanary, actionCanary)
	entry := decodeFirstLogEntry(t, sink)
	if entry["operation"] != "send_reaction" {
		t.Fatalf("operation = %v, want send_reaction", entry["operation"])
	}
}

func TestMissingCookieLogRetainsOnlyCount(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	srv := NewServer(bridge, "test-secret", log)
	const cookieNameCanary = "PRIVATE_COOKIE_NAME_CANARY"
	const cookieValueCanary = "PRIVATE_COOKIE_VALUE_CANARY"
	body := fmt.Sprintf(`{"cookies":%q}`, cookieNameCanary+"="+cookieValueCanary)
	req := httptest.NewRequest(http.MethodPost, "/reauth-cookies", strings.NewReader(body))
	rec := httptest.NewRecorder()

	srv.handleReauthCookies(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d; body: %s", rec.Code, http.StatusConflict, rec.Body.String())
	}
	assertSinkOmits(t, sink, cookieNameCanary, cookieValueCanary)
	entry := decodeFirstLogEntry(t, sink)
	if _, exists := entry["missing"]; exists {
		t.Fatalf("cookie-name list reached log sink: %v", entry)
	}
	count, ok := entry["missing_count"].(float64)
	if !ok || count < 1 {
		t.Fatalf("missing_count = %v, want a positive bounded count", entry["missing_count"])
	}
}

func TestAuthRetryKeepsErrorAndOperationProseOutOfLogs(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	bridge.reconnectFn = func() (bool, error) { return true, nil }
	const errorCanary = "PRIVATE_AUTH_ERROR_CANARY"
	const operationCanary = "PRIVATE_AUTH_OPERATION_CANARY"
	authErr := fmt.Errorf("%s: %w", errorCanary, events.ErrInvalidCredentials)
	calls := 0

	err := bridge.withReauthRetry(operationCanary, func() error {
		calls++
		return authErr
	})

	if !errors.Is(err, events.ErrInvalidCredentials) {
		t.Fatalf("returned error = %v, want original auth failure", err)
	}
	if calls != 2 {
		t.Fatalf("operation calls = %d, want initial call plus one live-session retry", calls)
	}
	assertSinkOmits(t, sink, errorCanary, operationCanary)
	if !strings.Contains(sink.String(), `"operation":"unsupported"`) {
		t.Fatalf("log did not retain reviewed operation label: %s", sink.String())
	}
}

func TestCookieExpiryPreservesStateWithoutLoggingReason(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	bridge.mu.Lock()
	bridge.providerEpoch = "gpe1_cookie_expiry"
	bridge.mu.Unlock()
	_, eventCh := bridge.Subscribe()
	const reasonCanary = "PRIVATE_COOKIE_EXPIRY_REASON_CANARY"

	bridge.markCookiesExpired(reasonCanary)

	status := bridge.PairStatus()
	if status.State != string(StateFailed) {
		t.Fatalf("state = %q, want %q", status.State, StateFailed)
	}
	if !strings.Contains(status.LastError, reasonCanary) {
		t.Fatalf("functional status lost detailed reason: %q", status.LastError)
	}
	select {
	case event := <-eventCh:
		var alert struct {
			AlertType     string `json:"alertType"`
			ProviderEpoch string `json:"providerEpoch"`
		}
		if err := json.Unmarshal(event, &alert); err != nil {
			t.Fatalf("decode cookie-expiry alert: %v", err)
		}
		if alert.AlertType != "GAIA_LOGGED_OUT" || alert.ProviderEpoch != "gpe1_cookie_expiry" {
			t.Fatalf("alert event = %s, want current provider-stamped GAIA_LOGGED_OUT", event)
		}
	default:
		t.Fatal("expected GAIA_LOGGED_OUT alert event")
	}
	assertSinkOmits(t, sink, reasonCanary)
}

func TestEventLoggingOmitsErrorsRuntimeTypesAndUnreviewedKinds(t *testing.T) {
	t.Run("listen error", func(t *testing.T) {
		log, sink := captureLogger()
		bridge := NewBridge(log, "")
		const errorCanary = "PRIVATE_LISTEN_ERROR_CANARY"

		bridge.handleEvent(0, &events.ListenFatalError{Error: errors.New(errorCanary)})

		assertSinkOmits(t, sink, errorCanary)
		if !strings.Contains(sink.String(), `"error_class":"other"`) {
			t.Fatalf("log did not retain closed error class: %s", sink.String())
		}
	})

	t.Run("runtime type", func(t *testing.T) {
		log, sink := captureLogger()
		bridge := NewBridge(log, "")

		bridge.handleEvent(0, loggerRuntimeTypeCanary{})

		assertSinkOmits(t, sink, "loggerRuntimeTypeCanary")
	})

	t.Run("event kind", func(t *testing.T) {
		log, sink := captureLogger()
		bridge := NewBridge(log, "")
		const kindCanary = "PRIVATE_EVENT_KIND_CANARY"

		bridge.broadcast(kindCanary, map[string]any{"unsupported": make(chan int)})

		assertSinkOmits(t, sink, kindCanary)
		if !strings.Contains(sink.String(), `"event_kind":"unsupported"`) {
			t.Fatalf("log did not retain reviewed event label: %s", sink.String())
		}
	})
}

// TestLibgmEventPanicIsRecoveredAndLogsOnlyItsClass: libgm calls the event handler on its own
// goroutine, where a panic would end the sidecar. The handler recovers, logs only a closed error
// class (the panic value can hold message text), lets go of the bridge lock and handles the next
// event normally.
func TestLibgmEventPanicIsRecoveredAndLogsOnlyItsClass(t *testing.T) {
	log, sink := captureLogger()
	b := NewBridge(log, "")
	handler := b.eventHandler(0)

	// Reading the fields of a nil message panics inside handleEvent while it holds b.mu.
	handler((*libgm.WrappedMessage)(nil))

	next := make(chan struct{})
	go func() {
		defer close(next)
		handler(&events.PhoneNotResponding{})
	}()
	select {
	case <-next:
	case <-time.After(time.Second):
		t.Fatal("the bridge lock was still held after the recovered panic")
	}
	if b.Status().PhoneResponding {
		t.Fatal("the event after the panic was not handled")
	}
	entry := decodeFirstLogEntry(t, sink)
	if entry["level"] != "error" || entry[zerolog.MessageFieldName] != "Recovered panic in handler" ||
		entry["operation"] != "libgm_event" || entry["error_class"] != "other" {
		t.Fatalf("log entry = %v, want the recovered-panic error with operation libgm_event and class other", entry)
	}
	assertSinkOmits(t, sink, "nil pointer", "invalid memory address", "runtime error")
}

func TestSlowSubscriberLogOmitsSubscriberID(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	_, _ = bridge.Subscribe()

	for i := 0; i <= eventBufferPerSub; i++ {
		bridge.broadcast("message", map[string]any{"sequence": i})
	}

	entry := decodeFirstLogEntry(t, sink)
	if _, exists := entry["subscriber"]; exists {
		t.Fatalf("subscriber ID reached log sink: %v", entry)
	}
	if entry["event_kind"] != "message" {
		t.Fatalf("event_kind = %v, want message", entry["event_kind"])
	}
}

// dropLogEntries returns the "Dropping events" and "caught up" entries in the log sink.
// It fails the test if any entry carries a subscriber ID.
func dropLogEntries(t *testing.T, sink *bytes.Buffer) (started, caughtUp []map[string]any) {
	t.Helper()
	for _, line := range strings.Split(strings.TrimSpace(sink.String()), "\n") {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("decode log entry: %v\nentry: %s", err, line)
		}
		if _, exists := entry["subscriber"]; exists {
			t.Fatalf("subscriber ID reached log sink: %v", entry)
		}
		switch entry[zerolog.MessageFieldName] {
		case "Dropping events for slow /events consumer":
			started = append(started, entry)
		case "Slow /events consumer caught up after dropping events":
			caughtUp = append(caughtUp, entry)
		}
	}
	return started, caughtUp
}

func TestSlowSubscriberDropsAreLoggedOncePerEpisode(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	_, ch := bridge.Subscribe()

	// Fill the subscriber's buffer, then drop three more lines.
	for i := 0; i < eventBufferPerSub+3; i++ {
		bridge.broadcast("message", map[string]any{"sequence": i})
	}
	// The consumer works its backlog down below half the buffer, so the next line
	// ends the episode.
	for len(ch) >= eventBufferPerSub/2 {
		<-ch
	}
	bridge.broadcast("message", map[string]any{"sequence": "after"})

	started, caughtUp := dropLogEntries(t, sink)
	if len(started) != 1 || started[0]["event_kind"] != "message" {
		t.Fatalf("drop-start entries = %v, want exactly one with event_kind message; log: %s", started, sink.String())
	}
	if len(caughtUp) != 1 || caughtUp[0]["count"] != float64(3) {
		t.Fatalf("caught-up entries = %v, want exactly one with count 3; log: %s", caughtUp, sink.String())
	}
}

func TestSlowSubscriberThatBarelyKeepsUpLogsOneEpisode(t *testing.T) {
	log, sink := captureLogger()
	bridge := NewBridge(log, "")
	_, ch := bridge.Subscribe()

	// Fill the subscriber's buffer.
	for i := 0; i < eventBufferPerSub; i++ {
		bridge.broadcast("message", map[string]any{"sequence": i})
	}
	// Overload: the consumer reads one line for every two that arrive. Each cycle
	// frees one slot, the first line fills it, and the second line is dropped.
	const cycles = 1000
	for i := 0; i < cycles; i++ {
		<-ch
		bridge.broadcast("message", map[string]any{"sequence": "first"})
		bridge.broadcast("message", map[string]any{"sequence": "second"})
	}
	// The overload ends: the consumer empties its backlog, then one more line arrives.
	for len(ch) > 0 {
		<-ch
	}
	bridge.broadcast("message", map[string]any{"sequence": "after"})

	started, caughtUp := dropLogEntries(t, sink)
	if len(started) != 1 {
		t.Fatalf("got %d drop-start entries, want 1", len(started))
	}
	if len(caughtUp) != 1 {
		t.Fatalf("got %d caught-up entries, want 1", len(caughtUp))
	}
	if caughtUp[0]["count"] != float64(cycles) {
		t.Fatalf("caught-up count = %v, want %d (every dropped line)", caughtUp[0]["count"], cycles)
	}
}

func TestBoundedLogCount(t *testing.T) {
	if got := boundedLogCount(-1); got != 0 {
		t.Fatalf("boundedLogCount(-1) = %d, want 0", got)
	}
	if got := boundedLogCount(1_000_000_001); got != 1_000_000_000 {
		t.Fatalf("boundedLogCount(over max) = %d, want 1000000000", got)
	}
}

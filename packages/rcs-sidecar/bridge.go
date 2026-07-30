// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// PairState is the pairing state machine surfaced by GET /pair/status.
type PairState string

const (
	StateIdle            PairState = "idle"
	StateAwaitingCookies PairState = "awaiting_cookies"
	StatePairing         PairState = "pairing"
	StateAwaitingEmoji   PairState = "awaiting_emoji"
	StatePaired          PairState = "paired"
	StateFailed          PairState = "failed"
)

// eventBufferPerSub is how many NDJSON lines a slow /events consumer may lag
// before we drop-and-log on it (protecting the libgm callback goroutine).
const eventBufferPerSub = 256

// reauthSettleTimeout bounds how long POST /reauth-cookies waits for the fresh
// long-poll to open before reporting the connected state. The reconnect's
// long-poll is spawned async by libgm (Connect -> go doLongPoll), so we give it
// a short window to settle so the common (cookies-now-valid) case reports
// connected:true immediately; GET /status reflects the fully settled value.
const reauthSettleTimeout = 2500 * time.Millisecond

// errNotPaired is returned by cookie reauth when there is no paired session to
// refresh — pairing (emoji tap) is /pair/start's job, not this route's.
var errNotPaired = errors.New("not paired — pair first via /pair/start before refreshing cookies")

// reauthDebounce is the minimum gap between automatic token-refresh reconnects
// (reconnectForAuth). A burst of sends that all hit the same expired token must
// trigger AT MOST one reconnect — the rest retry against the already-refreshed
// session rather than each tearing the long-poll down again.
const reauthDebounce = 10 * time.Second

// retrySettleTimeout bounds how long withReauthRetry waits for the refreshed
// long-poll to finish re-establishing BEFORE it retries the operation. The token
// refresh (reconnectForAuth) only blocks reauthSettleTimeout (2.5s) — often too
// short for the long-poll to reconnect — so the immediate retry would race a
// not-yet-connected client and fail, surfacing as a 500 that "works on the next
// send". This extra bounded wait lets the retry land on a live session.
const retrySettleTimeout = 8 * time.Second

// maxPostRefreshAttempts bounds how many times withReauthRetry re-runs the operation
// AFTER a token refresh, re-awaiting the refreshed long-poll to settle before each
// attempt. A single attempt (the old behavior) loses the race when the reconnect's
// long-poll is slow to re-establish (slow network / host waking from sleep): the one
// retry fires against a not-yet-connected client and the send fails, "works on the next
// send". Retrying a few times against a re-checked connection turns that into a success.
// Bounded so a genuinely dead token/cookie set still fails fast (see the connected-break
// in the loop below) instead of hanging the send.
const maxPostRefreshAttempts = 3

// reauthLadderBudget caps the TOTAL wall time of the auth-retry ladder in withReauthRetry.
//
// Without it the ladder is unbounded in practice: reauthSettleTimeout + 3 x (retrySettleTimeout +
// rpcTimeout) is 116.5s, plus an un-timeouted cli.Reconnect(). The daemon's own budget for a
// sidecar request is 35s, so every attempt past ~35s is work whose result nobody is waiting for —
// and the client has already recorded a failure. Observed on prod: regime-A failures arrived at
// 27.0s +/- 0.03s intervals, exactly reauthSettleTimeout + 3 x retrySettleTimeout.
//
// 25s leaves the daemon's 35s budget room to receive the answer.
const reauthLadderBudget = 25 * time.Second

// rpcTimeout bounds one blocking libgm RPC (GetConversation/SendMessage/…).
// libgm's sendMessageWithParams waits 5s for the phone's reply then blocks on the
// response channel with NO hard timeout (session_handler.go), so a dead long-poll
// would hang the HTTP handler — and the whole app→server→sidecar send chain —
// forever. This cap converts that hang into a clean, retryable error. Generous so
// a slow-but-live send is never cut off.
const rpcTimeout = 30 * time.Second

// errRPCTimeout is returned when a libgm RPC does not complete within rpcTimeout.
// It is NOT an auth error, so it is surfaced to the caller (the app shows a failed
// bubble the user can retry) rather than triggering a token refresh — a send that
// timed out MAY have reached Google, so auto-retrying it risks a double-send.
var errRPCTimeout = errors.New("timed out waiting for Google Messages — the phone or bridge connection may be down")

// Bridge wraps a single libgm.Client, owns the AuthData session file, tracks the
// pairing/connection state, and fans out normalized events to /events consumers.
// All mutable state is guarded: `mu` for client+pair state, `hubMu` for the
// subscriber set. The libgm event callback never blocks on a subscriber.
type Bridge struct {
	log         zerolog.Logger
	sessionFile string

	mu        sync.RWMutex
	cli       *libgm.Client
	sess      *libgm.AuthData
	state     PairState
	emoji     string
	lastError string

	phoneID           string
	browserActive     bool
	phoneResponding   bool
	lastPhoneResponse time.Time

	// Serializes + debounces the automatic token-refresh reconnect so concurrent
	// sends that all hit an expired token trigger at most one reconnect.
	reauthMu   sync.Mutex
	lastReauth time.Time

	// The token-refresh reconnect used by withReauthRetry. Real code leaves this
	// nil (defaults to reconnectForAuth); tests inject a stub to exercise the
	// retry logic without a live libgm session.
	reconnectFn func() (bool, error)

	// The settle-wait used between post-refresh retries in withReauthRetry. Real code
	// leaves this nil (defaults to awaitConnected(retrySettleTimeout)); tests inject a
	// stub to drive the multi-attempt settle loop without a live session.
	settleFn func() bool

	// The two PAGING libgm calls, as injectable seams. Real code leaves these nil (the
	// methods resolve b.cli themselves); tests install a blocking/erroring stub to prove
	// the timeout + reauth wrappers actually engage, without a live Google session.
	listConvsFn func(count int, folder gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error)
	fetchMsgsFn func(convID string, count int64, cursor *gmproto.Cursor) (*gmproto.ListMessagesResponse, error)

	// Overrides rpcTimeout when > 0. Tests set a few milliseconds so the timeout
	// assertions run instantly instead of waiting out the real 30s cap.
	rpcTimeoutOverride time.Duration

	// libgm liveness-ping cadence, applied to every client this bridge creates. Zero
	// leaves libgm's own default (see SetPingInterval).
	pingInterval time.Duration

	// The last cookie set applied via ReauthCookies, guarded by reauthMu (its only
	// reader/writer). Lets a scheduled cookie scrape skip a redundant long-poll reconnect
	// when it re-POSTs UNCHANGED cookies — the common case, since Google's cookies rotate
	// over hours, not the scrape interval.
	lastCookies map[string]string

	hubMu       sync.Mutex
	subscribers map[int]chan []byte
	nextSubID   int
}

func NewBridge(log zerolog.Logger, sessionFile string) *Bridge {
	return &Bridge{
		log:             log,
		sessionFile:     sessionFile,
		state:           StateIdle,
		phoneResponding: true,
		subscribers:     make(map[int]chan []byte),
	}
}

// SetPingInterval sets how often libgm sends its liveness ("ditto activity") ping to the
// phone. It must be called BEFORE Start()/StartPairing(), since it is applied to each
// client at construction.
//
// libgm's CONSTRUCTOR default is 60s — 1,440 phone round-trips a day, on a battery-powered
// device, purely to notice a disconnect we also notice through the long-poll and the
// supervisor's health poll. That 60s is a library default nobody is meant to keep: upstream
// mautrix-gmessages' own connector always overrides it (connector/client.go), and its
// shipped example-config.yaml sets `ping_interval: 20m` — which is plainly where bbd's
// `rcsPingMinutes` default of 20 came from. bbd has exported it as BBD_RCS_PING_MINUTES
// since day one, but nothing here ever read it, so the setting was inert and we ran at 60s.
//
// libgm SILENTLY IGNORES anything outside [1 minute, 4 hours) (Client.SetPingInterval), so
// out-of-range values are rejected here instead — a silently-ignored setting is how the
// last one went unnoticed. Returns false when the value was refused.
func (b *Bridge) SetPingInterval(d time.Duration) bool {
	if d < time.Minute || d >= 4*time.Hour {
		return false
	}
	b.pingInterval = d
	return true
}

// newClient builds a libgm client with this bridge's event handler and ping cadence.
// Both construction sites (resume in Start, fresh pair in StartPairing) go through it so
// a new client-level setting can never be applied to only one of them.
func (b *Bridge) newClient(sess *libgm.AuthData) *libgm.Client {
	cli := libgm.NewClient(sess, nil, b.log)
	cli.SetEventHandler(b.handleEvent)
	if b.pingInterval > 0 {
		cli.SetPingInterval(b.pingInterval)
	}
	return cli
}

// rpcDeadline is the hard timeout for one libgm RPC — rpcTimeout, unless a test
// shortened it via rpcTimeoutOverride.
func (b *Bridge) rpcDeadline() time.Duration {
	if b.rpcTimeoutOverride > 0 {
		return b.rpcTimeoutOverride
	}
	return rpcTimeout
}

// Start resumes a saved session if there is one. It NEVER returns an error for a
// credential/connectivity problem — only for something that makes the process itself
// unusable (currently: nothing).
//
// THE BUG THIS EXISTS TO PREVENT (2026-07-23 → 2026-07-27 outage): this used to return
// an error when `cli.Connect()` failed, and main() turned that into log.Fatal. Google's
// token refresh rejects a >24h-stale cookie set with HTTP 401, so an expired session made
// the process UN-BOOTABLE — and the only route that can install fresh cookies
// (POST /reauth-cookies) is served by this very process. Expired credentials therefore
// meant "cannot boot", which meant "cannot accept new credentials", which meant the
// credentials stayed expired. bbd's supervisor gave up 62s later and RCS was silently
// dead for four days while a LaunchAgent delivered 388 perfectly good cookie sets to a
// socket nobody was listening on.
//
// A connect failure is a RUNTIME state, not a startup precondition — exactly how a
// runtime cookie expiry is already treated (see handleEvent's GaiaLoggedOut case, which
// records state and keeps serving). We keep `sess`/`cli` populated so isPairedLocked()
// still holds, which is what lets ReauthCookies repair the session in place.
func (b *Bridge) Start() error {
	sess, err := b.loadSession()
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			b.mu.Lock()
			b.state = StateAwaitingCookies
			b.mu.Unlock()
			b.log.Info().Msg("No session file — starting unpaired (awaiting cookies)")
			return nil
		}
		// A corrupt or unreadable session is not fatal either: stay up so the operator can
		// re-pair through the HTTP surface. We deliberately do NOT fall through to
		// awaiting_cookies — that state invites /pair/start to overwrite a session file
		// that may be recoverable (e.g. a transient permissions problem).
		b.mu.Lock()
		b.state = StateFailed
		b.lastError = "failed to load session: " + err.Error() + " — re-pair on the server dashboard"
		b.mu.Unlock()
		b.log.Error().Err(err).Msg("Failed to load session — staying up unpaired so the session can be repaired")
		return nil
	}

	cli := b.newClient(sess)

	b.mu.Lock()
	b.sess = sess
	b.cli = cli
	b.state = StatePaired
	if sess.Mobile != nil {
		b.phoneID = sess.Mobile.GetSourceID()
	}
	b.mu.Unlock()

	if err := safeConnect(cli); err != nil {
		// Keep sess/cli set: isPairedLocked() stays true, so a fresh cookie POST can
		// repair this in place without a phone-side re-pair.
		b.mu.Lock()
		b.state = StateFailed
		b.lastError = "failed to connect with saved session: " + err.Error() +
			" — refresh the Google cookies (automatic) or re-pair on the server dashboard"
		b.mu.Unlock()
		b.log.Error().Err(err).
			Msg("Could not connect with the saved session — staying up so fresh cookies can repair it")
		// Announce it the same way a runtime logout is announced, so bbd's alert path fires.
		b.broadcast("alert", map[string]any{"alertType": "GAIA_LOGGED_OUT"})
		return nil
	}
	b.log.Info().Msg("Resumed saved session — connecting without re-pairing")
	go b.snapshotConversationsAfter(3 * time.Second)
	return nil
}

// safeConnect calls cli.Connect() and converts a PANIC into an ordinary error.
//
// Making the connect error non-fatal is not enough on its own: libgm can panic rather than
// return. A session missing `refresh_key` sends a nil `*crypto.JWK` into
// `GetPrivateKey`/`GetPublicKey` (libgm crypto/ecdsa.go:41,49) and segfaults inside
// `refreshAuthToken` (client.go:426) — reached from Connect (client.go:219). An unrecovered
// panic in main's goroutine kills the process exactly as dead as the log.Fatal we just
// removed, and lands us straight back in the un-bootable deadlock this whole change exists to
// prevent. Found by running the rebuilt binary against a deliberately damaged session before
// deploying it. A partly-written or hand-edited session file is a real way to reach this.
func safeConnect(cli *libgm.Client) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("libgm panicked while connecting (session is likely corrupt or incomplete): %v", r)
		}
	}()
	return cli.Connect()
}

func (b *Bridge) loadSession() (*libgm.AuthData, error) {
	f, err := os.Open(b.sessionFile)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var sess libgm.AuthData
	if err := json.NewDecoder(f).Decode(&sess); err != nil {
		return nil, fmt.Errorf("failed to decode session file: %w", err)
	}
	return &sess, nil
}

// saveSession atomically persists the current AuthData blob at mode 0600.
func (b *Bridge) saveSession() {
	b.mu.RLock()
	sess := b.sess
	b.mu.RUnlock()
	if sess == nil {
		return
	}
	data, err := json.Marshal(sess)
	if err != nil {
		b.log.Err(err).Msg("Failed to marshal session")
		return
	}
	dir := filepath.Dir(b.sessionFile)
	tmp, err := os.CreateTemp(dir, ".session-*.tmp")
	if err != nil {
		b.log.Err(err).Msg("Failed to create temp session file")
		return
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op if the rename below succeeded
	if err := tmp.Chmod(0600); err != nil {
		tmp.Close()
		b.log.Err(err).Msg("Failed to chmod temp session file")
		return
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		b.log.Err(err).Msg("Failed to write temp session file")
		return
	}
	if err := tmp.Close(); err != nil {
		b.log.Err(err).Msg("Failed to close temp session file")
		return
	}
	if err := os.Rename(tmpName, b.sessionFile); err != nil {
		b.log.Err(err).Msg("Failed to rename session file into place")
		return
	}
}

// ---- pairing ----

// StartPairing kicks off Gaia pairing in the background from the given cookies.
// The emoji is surfaced via GET /pair/status while the human taps it.
func (b *Bridge) StartPairing(cookies map[string]string) error {
	b.mu.Lock()
	if b.state == StatePairing || b.state == StateAwaitingEmoji {
		b.mu.Unlock()
		return errors.New("pairing already in progress")
	}
	sess := libgm.NewAuthData()
	sess.SetCookies(cookies)
	cli := b.newClient(sess)
	b.sess = sess
	b.cli = cli
	b.state = StatePairing
	b.emoji = ""
	b.lastError = ""
	b.mu.Unlock()

	go func() {
		// DoGaiaPairing internally reconnects (spawns the long-poll) on success,
		// so we must NOT call Connect() again afterwards — just snapshot once the
		// reconnect settles.
		err := cli.DoGaiaPairing(context.Background(), func(emoji string) {
			b.mu.Lock()
			b.emoji = emoji
			b.state = StateAwaitingEmoji
			b.mu.Unlock()
			b.log.Info().Msg("Pairing emoji ready — awaiting tap on phone")
		})
		if err != nil {
			explained := explainPairErr(err)
			b.mu.Lock()
			b.state = StateFailed
			b.lastError = explained.Error()
			b.mu.Unlock()
			b.log.Err(err).Msg("Gaia pairing failed")
			return
		}
		b.saveSession()
		b.mu.Lock()
		b.state = StatePaired
		b.emoji = ""
		if b.sess != nil && b.sess.Mobile != nil {
			b.phoneID = b.sess.Mobile.GetSourceID()
		}
		b.mu.Unlock()
		b.log.Info().Msg("Pairing complete — session saved")
		b.snapshotConversationsAfter(3 * time.Second)
	}()
	return nil
}

// Unpair disconnects, deletes the session file, and resets to unpaired.
func (b *Bridge) Unpair() error {
	b.mu.Lock()
	cli := b.cli
	b.cli = nil
	b.sess = nil
	b.state = StateAwaitingCookies
	b.emoji = ""
	b.phoneID = ""
	b.lastError = ""
	b.mu.Unlock()

	if cli != nil {
		cli.Disconnect()
	}
	if err := os.Remove(b.sessionFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("failed to delete session file: %w", err)
	}
	b.log.Info().Msg("Unpaired — session deleted")
	return nil
}

// ReauthCookies refreshes an EXISTING paired session's Google cookies without
// re-pairing (no emoji tap). It is the recovery for the #1 operational failure
// mode: Google cookies expire, the long-poll starts 401/403-ing, and the
// session goes connected:false until fresh cookies are supplied.
//
// Mechanism (verified against libgm v0.2605.0 source):
//   - AuthData.SetCookies(map) swaps the live cookie set under the CookiesLock;
//     every request (long-poll ReceiveMessagesURLGoogle + the tachyon
//     RegisterRefresh) attaches them via AddCookiesToRequest (http.go).
//   - Client.Reconnect() closes the stale long-poll and re-runs Connect()
//     (refreshAuthToken + a fresh long-poll) REUSING the saved Tachyon token,
//     RefreshKey, Browser and Mobile identity — so this is a pure cookie swap,
//     never a re-pair. This mirrors exactly what libgm itself does after a
//     successful pairing (pair_google.go: DoGaiaPairing -> go c.Reconnect()).
//
// Only valid when already paired; an unpaired bridge returns errNotPaired
// (pairing is /pair/start's job). The reconnect's long-poll is spawned async,
// so we wait briefly for it to open and report the best-known connected state;
// GET /status reflects the fully settled value.
func (b *Bridge) ReauthCookies(cookies map[string]string) (bool, error) {
	b.mu.Lock()
	cli := b.cli
	sess := b.sess
	paired := b.isPairedLocked()
	b.mu.Unlock()

	if !paired || cli == nil || sess == nil {
		return false, errNotPaired
	}

	// Serialize with the on-demand token-refresh reconnect (reconnectForAuth) so a
	// SCHEDULED cookie refresh (the host's every-15-minute LaunchAgent) and an in-flight
	// send-triggered refresh can never run two overlapping libgm Reconnect()s.
	b.reauthMu.Lock()
	defer b.reauthMu.Unlock()

	// Apply the cookies WITHOUT reconnecting whenever we can.
	//
	// cli.Reconnect() calls closeLongPolling(), and libgm's session handler does not cancel or
	// drain its responseWaiters when the poll dies — an RPC that was in flight simply never
	// receives its response and blocks until our own 30s rpcTimeout fires. That surfaces as
	// errRPCTimeout, which is not an auth error, so it is returned unretried as a 502.
	//
	// This used to compare the WHOLE cookie jar, on the assumption (see git history) that Google
	// rotates cookies "over hours" so identical scrapes would be the common case. That is false:
	// Firefox re-sets __Secure-1PSIDTS/SIDCC about every 10 minutes while a Google tab is open and
	// the scrape runs every 15, so the jar practically never matched and we tore down a healthy
	// long-poll ~96 times a day. With /conversations?count=100 taking 14-17s on a good day, roughly
	// 15/900 of those teardowns landed on an in-flight discovery — which matched the observed 4-7
	// `pass failed` per day almost exactly.
	//
	// A reconnect is only genuinely required when the long-poll is DOWN (an unchanged-cookie
	// scrape is exactly how a dead poll gets recovered) or when an identity cookie changed, which
	// means a different Google session. Bookkeeping rotations need nothing: libgm reads the jar
	// fresh under CookiesLock on every request and recomputes the SAPISIDHASH from it.
	b.mu.RLock()
	connectedNow := b.connectedLocked()
	b.mu.RUnlock()
	if connectedNow && materialCookiesEqual(b.lastCookies, cookies) {
		// Merge rather than replace: SetCookies overwrites the whole map, which would discard
		// anything libgm learned from Set-Cookie response headers (UpdateCookiesFromResponse).
		merged := mergeCookies(b.lastCookies, cookies)
		sess.SetCookies(merged)
		b.lastCookies = cloneCookies(merged)
		b.saveSession()
		b.log.Debug().Msg("Cookie reauth: applied rotated cookies in place — no reconnect needed")
		return true, nil
	}

	// Identity changed, or the poll is down: swap the cookies on the live AuthData (thread-safe
	// via CookiesLock), then reconnect so the fresh cookies are used for the token refresh +
	// long-poll.
	sess.SetCookies(mergeCookies(b.lastCookies, cookies))
	if err := cli.Reconnect(); err != nil {
		b.mu.Lock()
		b.lastError = "cookie reauth reconnect failed: " + err.Error()
		b.mu.Unlock()
		return false, fmt.Errorf("reconnect after cookie refresh failed: %w", err)
	}
	// Record the reconnect time so an on-demand reconnectForAuth within the debounce
	// window skips redundantly tearing this fresh long-poll back down, and remember the
	// applied cookies so the next identical scrape can skip the reconnect above.
	b.lastReauth = time.Now()
	b.lastCookies = cloneCookies(cookies)

	// Persist the updated AuthData (now carrying the fresh cookies) atomically.
	b.saveSession()

	// A prior GAIA_LOGGED_OUT / expired-cookie failure left state=StateFailed;
	// a successful reconnect recovers it to paired. Clear the stale error.
	b.mu.Lock()
	if b.state == StateFailed {
		b.state = StatePaired
	}
	b.lastError = ""
	b.mu.Unlock()

	connected := b.awaitConnected(reauthSettleTimeout)
	b.log.Info().Bool("connected", connected).Msg("Cookie reauth applied — reconnected without re-pairing")
	return connected, nil
}

// awaitConnected polls connectedLocked up to timeout, returning as soon as the
// fresh long-poll opens (or the deadline passes). Never logs cookie values.
func (b *Bridge) awaitConnected(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		b.mu.RLock()
		ok := b.connectedLocked()
		b.mu.RUnlock()
		if ok || !time.Now().Before(deadline) {
			return ok
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// ---- automatic re-auth + RPC timeout (send-path resilience) ----

// httpStatusError tags an otherwise-UNTYPED libgm failure with the HTTP status its
// message carried, so isAuthError can classify it via errors.As. libgm's media
// upload path (StartUploadMedia / FinalizeUploadMedia in media.go) returns bare
// `fmt.Errorf("unexpected status code %d")` strings — never an events.HTTPError —
// so an expired-token 401 DURING a media upload was invisible to the auth
// classifier: withReauthRetry never refreshed, the send-media surfaced a 502, and
// the picture died while a TEXT on the same expired token self-healed. Tagging the
// status restores media/text parity in the auto-reauth path.
type httpStatusError struct {
	status int
	err    error
}

func (e *httpStatusError) Error() string { return e.err.Error() }
func (e *httpStatusError) Unwrap() error { return e.err }

// Matches libgm's untyped non-2xx failures, e.g. "failed to start upload:
// unexpected status code 401" (media.go) — the only place the status survives.
var untypedStatusRe = regexp.MustCompile(`unexpected status code (\d{3})`)

// classifyUploadError tags libgm's opaque media-upload failures with the HTTP
// status their message carries (when one does) so the auth classifier can see a
// 401/403. Any other error is returned unchanged.
func classifyUploadError(err error) error {
	if err == nil {
		return nil
	}
	if m := untypedStatusRe.FindStringSubmatch(err.Error()); m != nil {
		if code, convErr := strconv.Atoi(m[1]); convErr == nil {
			return &httpStatusError{status: code, err: err}
		}
	}
	return err
}

// isAuthError reports whether err is a Google-side AUTHENTICATION failure — an
// expired tachyon auth token or expired/invalid cookies. libgm surfaces these as
// events.ErrInvalidCredentials / events.ErrCallerNoPermission (a RequestError) or
// a bare events.HTTPError carrying a 401/403 status (http.go typedHTTPResponse);
// the media-upload path only carries the status inside an untyped message, which
// classifyUploadError re-tags as httpStatusError so it is recognized here too.
// These are exactly the failures a token refresh (Reconnect, reusing the stored
// cookies) can recover from; a timeout / phone-offline / transient network error
// is deliberately NOT classified here, so it is never auto-retried.
func isAuthError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, events.ErrInvalidCredentials) || errors.Is(err, events.ErrCallerNoPermission) {
		return true
	}
	var httpErr events.HTTPError
	if errors.As(err, &httpErr) && httpErr.Resp != nil {
		switch httpErr.Resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return true
		}
	}
	var statusErr *httpStatusError
	if errors.As(err, &statusErr) {
		switch statusErr.status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return true
		}
	}
	return false
}

// callRPC runs one value-returning libgm call under a hard timeout. libgm's RPCs
// take no context and can block forever on their response channel (see rpcTimeout),
// so on timeout we abandon the still-running call in a leaked goroutine and return
// errRPCTimeout; the buffered result channel lets that goroutine finish and exit
// cleanly whenever libgm eventually returns, with nothing left waiting on it.
func callRPC[T any](timeout time.Duration, fn func() (T, error)) (T, error) {
	type result struct {
		val T
		err error
	}
	ch := make(chan result, 1)
	go func() {
		v, e := fn()
		ch <- result{v, e}
	}()
	select {
	case r := <-ch:
		return r.val, r.err
	case <-time.After(timeout):
		var zero T
		return zero, errRPCTimeout
	}
}

// callRPCVoid is callRPC for a libgm call that returns only an error (MarkRead).
func callRPCVoid(timeout time.Duration, fn func() error) error {
	_, err := callRPC(timeout, func() (struct{}, error) { return struct{}{}, fn() })
	return err
}

// withReauthRetry runs a libgm operation and, if it fails with an auth error
// (expired token/cookies — see isAuthError), refreshes the auth token by
// reconnecting with the STORED cookies (no re-pair, no human) and retries the
// operation ONCE. This transparently recovers the #1 operational failure: the
// short-lived tachyon token expiring mid-session while the cookies are still good.
//
// If the refresh itself is auth-rejected the cookies are truly dead (only a fresh
// browser capture can fix that) — reconnectForAuth has already marked the session
// logged-out and broadcast the dashboard-reauth alert, and we return a clear,
// actionable error instead of an opaque 500.
func (b *Bridge) withReauthRetry(op string, fn func() error) error {
	deadline := time.Now().Add(reauthLadderBudget)
	err := fn()
	if err == nil || !isAuthError(err) {
		return err
	}
	b.log.Warn().Err(err).Str("op", op).Msg("RCS operation hit an auth error — refreshing token and retrying once")
	reconnect := b.reconnectFn
	if reconnect == nil {
		reconnect = b.reconnectForAuth
	}
	connected, rerr := reconnect()
	if rerr != nil {
		return fmt.Errorf("%s failed: the RCS session's Google login expired and the automatic token refresh was rejected — refresh the Google Messages cookies on the server dashboard (underlying: %w)", op, rerr)
	}
	// The refreshed session's long-poll may still be re-establishing when reconnect() returns
	// (reconnectForAuth only waits reauthSettleTimeout). Retrying against a not-yet-connected
	// client fails and surfaces as a 500 that "works on the next send". So retry up to
	// maxPostRefreshAttempts times, re-awaiting the connection to settle before each attempt —
	// on a slow long-poll a single 8s wait isn't enough, but a few of them is. Stop early on
	// success, on a non-auth error (won't recover), or once we've retried against a LIVE session
	// and STILL hit an auth error (the token/cookies are genuinely dead — retrying can't help).
	settle := b.settleFn
	if settle == nil {
		settle = func() bool { return b.awaitConnected(retrySettleTimeout) }
	}
	var lastErr error
	for attempt := 1; attempt <= maxPostRefreshAttempts; attempt++ {
		// Stop once the caller's budget is spent. Continuing past this point produces an answer
		// nobody is waiting for while holding the operation open.
		if !time.Now().Before(deadline) {
			b.log.Warn().Str("op", op).Int("attempt", attempt).Dur("budget", reauthLadderBudget).
				Msg("RCS auth-retry ladder hit its overall budget — giving up rather than outliving the caller")
			if lastErr != nil {
				return lastErr
			}
			return fmt.Errorf("%s failed: the RCS session did not recover within %s", op, reauthLadderBudget)
		}
		if !connected {
			b.log.Info().Str("op", op).Int("attempt", attempt).Dur("maxWait", retrySettleTimeout).Msg("awaiting refreshed RCS session to settle before retry")
			connected = settle()
		}
		lastErr = fn()
		if lastErr == nil {
			b.log.Info().Str("op", op).Int("attempt", attempt).Msg("RCS operation succeeded after an automatic token refresh")
			return nil
		}
		if !isAuthError(lastErr) {
			return lastErr // phone offline / timeout / server error — a settle-and-retry can't fix it
		}
		if connected {
			break // retried against a live session and still auth-failing: cookies/token are dead
		}
		// still not connected — loop to await the long-poll again and retry
	}
	b.log.Warn().Err(lastErr).Str("op", op).Msg("RCS operation still failed after an automatic token refresh")
	return lastErr
}

// reconnectForAuth refreshes the Google auth token by reconnecting with the STORED
// cookies (libgm Reconnect -> Connect -> refreshAuthToken). The cookies are the
// long-lived credential and are reused untouched, so this is NEVER a re-pair — it
// is the same thing libgm itself does after pairing. Serialized + debounced via
// reauthMu so a burst of failing sends triggers at most one reconnect. When the
// reconnect's own refresh POST is auth-rejected, the cookies themselves have
// expired — markCookiesExpired surfaces the dashboard-reauth alert.
func (b *Bridge) reconnectForAuth() (bool, error) {
	b.reauthMu.Lock()
	defer b.reauthMu.Unlock()

	// Debounce: a concurrent send may have JUST refreshed the token — don't tear
	// the fresh long-poll down again; report the settled state so the caller
	// retries against it.
	if !b.lastReauth.IsZero() && time.Since(b.lastReauth) < reauthDebounce {
		b.log.Debug().Msg("Skipping token refresh — session was reconnected moments ago")
		return b.awaitConnected(reauthSettleTimeout), nil
	}

	// Force the token refresh that Reconnect would otherwise SKIP.
	//
	// libgm's refreshAuthToken early-returns unless the tachyon token is within
	// RefreshTachyonBuffer (1 hour) of expiry — and that token is valid for 24 hours. So for ~23
	// hours out of every 24 this function refreshed NOTHING: the ladder above simply replayed the
	// identical credentials three times over ~27s and failed identically. That is precisely the
	// 8.5-hour run of unrecoverable 401s observed on prod on 2026-07-28. Expiring our copy makes
	// the guard pass so a genuine refresh happens.
	//
	// Done BEFORE client(): the point is to mark the token due for renewal regardless of whether
	// this particular attempt gets that far. Safe, because TachyonExpiry is only ever read to
	// decide whether to refresh, and a successful refresh overwrites it with the server-provided
	// TTL (updateTachyonAuthToken). If the reconnect fails we have merely marked a token we
	// already could not use as due for renewal.
	if b.sess != nil {
		b.sess.TachyonExpiry = time.Now().UTC()
	}

	cli, err := b.client()
	if err != nil {
		return false, err
	}
	b.log.Warn().Msg("Refreshing RCS auth token (Reconnect, reusing stored cookies — no re-pair)")
	if err := cli.Reconnect(); err != nil {
		if isAuthError(err) {
			b.markCookiesExpired("automatic token refresh was rejected — the Google cookies have expired")
		} else {
			b.mu.Lock()
			b.lastError = "token refresh reconnect failed: " + err.Error()
			b.mu.Unlock()
		}
		return false, fmt.Errorf("reconnect for token refresh failed: %w", err)
	}
	b.lastReauth = time.Now()
	b.saveSession()

	// A prior expired-token/cookie failure may have left state=Failed; a successful
	// refresh recovers it. Clear the stale error.
	b.mu.Lock()
	if b.state == StateFailed {
		b.state = StatePaired
	}
	b.lastError = ""
	b.mu.Unlock()

	connected := b.awaitConnected(reauthSettleTimeout)
	b.log.Info().Bool("connected", connected).Msg("RCS auth token refreshed — reconnected without re-pairing")
	return connected, nil
}

// markCookiesExpired records that the Google cookies (not merely the token) are
// dead and broadcasts GAIA_LOGGED_OUT — the SAME alert libgm emits on a real
// logout — so the parent (RcsListener) fires the one-shot dashboard-reauth push
// and the app shows re-auth guidance. Only a fresh cookie capture in a browser can
// recover from here; the sidecar cannot fetch cookies itself.
func (b *Bridge) markCookiesExpired(reason string) {
	b.mu.Lock()
	b.state = StateFailed
	b.lastError = reason + " — re-authenticate on the server dashboard"
	b.mu.Unlock()
	b.log.Error().Str("reason", reason).Msg("RCS cookies expired — dashboard re-auth required")
	b.broadcast("alert", map[string]any{"alertType": "GAIA_LOGGED_OUT"})
}

// Shutdown disconnects and flushes the session; called on SIGINT/SIGTERM.
func (b *Bridge) Shutdown() {
	b.mu.RLock()
	cli := b.cli
	b.mu.RUnlock()
	if cli != nil {
		cli.Disconnect()
	}
	b.saveSession()
	b.closeAllSubscribers()
}

// ---- status ----

// StatusSnapshot is the JSON body of GET /status.
type StatusSnapshot struct {
	Paired            bool   `json:"paired"`
	Connected         bool   `json:"connected"`
	State             string `json:"state"`
	PhoneID           string `json:"phoneID"`
	LastPhoneResponse string `json:"lastPhoneResponse"`
	PhoneResponding   bool   `json:"phoneResponding"`
	BrowserActive     bool   `json:"browserActive"`
}

func (b *Bridge) Status() StatusSnapshot {
	b.mu.RLock()
	defer b.mu.RUnlock()
	var lastResp string
	if !b.lastPhoneResponse.IsZero() {
		lastResp = b.lastPhoneResponse.UTC().Format(time.RFC3339)
	}
	return StatusSnapshot{
		Paired:            b.isPairedLocked(),
		Connected:         b.connectedLocked(),
		State:             string(b.state),
		PhoneID:           b.phoneID,
		LastPhoneResponse: lastResp,
		PhoneResponding:   b.phoneResponding,
		BrowserActive:     b.browserActive,
	}
}

// PairStatus is the JSON body of GET /pair/status.
type PairStatus struct {
	State     string `json:"state"`
	Emoji     string `json:"emoji,omitempty"`
	LastError string `json:"lastError,omitempty"`
}

func (b *Bridge) PairStatus() PairStatus {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return PairStatus{
		State:     string(b.state),
		Emoji:     b.emoji,
		LastError: b.lastError,
	}
}

func (b *Bridge) isPairedLocked() bool {
	return b.cli != nil && b.sess != nil && b.sess.Browser != nil
}

// connectedLocked reports whether the session is fully settled AND has a live
// long-poll. Caller must hold at least b.mu.RLock.
//
// Root cause this guards: libgm opens the long-poll DURING the Gaia handshake
// (StartGaiaPairing spawns doLongPoll to receive the UKEY2/emoji events), so
// cli.IsConnected() (longPollingConn != nil) flips true SECONDS before pairing
// actually completes — while Browser is still nil and phoneID is still "". A
// bare `cli.IsConnected()` therefore reported connected:true with an empty
// phoneID during the emoji-tap window, before /pair/status flipped to paired.
// Gating on isPairedLocked() (Browser populated => handshake finished) AND a
// non-empty phoneID makes /status internally consistent: connected:true only
// once the session is genuinely usable. This does NOT change steady-state
// reporting for a resumed/paired session (both conditions already hold there),
// so the bbd health-poll and live tests are unaffected.
func (b *Bridge) connectedLocked() bool {
	return b.isPairedLocked() && b.phoneID != "" && b.cli.IsConnected()
}

func (b *Bridge) client() (*libgm.Client, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.cli == nil {
		return nil, errors.New("not paired")
	}
	return b.cli, nil
}

// SessionBytes returns the raw AuthData JSON so the parent (bbd) can vault it.
// Loopback + bearer only; the blob contains auth tokens and cookies.
func (b *Bridge) SessionBytes() ([]byte, error) {
	b.mu.RLock()
	sess := b.sess
	b.mu.RUnlock()
	if sess == nil {
		return nil, errors.New("no session")
	}
	return json.Marshal(sess)
}

// ---- libgm operations ----

// ListConversations returns the newest `count` conversations in `folder`.
//
// TIMEOUT + REAUTH — WHY THIS AND FetchMessages ARE WRAPPED (2026-07-27). These two were
// the ONLY libgm reads in this file wrapped in neither callRPC nor withReauthRetry, and
// libgm's response wait ends in a bare `return <-ch, nil` under a literal
// `// TODO hard timeout?` (session_handler.go). So a phone that never answered one page
// blocked the calling HTTP handler forever. On the bbd side that handler is awaited by
// #backfillOne inside a `#backfilling` boolean whose `finally` cannot run if the await
// never returns — so ONE unanswered page permanently disabled ALL history recovery for
// the life of the process, silently. Paging reads are idempotent (unlike a send, where a
// timeout may mean "delivered anyway"), so an auth retry here is free.
func (b *Bridge) ListConversations(count int, folder gmproto.ListConversationsRequest_Folder) ([]NormConversation, error) {
	var out []NormConversation
	err := b.withReauthRetry("list-conversations", func() error {
		call := b.listConvsFn
		if call == nil {
			cli, cerr := b.client()
			if cerr != nil {
				return cerr
			}
			call = cli.ListConversations
		}
		resp, rerr := callRPC(b.rpcDeadline(), func() (*gmproto.ListConversationsResponse, error) {
			return call(count, folder)
		})
		if rerr != nil {
			return rerr
		}
		convs := resp.GetConversations()
		out = make([]NormConversation, 0, len(convs))
		for _, c := range convs {
			out = append(out, normalizeConversation(c))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// FetchMessages returns messages OLDEST->NEWEST plus the next cursor (for
// paging further back in history). `cursorID`/`cursorTS` come from a prior page.
// Timeout-bounded and auth-retried for the reason documented on ListConversations.
// The int64 return is the phone's OWN count of messages in this conversation
// (ListMessagesResponse.totalMessages, previously discarded here). It is a DIAGNOSTIC ONLY and
// must never be used as a completeness test — the phone's total includes message types we
// deliberately drop, so `stored < total` is expected and healthy. It is, however, the only
// instrument that can ever answer "how much does the phone still hold?", which is the question
// nobody has been able to answer during this whole investigation.
func (b *Bridge) FetchMessages(convID string, count int64, cursorID string, cursorTS int64) ([]NormMessage, *gmproto.Cursor, int64, error) {
	var cursor *gmproto.Cursor
	if cursorID != "" || cursorTS != 0 {
		cursor = &gmproto.Cursor{LastItemID: cursorID, LastItemTimestamp: cursorTS}
	}
	var out []NormMessage
	var next *gmproto.Cursor
	var total int64
	err := b.withReauthRetry("fetch-messages", func() error {
		call := b.fetchMsgsFn
		if call == nil {
			cli, cerr := b.client()
			if cerr != nil {
				return cerr
			}
			call = cli.FetchMessages
		}
		resp, rerr := callRPC(b.rpcDeadline(), func() (*gmproto.ListMessagesResponse, error) {
			return call(convID, count, cursor)
		})
		if rerr != nil {
			return rerr
		}
		msgs := resp.GetMessages()
		out = make([]NormMessage, 0, len(msgs))
		// libgm returns newest-first; reverse to oldest->newest.
		for i := len(msgs) - 1; i >= 0; i-- {
			out = append(out, normalizeMessage(msgs[i]))
		}
		next = resp.GetCursor()
		total = resp.GetTotalMessages()
		return nil
	})
	if err != nil {
		return nil, nil, 0, err
	}
	return out, next, total, nil
}

// SendResult is the JSON body of POST /send and POST /send-media.
//
// NOTE: libgm's SendMessageResponse carries ONLY a status enum — it does NOT
// return the server-assigned messageID synchronously. The real messageID lands
// asynchronously on GET /events as a "message" line whose tmpID (mirrored back
// via the message event) matches TmpID below. Parents should correlate by tmpID.
type SendResult struct {
	Status    string `json:"status"`
	TmpID     string `json:"tmpID"`
	MessageID string `json:"messageID"` // always "" — see note; kept for API stability
	Type      string `json:"type"`
}

// ensureConnectedForSend gives a send-class operation a live long-poll BEFORE its
// first attempt. Root cause: a send issued while the long-poll is down but the
// token is still VALID posts fine, but its response is delivered over the (dead)
// long-poll — the RPC blocks to the 30s rpcTimeout and fails WITHOUT entering the
// auth-refresh path (a timeout is deliberately not an auth error), surfacing as a
// 502 the user must retry by hand. When the disconnect has already been observed
// (connectedLocked false on a paired session), kick the SAME debounced reconnect
// the auth path uses and give the long-poll a bounded settle window — then proceed
// regardless: an unpaired/failed session falls through to the operation's own
// error, and the reauthDebounce makes a burst of sends trigger at most one
// reconnect. An UNOBSERVED dead long-poll still hits rpcTimeout (nothing to see
// pre-flight); this converts only the known-disconnected case into a self-heal.
func (b *Bridge) ensureConnectedForSend(op string) {
	b.mu.RLock()
	paired := b.isPairedLocked()
	connected := paired && b.connectedLocked()
	b.mu.RUnlock()
	if !paired || connected {
		return
	}
	b.log.Warn().Str("op", op).Msg("RCS bridge is disconnected before a send — reconnecting first")
	reconnect := b.reconnectFn
	if reconnect == nil {
		reconnect = b.reconnectForAuth
	}
	connected, err := reconnect()
	if err != nil {
		b.log.Warn().Err(err).Str("op", op).Msg("pre-send reconnect failed — the send will surface its own error")
		return
	}
	if connected {
		return
	}
	settle := b.settleFn
	if settle == nil {
		settle = func() bool { return b.awaitConnected(retrySettleTimeout) }
	}
	settle()
}

// Send sends a plain text to an existing conversation. Wrapped in withReauthRetry
// so an expired-token auth failure triggers an automatic token refresh + one retry.
// tmpID is minted up-front so it stays STABLE across the retry (the correlation key).
func (b *Bridge) Send(convID, text, tmpID string) (*SendResult, error) {
	b.ensureConnectedForSend("send")
	if tmpID == "" {
		tmpID = uuid.NewString()
	}
	var res *SendResult
	err := b.withReauthRetry("send", func() error {
		var e error
		res, e = b.sendWithInfo(convID, tmpID, func() []*gmproto.MessageInfo {
			return []*gmproto.MessageInfo{{
				Data: &gmproto.MessageInfo_MessageContent{
					MessageContent: &gmproto.MessageContent{Content: text},
				},
			}}
		})
		return e
	})
	return res, err
}

// SendMedia uploads bytes then sends them (optionally with a caption) to a
// conversation. Mirrors the mautrix connector's media path
// (connector/handlematrix.go: UploadMedia -> MessageInfo_MediaContent, caption
// appended as a second MessageInfo_MessageContent).
func (b *Bridge) SendMedia(convID, text, fileName, mime string, data []byte, tmpID string) (*SendResult, error) {
	b.ensureConnectedForSend("send-media")
	if tmpID == "" {
		tmpID = uuid.NewString()
	}
	var res *SendResult
	err := b.withReauthRetry("send-media", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		// UploadMedia uses the plain HTTP client (not the hang-prone RPC response
		// channel), so it is not callRPC-wrapped — but it CAN auth-fail, which
		// withReauthRetry recovers. A big upload must not be cut off by rpcTimeout.
		// Its errors are UNTYPED strings (media.go: "unexpected status code %d"), so
		// classifyUploadError re-tags a 401/403 as an auth error — without this the
		// refresh-and-retry never fired for media and an expired-token picture send
		// died with a 502 while a text on the same token self-healed.
		media, e := cli.UploadMedia(data, fileName, mime)
		if e != nil {
			return fmt.Errorf("failed to upload media: %w", classifyUploadError(e))
		}
		res, e = b.sendWithInfo(convID, tmpID, func() []*gmproto.MessageInfo {
			info := []*gmproto.MessageInfo{{
				Data: &gmproto.MessageInfo_MediaContent{MediaContent: media},
			}}
			if text != "" {
				info = append(info, &gmproto.MessageInfo{
					Data: &gmproto.MessageInfo_MessageContent{
						MessageContent: &gmproto.MessageContent{Content: text},
					},
				})
			}
			return info
		})
		return e
	})
	return res, err
}

// sendWithInfo is ONE send attempt (no retry of its own — Send/SendMedia wrap it
// in withReauthRetry). The two blocking libgm RPCs are callRPC-wrapped so a dead
// long-poll can't hang the request forever. tmpID is expected non-empty (minted by
// the caller) so it stays stable across a retry; the guard is defensive.
func (b *Bridge) sendWithInfo(convID, tmpID string, buildInfo func() []*gmproto.MessageInfo) (*SendResult, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	conv, err := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
		return cli.GetConversation(convID)
	})
	if err != nil {
		return nil, fmt.Errorf("failed to look up conversation: %w", err)
	}
	if tmpID == "" {
		tmpID = uuid.NewString()
	}
	req := &gmproto.SendMessageRequest{
		ConversationID: convID,
		MessagePayload: &gmproto.MessagePayload{
			TmpID:          tmpID,
			TmpID2:         tmpID,
			ConversationID: convID,
			ParticipantID:  conv.GetDefaultOutgoingID(),
			MessageInfo:    buildInfo(),
		},
		SIMPayload: conv.GetSimCard().GetSIMData().GetSIMPayload(),
		TmpID:      tmpID,
	}
	resp, err := callRPC(rpcTimeout, func() (*gmproto.SendMessageResponse, error) {
		return cli.SendMessage(req)
	})
	if err != nil {
		return nil, err
	}
	return &SendResult{
		Status: resp.GetStatus().String(),
		TmpID:  tmpID,
		Type:   convTypeLabel(conv.GetType()),
	}, nil
}

// GetOrCreateConversation finds (or creates) the 1:1 conversation for a phone
// number and returns it normalized. Mirrors the connector's ResolveIdentifier
// (connector/startchat.go): ContactNumber{MysteriousInt:2, Number, Number2}.
func (b *Bridge) GetOrCreateConversation(address string) (*NormConversation, error) {
	b.ensureConnectedForSend("create-conversation")
	var out *NormConversation
	err := b.withReauthRetry("create-conversation", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		resp, e := callRPC(rpcTimeout, func() (*gmproto.GetOrCreateConversationResponse, error) {
			return cli.GetOrCreateConversation(&gmproto.GetOrCreateConversationRequest{
				Numbers: []*gmproto.ContactNumber{{
					MysteriousInt: 2,
					Number:        address,
					Number2:       address,
				}},
			})
		})
		if e != nil {
			return e
		}
		conv := resp.GetConversation()
		if conv == nil || conv.GetConversationID() == "" {
			return fmt.Errorf("no conversation returned (status: %s)", resp.GetStatus())
		}
		nc := normalizeConversation(conv)
		out = &nc
		return nil
	})
	return out, err
}

// DownloadMedia fetches and decrypts one attachment's bytes. `key` is the
// std-base64 DecryptionKey exposed in the attachment JSON. Wrapped in
// withReauthRetry (like Send/SendMedia) so a media fetch during a token-expiry
// window recovers via an automatic token refresh + one retry instead of failing —
// otherwise a picture download in that window 400s and the client shows a stuck
// "reload" button. b.client() is re-fetched inside the closure so the retry uses
// the post-refresh client.
func (b *Bridge) DownloadMedia(mediaID string, key []byte) ([]byte, error) {
	var out []byte
	err := b.withReauthRetry("download-media", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		data, e := cli.DownloadMedia(mediaID, key)
		if e != nil {
			return e
		}
		out = data
		return nil
	})
	return out, err
}

// MarkRead marks a conversation read up to messageID (libgm
// Client.MarkRead(conversationID, messageID) — verified methods.go). libgm
// requires a concrete messageID; when the caller omits it we look up the
// conversation's latest message ID (mirrors the connector's read-receipt path,
// which resolves the last message before marking read).
func (b *Bridge) MarkRead(convID, messageID string) error {
	return b.withReauthRetry("mark-read", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		mID := messageID
		if mID == "" {
			conv, e := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
				return cli.GetConversation(convID)
			})
			if e != nil {
				return fmt.Errorf("failed to look up conversation for mark-read: %w", e)
			}
			mID = conv.GetLatestMessageID()
			if mID == "" {
				return errors.New("conversation has no latest message to mark read")
			}
		}
		return callRPCVoid(rpcTimeout, func() error { return cli.MarkRead(convID, mID) })
	})
}

// SetTyping sends a typing indicator to a conversation.
//
// CAPABILITY GAP: libgm's Client.SetTyping(convID, simPayload) HARD-CODES
// Typing:true (TypingUpdateRequest_Data{Typing: true} — verified methods.go) —
// there is NO "stopped typing" wire message, and the mautrix connector likewise
// no-ops on typing-stop (HandleMatrixTyping returns early when !IsTyping). So a
// `typing:false` call here is intentionally a no-op that returns ok — Google
// Messages auto-expires the indicator on the recipient side.
func (b *Bridge) SetTyping(convID string, typing bool) error {
	if !typing {
		// No stop-typing capability in libgm; treat as a successful no-op.
		return nil
	}
	return b.withReauthRetry("typing", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		conv, e := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
			return cli.GetConversation(convID)
		})
		if e != nil {
			return fmt.Errorf("failed to look up conversation for typing: %w", e)
		}
		// cli.SetTyping is a fire-and-forget POST (sendMessageNoResponse), so it
		// cannot hang on the RPC response channel — no callRPC wrapper needed.
		return cli.SetTyping(convID, conv.GetSimCard().GetSIMData().GetSIMPayload())
	})
}

// ReactionResult is the JSON body of POST /send-reaction.
type ReactionResult struct {
	Ok      bool `json:"ok"`
	Success bool `json:"success"`
}

// SendReaction adds or removes an emoji reaction on a message. Mirrors the
// mautrix connector's reaction path (handlematrix.go): the emoji is wrapped via
// gmproto.MakeReactionData (which maps a unicode emoji to the GM EmojiType enum,
// falling back to EmojiType_CUSTOM), Action is ADD/REMOVE/SWITCH, and — matching
// the connector — the SIMPayload is attached for add/switch but omitted for
// remove. `action` accepts "add" (default), "remove", or "switch".
func (b *Bridge) SendReaction(convID, messageID, emoji, action string) (*ReactionResult, error) {
	b.ensureConnectedForSend("send-reaction")
	if messageID == "" {
		return nil, errors.New("messageID is required")
	}
	if emoji == "" {
		return nil, errors.New("emoji is required")
	}
	var act gmproto.SendReactionRequest_Action
	switch action {
	case "", "add":
		act = gmproto.SendReactionRequest_ADD
	case "remove":
		act = gmproto.SendReactionRequest_REMOVE
	case "switch":
		act = gmproto.SendReactionRequest_SWITCH
	default:
		return nil, fmt.Errorf("unknown reaction action %q (want add|remove|switch)", action)
	}

	var result *ReactionResult
	err := b.withReauthRetry("send-reaction", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		req := &gmproto.SendReactionRequest{
			MessageID:    messageID,
			ReactionData: gmproto.MakeReactionData(emoji),
			Action:       act,
		}
		// The connector attaches the SIM for add/switch but not for remove.
		if act != gmproto.SendReactionRequest_REMOVE {
			conv, ce := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
				return cli.GetConversation(convID)
			})
			if ce != nil {
				return fmt.Errorf("failed to look up conversation for reaction: %w", ce)
			}
			req.SIMPayload = conv.GetSimCard().GetSIMData().GetSIMPayload()
		}
		resp, e := callRPC(rpcTimeout, func() (*gmproto.SendReactionResponse, error) {
			return cli.SendReaction(req)
		})
		if e != nil {
			return e
		}
		result = &ReactionResult{Ok: resp.GetSuccess(), Success: resp.GetSuccess()}
		return nil
	})
	return result, err
}

// ---- event handling ----

// handleEvent is the single libgm callback. It updates liveness/pair state and
// broadcasts a normalized NDJSON line to /events subscribers. It must stay fast
// and non-blocking (broadcast uses buffered per-subscriber channels).
func (b *Bridge) handleEvent(rawEvt any) {
	switch evt := rawEvt.(type) {
	case *libgm.WrappedMessage:
		b.touchPhone()
		b.broadcast("message", normalizeWrapped(evt))
	case *gmproto.Conversation:
		b.touchPhone()
		b.broadcast("conversation", normalizeConversation(evt))
	case *gmproto.TypingData:
		b.touchPhone()
		b.broadcast("typing", map[string]any{
			"conversationID": evt.GetConversationID(),
			"typingType":     evt.GetType().String(),
			"isTyping":       evt.GetType() == gmproto.TypingTypes_STARTED_TYPING,
			"sender":         evt.GetUser().GetNumber(),
		})
	case *gmproto.UserAlertEvent:
		b.touchPhone()
		b.applyAlert(evt.GetAlertType())
		b.broadcast("alert", map[string]any{
			"alertType": evt.GetAlertType().String(),
		})
	case *events.PairSuccessful:
		b.mu.Lock()
		b.phoneID = evt.PhoneID
		b.state = StatePaired
		b.mu.Unlock()
		b.saveSession()
		b.log.Info().Msg("Pair successful")
	case *events.ClientReady:
		out := make([]NormConversation, 0, len(evt.Conversations))
		for _, c := range evt.Conversations {
			out = append(out, normalizeConversation(c))
		}
		b.broadcast("ready", map[string]any{
			"sessionID":     evt.SessionID,
			"conversations": out,
		})
	case *events.PhoneNotResponding:
		b.mu.Lock()
		b.phoneResponding = false
		b.mu.Unlock()
		b.broadcast("alert", map[string]any{"alertType": "PHONE_NOT_RESPONDING"})
		b.log.Warn().Msg("Phone not responding")
	case *events.PhoneRespondingAgain:
		b.touchPhone()
		b.mu.Lock()
		b.phoneResponding = true
		b.mu.Unlock()
		b.broadcast("alert", map[string]any{"alertType": "PHONE_RESPONDING_AGAIN"})
		b.log.Info().Msg("Phone responding again")
	case *events.AuthTokenRefreshed:
		b.saveSession()
		b.log.Debug().Msg("Auth token refreshed — session saved")
	case *events.GaiaLoggedOut:
		b.mu.Lock()
		b.state = StateFailed
		b.lastError = "gaia logged out — cookies/session expired, re-pair or refresh cookies"
		b.mu.Unlock()
		b.broadcast("alert", map[string]any{"alertType": "GAIA_LOGGED_OUT"})
		b.log.Error().Msg("Gaia logged out")
	case *events.ListenFatalError:
		b.broadcast("alert", map[string]any{"alertType": "LISTEN_FATAL_ERROR"})
		b.log.Error().Err(evt.Error).Msg("Fatal listen error")
	case *events.ListenTemporaryError:
		b.log.Warn().Err(evt.Error).Msg("Temporary listen error")
	default:
		b.log.Debug().Str("type", fmt.Sprintf("%T", rawEvt)).Msg("Unhandled event")
	}
}

func (b *Bridge) applyAlert(alert gmproto.AlertType) {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch alert {
	case gmproto.AlertType_BROWSER_ACTIVE:
		b.browserActive = true
	case gmproto.AlertType_BROWSER_INACTIVE,
		gmproto.AlertType_BROWSER_INACTIVE_FROM_TIMEOUT,
		gmproto.AlertType_BROWSER_INACTIVE_FROM_INACTIVITY:
		b.browserActive = false
	}
}

// touchPhone records that the phone is alive right now.
func (b *Bridge) touchPhone() {
	b.mu.Lock()
	b.lastPhoneResponse = time.Now()
	b.phoneResponding = true
	b.mu.Unlock()
}

func (b *Bridge) snapshotConversationsAfter(d time.Duration) {
	time.Sleep(d)
	convs, err := b.ListConversations(25, gmproto.ListConversationsRequest_INBOX)
	if err != nil {
		b.log.Warn().Err(err).Msg("Initial conversation snapshot failed")
		return
	}
	b.broadcast("ready", map[string]any{
		"sessionID":     "",
		"conversations": convs,
		"synthetic":     true,
	})
	b.log.Info().Int("count", len(convs)).Msg("Initial conversation snapshot fanned out")
}

// ---- event hub ----

// Subscribe registers a new /events consumer. Callers must Unsubscribe.
func (b *Bridge) Subscribe() (int, <-chan []byte) {
	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	id := b.nextSubID
	b.nextSubID++
	ch := make(chan []byte, eventBufferPerSub)
	b.subscribers[id] = ch
	return id, ch
}

func (b *Bridge) Unsubscribe(id int) {
	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	if ch, ok := b.subscribers[id]; ok {
		delete(b.subscribers, id)
		close(ch)
	}
}

func (b *Bridge) closeAllSubscribers() {
	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	for id, ch := range b.subscribers {
		delete(b.subscribers, id)
		close(ch)
	}
}

// broadcast marshals one NDJSON line ({"kind":..., ...payload}) and pushes it to
// every subscriber non-blockingly. A backed-up consumer is dropped-and-logged so
// the libgm callback never stalls.
func (b *Bridge) broadcast(kind string, payload any) {
	env := map[string]any{"kind": kind}
	if payload != nil {
		pb, err := json.Marshal(payload)
		if err != nil {
			b.log.Err(err).Str("kind", kind).Msg("Failed to marshal event payload")
			return
		}
		var pm map[string]any
		if err := json.Unmarshal(pb, &pm); err == nil {
			for k, v := range pm {
				env[k] = v
			}
		}
	}
	line, err := json.Marshal(env)
	if err != nil {
		b.log.Err(err).Str("kind", kind).Msg("Failed to marshal event line")
		return
	}
	line = append(line, '\n')

	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	for id, ch := range b.subscribers {
		select {
		case ch <- line:
		default:
			b.log.Warn().Int("subscriber", id).Str("kind", kind).Msg("Dropping event for slow /events consumer")
		}
	}
}

// heartbeat pushes a heartbeat line so consumers can detect a dead stream.
func (b *Bridge) heartbeat() {
	b.broadcast("heartbeat", map[string]any{"timestampMs": time.Now().UnixMilli()})
}

// ---- small helpers ----

func stdB64(b []byte) string {
	return base64.StdEncoding.EncodeToString(b)
}

// explainPairErr maps libgm's pairing sentinels to human-readable messages
// (ported from the spike so the admin UI can surface them).
func explainPairErr(err error) error {
	switch {
	case errors.Is(err, libgm.ErrNoCookies):
		return fmt.Errorf("no cookies were supplied — re-capture the Google Messages web cookies")
	case errors.Is(err, libgm.ErrNoDevicesFound):
		return fmt.Errorf("no paired-able device found: put the phone in Settings -> Device pairing -> Google Account pairing mode and confirm the same Google account is signed in on both")
	case errors.Is(err, libgm.ErrIncorrectEmoji):
		return fmt.Errorf("wrong emoji tapped on the phone")
	case errors.Is(err, libgm.ErrPairingCancelled):
		return fmt.Errorf("pairing was cancelled on the phone")
	case errors.Is(err, libgm.ErrPairingTimeout), errors.Is(err, libgm.ErrPairingInitTimeout):
		return fmt.Errorf("pairing timed out — tap the emoji promptly after it appears")
	case errors.Is(err, libgm.ErrHadMultipleDevices):
		return fmt.Errorf("this Google account has multiple phones; make the target phone the most-recently-active Messages device or unpair the others (underlying: %w)", err)
	default:
		return fmt.Errorf("pairing failed: %w", err)
	}
}

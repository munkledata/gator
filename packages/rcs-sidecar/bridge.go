// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/util/exhttp"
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
// before lines are dropped (protecting the libgm callback goroutine). It is large
// enough for a reconnect burst, and lines are usually small, so it costs only a
// few MB for bbd's single subscriber.
const eventBufferPerSub = 4096

const authTokenPersistenceError = "auth token refreshed, but the session could not be saved securely"

// maxLastErrorBytes caps lastError. bbd refuses a /pair/status answer whose lastError is longer than
// 1,024 characters and then shows the bridge as unreachable, and some lastError values carry a
// Google error whole, so every value is cut to this many bytes (never more characters than bytes).
const maxLastErrorBytes = 1024

// truncateLastError cuts message to at most maxLastErrorBytes without splitting a UTF-8 character.
func truncateLastError(message string) string {
	if len(message) <= maxLastErrorBytes {
		return message
	}
	cut := maxLastErrorBytes
	for cut > 0 && !utf8.RuneStart(message[cut]) {
		cut--
	}
	return message[:cut]
}

// errLibgmEventPanicked stands in for a recovered panic value that is not an error.
var errLibgmEventPanicked = errors.New("libgm event handler panicked")

// reviewedOperation and reviewedEventKind are allowlists for values written to
// the log sink. The original strings still drive behavior and API errors; only
// their observability representation is reduced to a closed label.
func reviewedOperation(operation string) string {
	switch operation {
	case "list-conversations":
		return "list_conversations"
	case "fetch-messages":
		return "fetch_messages"
	case "send":
		return "send"
	case "send-media":
		return "send_media"
	case "create-conversation":
		return "create_conversation"
	case "download-media":
		return "download_media"
	case "mark-read":
		return "mark_read"
	case "typing":
		return "typing"
	case "send-reaction":
		return "send_reaction"
	default:
		return "unsupported"
	}
}

func reviewedEventKind(kind string) string {
	switch kind {
	case "message":
		return "message"
	case "conversation":
		return "conversation"
	case "typing":
		return "typing"
	case "alert":
		return "alert"
	case "ready":
		return "ready"
	case "heartbeat":
		return "heartbeat"
	default:
		return "unsupported"
	}
}

// reauthSettleTimeout bounds how long POST /reauth-cookies waits for the fresh
// long-poll to open before reporting the connected state. The reconnect's
// long-poll is spawned async by libgm (Connect -> go doLongPoll), so we give it
// a short window to settle so the common (cookies-now-valid) case reports
// connected:true immediately; GET /status reflects the fully settled value.
const reauthSettleTimeout = 2500 * time.Millisecond

// errNotPaired is returned by cookie reauth when there is no paired session to
// refresh — pairing (emoji tap) is /pair/start's job, not this route's.
var errNotPaired = errors.New("not paired — pair first via /pair/start before refreshing cookies")

// errMutationAdmissionClosed is returned while Unpair owns the destructive
// session boundary. Callers must retry after that control operation finishes.
var errMutationAdmissionClosed = errors.New("RCS session mutations are temporarily paused")

// errPairingSessionUncommitted prevents a replacement AuthData from escaping or overwriting the
// prior durable session before the exact pairing generation has completed and been verified.
var errPairingSessionUncommitted = errors.New("RCS pairing session is not yet committed")

// errSessionIdentityChanged rejects a result whose exact pairing stopped being current while the
// sidecar was awaiting libgm. The caller may retry against the replacement pairing.
var errSessionIdentityChanged = errors.New("RCS pairing identity changed during the operation")

const providerEpochPrefix = "gpe1_"

type mutationGatePhase uint8

const (
	mutationGateOpen mutationGatePhase = iota
	mutationGateClosing
	mutationGateCommitted
	mutationGateStopped
)

// mutationGate closes admission before destructive unpair and keeps one active
// count per admitted mutation, from admission until its handler returns. A libgm call
// that callRPC runs in the background ends at its own context deadline (libgm v0.2609
// and later), so a finished handler leaves nothing running that the count must wait for.
type mutationGate struct {
	mu      sync.Mutex
	phase   mutationGatePhase
	epoch   uint64
	active  int
	drained chan struct{}
}

// mutationLease is one admitted mutation. release ends it; calling it again does nothing.
type mutationLease struct {
	gate *mutationGate
	once sync.Once
}

func newMutationGate() *mutationGate {
	return &mutationGate{phase: mutationGateOpen}
}

func (g *mutationGate) acquire() (*mutationLease, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase != mutationGateOpen {
		return nil, errMutationAdmissionClosed
	}
	g.active++
	return &mutationLease{gate: g}, nil
}

func (g *mutationGate) finish() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active <= 0 {
		panic("RCS mutation gate active count underflow")
	}
	g.active--
	if g.active == 0 &&
		(g.phase == mutationGateClosing || g.phase == mutationGateStopped) &&
		g.drained != nil {
		close(g.drained)
	}
}

// closeAndCommit atomically closes admission, waits for every admitted mutation to
// finish, and establishes the point after which session deletion may proceed. A caller
// cancellation before that commit reopens admission and leaves the session intact,
// and so does a drain still unfinished after drainTimeout (a stalled media transfer).
// It returns the commit epoch and, when it gave up waiting, how many mutations were still running.
func (g *mutationGate) closeAndCommit(ctx context.Context, drainTimeout time.Duration) (uint64, int, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, drainTimeout)
	defer cancel()
	g.mu.Lock()
	if g.phase != mutationGateOpen {
		g.mu.Unlock()
		return 0, 0, errMutationAdmissionClosed
	}
	g.phase = mutationGateClosing
	g.epoch++
	epoch := g.epoch
	drained := make(chan struct{})
	g.drained = drained
	if g.active == 0 {
		close(drained)
	}
	g.mu.Unlock()

	select {
	case <-drained:
	case <-ctx.Done():
		g.mu.Lock()
		stillRunning := g.active
		if g.phase == mutationGateClosing && g.epoch == epoch {
			g.phase = mutationGateOpen
			g.drained = nil
		}
		g.mu.Unlock()
		return 0, stillRunning, fmt.Errorf("%w: unpair canceled or timed out before active mutations drained", errMutationAdmissionClosed)
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase != mutationGateClosing || g.epoch != epoch {
		return 0, 0, errMutationAdmissionClosed
	}
	if ctx.Err() != nil {
		g.phase = mutationGateOpen
		g.drained = nil
		return 0, 0, fmt.Errorf("%w: unpair canceled before the destructive boundary", errMutationAdmissionClosed)
	}
	g.phase = mutationGateCommitted
	g.drained = nil
	return epoch, 0, nil
}

func (g *mutationGate) reopen(epoch uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase == mutationGateCommitted && g.epoch == epoch {
		g.phase = mutationGateOpen
	}
}

// closeForShutdown closes admission for good, then waits at most drainTimeout for the mutations
// already admitted to finish. An Unpair or re-pair still draining at that moment shares the same
// wait and then gives up; a committed one has already drained and stays serialized by sessionMu.
// It returns how many mutations were still running when it stopped waiting, so shutdown goes on
// instead of hanging behind a stuck request.
func (g *mutationGate) closeForShutdown(drainTimeout time.Duration) int {
	g.mu.Lock()
	switch g.phase {
	case mutationGateOpen:
		g.drained = nil
		if g.active > 0 {
			g.drained = make(chan struct{})
		}
	case mutationGateCommitted:
		g.drained = nil
	}
	// A closing Unpair or re-pair keeps its drain channel, which shutdown now shares.
	g.phase = mutationGateStopped
	drained := g.drained
	g.mu.Unlock()

	if drained != nil {
		timer := time.NewTimer(drainTimeout)
		select {
		case <-drained:
		case <-timer.C:
		}
		timer.Stop()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.drained == drained {
		g.drained = nil
	}
	return g.active
}

func (l *mutationLease) release() {
	l.once.Do(l.gate.finish)
}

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

// rpcTimeout bounds one blocking libgm RPC (GetConversation/SendMessage/…). Each call gets a
// context with this deadline (rpcContext), and libgm abandons the call when it expires; older
// libgm releases waited on the phone's reply with no limit at all, which is what callRPC's own
// timer was for. A send timeout is intentionally NOT automatically retried because the request
// may have reached Google.
const rpcTimeout = 30 * time.Second

// errRPCTimeout is returned when a libgm RPC does not complete within rpcTimeout.
// It is NOT an auth error, so it is surfaced to the caller (the app shows a failed
// bubble the user can retry) rather than triggering a token refresh — a send that
// timed out MAY have reached Google, so auto-retrying it risks a double-send.
var errRPCTimeout = errors.New("timed out waiting for Google Messages — the phone or bridge connection may be down")

// mutationDrainTimeout bounds how long Unpair and re-pairing wait for already-admitted mutations to
// finish, and how long shutdown waits for them. libgm's phone requests end at their own deadline,
// but some of its calls have no overall timeout (the media upload and download take no context at
// all), so a stalled one can keep a mutation running with nothing able to interrupt it. Without
// this limit one such request kept the mutation gate closed (every send, reaction, read receipt and
// media download answered 503) until the sidecar restarted. Giving up reopens the gate, leaves the
// session untouched, and answers 503; bbd then restarts the sidecar (which ends the stuck request)
// and tries once more. 30s keeps the answer well inside bbd's 60s control-request timeout.
const mutationDrainTimeout = 30 * time.Second

// Bridge wraps a single libgm.Client, owns the AuthData session file, tracks the
// pairing/connection state, and fans out normalized events to /events consumers.
// All mutable state is guarded: `mu` for client+pair state, `hubMu` for the
// subscriber set. The libgm event callback never blocks on a subscriber.
type Bridge struct {
	log         zerolog.Logger
	sessionFile string

	// lifecycleMu is the permanent Bridge admission boundary. Session-control entrypoints take a
	// read lease; Shutdown briefly takes the write lease to reject every later entry. shutdownMu
	// makes repeated or concurrent teardown calls join one exact owner.
	lifecycleMu       sync.RWMutex
	shutdownMu        sync.Mutex
	shutdownRequested bool
	shutdownComplete  bool

	mu        sync.RWMutex
	cli       *libgm.Client
	sess      *libgm.AuthData
	state     PairState
	emoji     string
	lastError string // what GET /pair/status reports; set it only through setLastErrorLocked

	phoneID           string
	providerEpoch     string
	browserActive     bool
	phoneResponding   bool
	lastPhoneResponse time.Time

	// sessionMu serializes every operation that can replace, persist, or remove the
	// libgm session. The lock ordering is always sessionMu -> mu. In particular,
	// Unpair holds it until the on-disk session has been removed, so an older pair or
	// reauth completion can only save before that removal or be rejected afterwards.
	sessionMu  sync.Mutex
	lastReauth time.Time
	pairCancel context.CancelFunc
	pairDone   chan struct{}
	// A fresh pairing replaces b.sess before it is durable. While this is true, token callbacks and
	// shutdown must preserve the prior on-disk session instead of saving the incomplete replacement.
	sessionSaveBlockedByPairing bool

	// sessionGeneration changes whenever a client/session lifecycle is replaced or
	// invalidated. It is guarded by mu and captured by every libgm callback. This
	// prevents a late callback from a canceled pairing/client from repopulating state
	// after Unpair has cleared it.
	sessionGeneration uint64

	// mutations is the sidecar-owned destructive-unpair boundary. It is separate
	// from sessionMu because admitted mutations may need sessionMu for token refresh;
	// Unpair must drain them before acquiring sessionMu to avoid lock inversion.
	mutations *mutationGate

	// Narrow test seams for deterministic lifecycle-race tests. Production leaves
	// these nil and uses libgm directly.
	loadSessionFn     func() (*libgm.AuthData, error)
	pairFn            func(context.Context, *libgm.Client, func(string)) error
	pairingFinishedFn func()
	reauthCookiesFn   func(*libgm.Client, *libgm.AuthData, map[string]string) (bool, error)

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

	// The libgm full-size picture request, as an injectable seam like the two above.
	fullSizeFn func(messageID, actionMessageID string) (*gmproto.GetFullSizeImageResponse, error)
	// Overrides the full-size request's own deadline when > 0. Only fullSizeDeadline reads it, so a
	// test that sets it proves the request uses that deadline and not the shared RPC one.
	fullSizeTimeoutOverride time.Duration

	// Asks Google for the full picture of each preview-only part a frame or a fetched page shows.
	fullSize *fullSizeRequester

	// Our own participant ids, so reactions of ours reach bbd as "me" (see selfids.go).
	self selfParticipants

	// Overrides rpcTimeout when > 0. Tests set a few milliseconds so the timeout
	// assertions run instantly instead of waiting out the real 30s cap.
	rpcTimeoutOverride time.Duration

	// Overrides mutationDrainTimeout when > 0, for the same reason.
	mutationDrainTimeoutOverride time.Duration

	// libgm liveness-ping cadence, applied to every client this bridge creates. Zero
	// leaves libgm's own default (see SetPingInterval).
	pingInterval time.Duration

	// The last cookie set applied via ReauthCookies, guarded by sessionMu (its only
	// reader/writer). Lets a scheduled cookie scrape skip a redundant long-poll reconnect
	// when it re-POSTs UNCHANGED cookies — the common case, since Google's cookies rotate
	// over hours, not the scrape interval.
	lastCookies map[string]string

	hubMu         sync.Mutex
	subscribers   map[int]chan []byte
	droppedEvents map[int]int // lines dropped per /events subscriber in its current drop episode; guarded by hubMu
	nextSubID     int
}

// phoneIDFromSession returns the physical-phone namespace that survives session persistence.
// Gaia's DestRegID selects the paired target even when several phones share one account SourceID.
// Older/QR sessions without that UUID retain their established source-id fallback.
func phoneIDFromSession(sess *libgm.AuthData) string {
	if sess == nil {
		return ""
	}
	if sess.DestRegID != uuid.Nil {
		return sess.DestRegID.String()
	}
	if sess.Mobile == nil {
		return ""
	}
	return sess.Mobile.GetSourceID()
}

// providerEpochFromSession derives the non-secret namespace for Google-owned ids from the
// pairing UUID that libgm persists in AuthData. It is deliberately distinct from phoneID: the
// same physical phone can be paired again and reuse provider ids under a new PairingID.
//
// uuid.Nil is a legacy/incomplete session. It must remain empty so the parent can fail closed;
// minting a replacement at startup would make one durable pairing look different after a restart.
func providerEpochFromSession(sess *libgm.AuthData) string {
	if sess == nil || sess.PairingID == uuid.Nil {
		return ""
	}
	const domain = "gator-google-provider-epoch-v1\x00"
	input := make([]byte, len(domain)+len(sess.PairingID))
	copy(input, domain)
	copy(input[len(domain):], sess.PairingID[:])
	digest := sha256.Sum256(input)
	return providerEpochPrefix + base64.RawURLEncoding.EncodeToString(digest[:])
}

// validProviderEpoch accepts only the canonical public namespace emitted above. Keeping this
// strict lets the HTTP boundary reject missing, folded, padded, or otherwise malformed values
// with the same conflict response as a stale epoch.
func validProviderEpoch(epoch string) bool {
	if !strings.HasPrefix(epoch, providerEpochPrefix) {
		return false
	}
	encoded := strings.TrimPrefix(epoch, providerEpochPrefix)
	if len(encoded) != base64.RawURLEncoding.EncodedLen(sha256.Size) {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(encoded)
	return err == nil &&
		len(decoded) == sha256.Size &&
		base64.RawURLEncoding.EncodeToString(decoded) == encoded
}

func (b *Bridge) providerEpochIsCurrent(epoch string) bool {
	if !validProviderEpoch(epoch) {
		return false
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.providerEpoch == epoch
}

type providerIdentitySnapshot struct {
	generation uint64
	client     *libgm.Client
	epoch      string
}

// captureProviderIdentity snapshots the exact client generation and identity namespace before an
// operation can await. Callers stamp results with this epoch rather than reading current state
// after the await, and reject the result if the captured pairing stopped being current.
func (b *Bridge) captureProviderIdentity() providerIdentitySnapshot {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return providerIdentitySnapshot{
		generation: b.sessionGeneration,
		client:     b.cli,
		epoch:      b.providerEpoch,
	}
}

func (b *Bridge) providerIdentityIsCurrent(identity providerIdentitySnapshot) bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.sessionGeneration == identity.generation &&
		b.cli == identity.client &&
		b.providerEpoch == identity.epoch
}

func (b *Bridge) clientForProviderIdentity(identity providerIdentitySnapshot) (*libgm.Client, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.sessionGeneration != identity.generation ||
		b.cli != identity.client ||
		b.providerEpoch != identity.epoch {
		return nil, errSessionIdentityChanged
	}
	if identity.client == nil {
		return nil, errors.New("not paired")
	}
	return identity.client, nil
}

func NewBridge(log zerolog.Logger, sessionFile string) *Bridge {
	b := &Bridge{
		log:             log,
		sessionFile:     sessionFile,
		state:           StateIdle,
		phoneResponding: true,
		subscribers:     make(map[int]chan []byte),
		droppedEvents:   make(map[int]int),
		mutations:       newMutationGate(),
	}
	b.fullSize = newFullSizeRequester(log, b.requestFullSizeImage, time.Now)
	return b
}

func (b *Bridge) beginMutation() (*mutationLease, error) {
	return b.mutations.acquire()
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

// libgmHTTPSettings bounds only the connection setup of libgm's HTTP client (dial and TLS
// handshake). The long poll waits minutes for a response by design, so a response-header or
// global timeout would cut it off; those keep the library's defaults.
func libgmHTTPSettings() exhttp.ClientSettings {
	return exhttp.ClientSettings{}.WithDialTimeout(30 * time.Second).WithTLSHandshakeTimeout(30 * time.Second)
}

// rpcContext bounds one libgm call. Since v0.2609 libgm's calls take a context, so a call that
// outlives its deadline is abandoned by the library itself; callRPC's own timeout stays as the
// backstop for a call that ignores cancellation.
func rpcContext(timeout time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), timeout)
}

// maxMediaDownloadBytes caps one streamed media download (libgm v0.2609 streams instead of
// returning bytes). RCS files are at most 100 MB, so a larger answer is refused, not buffered.
const maxMediaDownloadBytes int64 = 128 << 20

// newClient builds a libgm client with this bridge's event handler and ping cadence.
// Both construction sites (resume in Start, fresh pair in StartPairing) go through it so
// a new client-level setting can never be applied to only one of them. libgm intentionally
// receives a disabled logger: some of its log statements include decrypted payloads, raw
// response bodies, and message identifiers. Bridge-owned, reviewed events continue to use
// b.log, but dependency internals must never reach the production sink.
func (b *Bridge) newClient(sess *libgm.AuthData, generation uint64) *libgm.Client {
	cli := libgm.NewClient(sess, nil, zerolog.Nop(), libgmHTTPSettings())
	cli.SetEventHandler(b.eventHandler(generation))
	if b.pingInterval > 0 {
		cli.SetPingInterval(b.pingInterval)
	}
	return cli
}

// eventHandler is the libgm callback for a client of the given generation. libgm calls it on its
// own goroutines, where a panic would end the whole sidecar, so a panic is recovered and logged with
// a closed error class only: the panic value can hold message text, phone numbers or cookies. bbd
// copies this sentence into its log.
func (b *Bridge) eventHandler(generation uint64) func(any) {
	return func(evt any) {
		defer func() {
			if recovered := recover(); recovered != nil {
				err, ok := recovered.(error)
				if !ok {
					err = errLibgmEventPanicked
				}
				withSafeError(b.log.Error(), err).
					Str("operation", "libgm_event").
					Msg("Recovered panic in handler")
			}
		}()
		b.handleEvent(generation, evt)
	}
}

// rpcDeadline is the hard timeout for one libgm RPC — rpcTimeout, unless a test
// shortened it via rpcTimeoutOverride.
func (b *Bridge) rpcDeadline() time.Duration {
	if b.rpcTimeoutOverride > 0 {
		return b.rpcTimeoutOverride
	}
	return rpcTimeout
}

// mutationDrainDeadline is how long Unpair, re-pairing and shutdown wait for admitted mutations to
// drain — mutationDrainTimeout, unless a test shortened it via mutationDrainTimeoutOverride.
func (b *Bridge) mutationDrainDeadline() time.Duration {
	if b.mutationDrainTimeoutOverride > 0 {
		return b.mutationDrainTimeoutOverride
	}
	return mutationDrainTimeout
}

// warnIfDrainGaveUp logs that Unpair or re-pairing stopped waiting for admitted mutations and how
// many were still running, so an operator can tell one stuck request (ended by bbd restarting the
// sidecar) from several slow media transfers.
func (b *Bridge) warnIfDrainGaveUp(operation string, stillRunning int) {
	if stillRunning == 0 {
		return
	}
	b.log.Warn().
		Str("operation", operation).
		Int("active_mutations", boundedLogCount(stillRunning)).
		Msg("Gave up waiting for in-flight Google calls; the session was left unchanged")
}

// Start resumes a saved session if there is one. It NEVER returns an error for a
// credential/connectivity problem. It rejects only after permanent Bridge shutdown admission has
// closed, when this instance can no longer be restarted safely.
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
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return errMutationAdmissionClosed
	}

	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()

	loadSession := b.loadSession
	if b.loadSessionFn != nil {
		loadSession = b.loadSessionFn
	}
	sess, err := loadSession()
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
		b.setLastErrorLocked("failed to load session: " + err.Error() + " — re-pair on the server dashboard")
		b.mu.Unlock()
		withSafeError(b.log.Error(), err).
			Str("operation", "session_load").
			Msg("Failed to load session — staying up unpaired so the session can be repaired")
		return nil
	}

	priorPairDone := b.cancelPairingLocked()
	b.mu.Lock()
	b.sessionGeneration++
	generation := b.sessionGeneration
	b.mu.Unlock()
	b.joinPairingLocked(priorPairDone)

	cli := b.newClient(sess, generation)
	b.mu.Lock()
	oldCLI := b.cli
	b.sess = sess
	b.cli = cli
	b.state = StatePaired
	b.emoji = ""
	b.setLastErrorLocked("")
	b.phoneID = phoneIDFromSession(sess)
	b.providerEpoch = providerEpochFromSession(sess)
	b.self.reset(b.providerEpoch)
	b.browserActive = false
	b.phoneResponding = true
	b.lastPhoneResponse = time.Time{}
	b.mu.Unlock()
	b.sessionSaveBlockedByPairing = false
	b.lastCookies = nil
	b.lastReauth = time.Time{}
	if oldCLI != nil {
		oldCLI.Disconnect()
	}

	if err := safeConnect(cli); err != nil {
		// Keep sess/cli set: isPairedLocked() stays true, so a fresh cookie POST can
		// repair this in place without a phone-side re-pair.
		b.mu.Lock()
		b.state = StateFailed
		b.setLastErrorLocked("failed to connect with saved session: " + err.Error() +
			" — refresh the Google cookies (automatic) or re-pair on the server dashboard")
		b.mu.Unlock()
		withSafeError(b.log.Error(), err).
			Str("operation", "session_connect").
			Msg("Could not connect with the saved session — staying up so fresh cookies can repair it")
		// Announce it the same way a runtime logout is announced, so bbd's alert path fires.
		identity := b.captureProviderIdentity()
		b.broadcast("alert", map[string]any{
			"alertType":     "GAIA_LOGGED_OUT",
			"providerEpoch": identity.epoch,
		})
		return nil
	}
	b.log.Info().Msg("Resumed saved session — connecting without re-pairing")
	go b.snapshotConversationsAfter(3*time.Second, generation)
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
	// The context outlives this call: libgm keeps it for the long poll Connect starts. Polling
	// ends through Disconnect, as before, never through this context.
	return cli.Connect(context.Background())
}

func (b *Bridge) loadSession() (*libgm.AuthData, error) {
	var sess libgm.AuthData
	if err := loadSecureSessionJSON(b.sessionFile, &sess); err != nil {
		return nil, err
	}
	return &sess, nil
}

// saveSession securely and durably persists the current committed AuthData blob. Every caller must
// hold sessionMu. A replacement pairing may be persisted only by savePairingSession after exact
// identity verification; ordinary refresh, event, and shutdown paths fail closed while it is pending.
func (b *Bridge) saveSession() error {
	if b.sessionSaveBlockedByPairing {
		return errPairingSessionUncommitted
	}
	b.mu.RLock()
	sess := b.sess
	b.mu.RUnlock()
	return b.persistSession(sess)
}

func (b *Bridge) persistSession(sess *libgm.AuthData) error {
	if sess == nil {
		return nil
	}
	// libgm updates Cookies in place under CookiesLock when responses rotate
	// Google cookies. AuthData.MarshalJSON takes the matching read lock itself
	// (libgm v0.2611); taking it here too would deadlock behind a waiting writer.
	// The lock is released before filesystem I/O, so a save does not stall the long-poll.
	data, err := json.Marshal(sess)
	if err != nil {
		return fmt.Errorf("marshal session: %w", err)
	}
	if err := saveSecureSessionData(b.sessionFile, data); err != nil {
		return err
	}
	return nil
}

// savePairingSession is the sole commit path for a fresh replacement session. sessionMu prevents a
// lifecycle replacement during the write; pointer plus generation identity prevents stale pairing
// completion from blessing a successor. The save block is cleared only after durable persistence.
func (b *Bridge) savePairingSession(
	generation uint64,
	cli *libgm.Client,
	sess *libgm.AuthData,
) error {
	b.mu.RLock()
	current := b.sessionGeneration == generation && b.cli == cli && b.sess == sess
	b.mu.RUnlock()
	if !current || !b.sessionSaveBlockedByPairing {
		return errPairingSessionUncommitted
	}
	if err := b.persistSession(sess); err != nil {
		return err
	}
	b.sessionSaveBlockedByPairing = false
	return nil
}

// saveSessionForGeneration orders an asynchronous libgm save against Unpair and
// rejects it if its originating client has already been invalidated.
func (b *Bridge) saveSessionForGeneration(generation uint64) (bool, error) {
	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()

	b.mu.RLock()
	current := b.sessionGeneration == generation &&
		b.sess != nil &&
		!b.sessionSaveBlockedByPairing
	b.mu.RUnlock()
	if !current {
		return false, nil
	}
	if err := b.saveSession(); err != nil {
		return false, err
	}
	return true, nil
}

// ---- pairing ----

// cancelPairingLocked revokes the exact pairing generation currently owned by the Bridge and
// returns its physical completion boundary. The caller must hold sessionMu.
func (b *Bridge) cancelPairingLocked() chan struct{} {
	if b.pairCancel != nil {
		b.pairCancel()
	}
	return b.pairDone
}

// joinPairingLocked waits only for the captured Bridge-owned pairing call. runPairing closes done
// before it tries to acquire sessionMu, so callers may safely retain that lifecycle barrier here.
// Identity cleanup prevents an old completion from clearing a replacement owner.
func (b *Bridge) joinPairingLocked(done chan struct{}) {
	if done != nil {
		<-done
	}
	if b.pairDone == done {
		b.pairDone = nil
		b.pairCancel = nil
	}
}

// StartPairing is the compatibility facade for callers without a request context.
func (b *Bridge) StartPairing(cookies map[string]string) error {
	return b.StartPairingContext(context.Background(), cookies)
}

// StartPairingContext kicks off Gaia pairing in the background from the given cookies.
// The emoji is surfaced via GET /pair/status while the human taps it. Re-pairing first closes
// mutation admission and drains every request accepted under the prior provider epoch; only then
// may it replace the libgm client and clear that epoch. This keeps an in-flight ID-bearing request
// from migrating to the newly paired provider identity. Like Unpair, it gives up (and changes
// nothing) if that drain is still unfinished after mutationDrainTimeout.
func (b *Bridge) StartPairingContext(ctx context.Context, cookies map[string]string) error {
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return errMutationAdmissionClosed
	}

	mutationEpoch, stillRunning, err := b.mutations.closeAndCommit(ctx, b.mutationDrainDeadline())
	if err != nil {
		b.warnIfDrainGaveUp("pair", stillRunning)
		return err
	}
	defer b.mutations.reopen(mutationEpoch)

	sess := libgm.NewAuthData()
	sess.SetCookies(cookies)

	b.sessionMu.Lock()
	b.mu.Lock()
	if b.state == StatePairing || b.state == StateAwaitingEmoji {
		b.mu.Unlock()
		b.sessionMu.Unlock()
		return errors.New("pairing already in progress")
	}
	b.mu.Unlock()

	priorPairDone := b.cancelPairingLocked()
	// Invalidate callbacks before waiting for the canceled physical call. A callback that already
	// passed its context check must still fail the generation check before publishing old state.
	b.mu.Lock()
	b.sessionGeneration++
	generation := b.sessionGeneration
	b.mu.Unlock()
	b.joinPairingLocked(priorPairDone)

	ctx, cancel := context.WithCancel(context.Background())
	cli := b.newClient(sess, generation)
	b.mu.Lock()
	oldCLI := b.cli
	b.sess = sess
	b.cli = cli
	b.state = StatePairing
	b.emoji = ""
	b.setLastErrorLocked("")
	b.phoneID = ""
	b.providerEpoch = ""
	b.self.reset("")
	b.browserActive = false
	b.phoneResponding = false
	b.lastPhoneResponse = time.Time{}
	b.mu.Unlock()
	done := make(chan struct{})
	b.pairCancel = cancel
	b.pairDone = done
	b.sessionSaveBlockedByPairing = true
	b.lastCookies = cloneCookies(cookies)
	b.lastReauth = time.Time{}
	if oldCLI != nil {
		oldCLI.Disconnect()
	}
	// Publish both cancellation and completion ownership before the goroutine can run or another
	// lifecycle caller can acquire sessionMu.
	go b.runPairing(ctx, generation, cli, sess, done)
	b.sessionMu.Unlock()
	return nil
}

// safePair converts an untrusted libgm or callback panic into a fixed error so the Bridge-owned
// completion channel is still published. Panic payloads can contain dependency data and are never
// copied into API state or logs.
func safePair(
	pair func(context.Context, *libgm.Client, func(string)) error,
	ctx context.Context,
	cli *libgm.Client,
	emojiCallback func(string),
) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("pairing dependency panicked")
		}
	}()
	return pair(ctx, cli, emojiCallback)
}

func (b *Bridge) runPairing(
	ctx context.Context,
	generation uint64,
	cli *libgm.Client,
	sess *libgm.AuthData,
	done chan struct{},
) {
	if b.pairingFinishedFn != nil {
		defer b.pairingFinishedFn()
	}

	pair := b.pairFn
	if pair == nil {
		pair = func(ctx context.Context, cli *libgm.Client, emojiCallback func(string)) error {
			// The second context outlives pairing: libgm keeps it for the connection it opens
			// once the phone confirms, so it is never the request's own context.
			emoji, pairingSession, err := cli.StartGaiaPairing(ctx, context.Background())
			if err != nil {
				return err
			}
			emojiCallback(emoji)
			_, err = cli.FinishGaiaPairing(ctx, pairingSession)
			if err != nil {
				return err
			}
			b.handleEvent(generation, &events.PairSuccessful{PhoneID: phoneIDFromSession(sess)})

			// libgm's DoGaiaPairing launches this reconnect in an unjoinable goroutine. Own the
			// Reconnect call synchronously instead so pairing completion includes token refresh and
			// initiation of long-poll startup. libgm's Connect still publishes its long-poll from an
			// internal goroutine; that dependency-level stop-before-publication gap remains explicit.
			// A reconnect failure did not make pairing fail in libgm; preserve that contract by
			// reporting the same fatal-listen event and still committing the paired credentials.
			if err := cli.Reconnect(context.Background()); err != nil {
				b.handleEvent(generation, &events.ListenFatalError{
					Error: fmt.Errorf("failed to reconnect after pair success: %w", err),
				})
			}
			return nil
		}
	}

	// The production path owns start, finish, and the synchronous portion of reconnect as one call.
	// Injected pairing implementations retain the same callback/error contract.
	err := safePair(pair, ctx, cli, func(emoji string) {
		if ctx.Err() != nil {
			return
		}
		b.mu.Lock()
		if b.sessionGeneration != generation || b.cli != cli || b.sess != sess {
			b.mu.Unlock()
			return
		}
		b.emoji = emoji
		b.state = StateAwaitingEmoji
		b.mu.Unlock()
		b.log.Info().Msg("Pairing emoji ready — awaiting tap on phone")
	})
	// This is the exact end of the Bridge-owned pairing call. It must precede sessionMu so Unpair and
	// Shutdown can cancel, retain that barrier, and join without a lock cycle. The libgm long-poll
	// goroutine spawned inside Connect is not falsely claimed by this boundary.
	close(done)

	// The network operation itself cannot hold sessionMu because lifecycle owners must be able to
	// publish cancellation and then join this boundary. Completion reacquires the barrier so it either
	// saves entirely before Unpair removes the file, or observes the invalidated generation and exits.
	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()
	if b.pairDone == done {
		b.pairDone = nil
		b.pairCancel = nil
	}

	b.mu.Lock()
	if ctx.Err() != nil || b.sessionGeneration != generation || b.cli != cli || b.sess != sess {
		b.mu.Unlock()
		return
	}
	if err != nil {
		explained := explainPairErr(err)
		b.state = StateFailed
		b.setLastErrorLocked(explained.Error())
		b.mu.Unlock()
		withSafeError(b.log.Error(), err).Str("operation", "pair").Msg("Gaia pairing failed")
		return
	}

	// Do not report a durable pair until the credential is safely on disk.
	b.state = StatePairing
	b.mu.Unlock()

	if err := b.savePairingSession(generation, cli, sess); err != nil {
		b.mu.Lock()
		b.state = StateFailed
		b.emoji = ""
		b.setLastErrorLocked("pairing succeeded, but the session could not be saved securely — check session storage permissions")
		b.mu.Unlock()
		withSafeError(b.log.Error(), err).
			Str("operation", "session_save_after_pair").
			Msg("Pairing completed but the session could not be saved")
		return
	}

	b.mu.Lock()
	b.state = StatePaired
	b.emoji = ""
	b.setLastErrorLocked("")
	b.phoneID = phoneIDFromSession(sess)
	b.providerEpoch = providerEpochFromSession(sess)
	b.self.adopt(b.providerEpoch)
	b.mu.Unlock()

	b.log.Info().Msg("Pairing complete — session saved")
	go b.snapshotConversationsAfter(3*time.Second, generation)
}

// Unpair disconnects, deletes the session file, and resets to unpaired.
// Kept as a compatibility facade for direct callers; the HTTP route uses
// UnpairContext so its request deadline can cancel before destructive commit.
func (b *Bridge) Unpair() error {
	return b.UnpairContext(context.Background())
}

// UnpairContext first closes mutation admission and waits for every request the
// sidecar already accepted to finish. The gate is acquired before sessionMu: an admitted
// mutation may itself need sessionMu for token refresh, so the opposite order deadlocks.
// If that drain is still unfinished after mutationDrainTimeout (a stalled media
// transfer), Unpair fails without deleting anything and admission reopens.
func (b *Bridge) UnpairContext(ctx context.Context) error {
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return errMutationAdmissionClosed
	}

	mutationEpoch, stillRunning, err := b.mutations.closeAndCommit(ctx, b.mutationDrainDeadline())
	if err != nil {
		b.warnIfDrainGaveUp("unpair", stillRunning)
		return err
	}
	defer b.mutations.reopen(mutationEpoch)

	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()

	// Delete first. If the credential path is unsafe or deletion fails, the live
	// paired session remains intact and the caller can repair/retry without re-pairing.
	if err := removeSecureSessionFile(b.sessionFile); err != nil {
		return fmt.Errorf("failed to delete session file securely: %w", err)
	}

	pairDone := b.cancelPairingLocked()
	b.mu.Lock()
	b.sessionGeneration++
	cli := b.cli
	b.cli = nil
	b.sess = nil
	b.state = StateAwaitingCookies
	b.emoji = ""
	b.phoneID = ""
	b.providerEpoch = ""
	b.self.reset("")
	b.setLastErrorLocked("")
	b.browserActive = false
	b.phoneResponding = false
	b.lastPhoneResponse = time.Time{}
	b.mu.Unlock()
	// The generation fence prevents further publication; the exact join prevents Disconnect from
	// racing the physical Gaia pairing call that owned the old client/session.
	b.joinPairingLocked(pairDone)
	b.sessionSaveBlockedByPairing = false
	b.lastCookies = nil
	b.lastReauth = time.Time{}

	if cli != nil {
		cli.Disconnect()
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
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return false, errMutationAdmissionClosed
	}

	// Snapshot only after acquiring the session lifecycle barrier. Otherwise Unpair
	// can clear/delete the session between this read and the later reconnect/save.
	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()
	if b.sessionSaveBlockedByPairing {
		return false, errPairingSessionUncommitted
	}

	b.mu.RLock()
	cli := b.cli
	sess := b.sess
	paired := b.isPairedLocked()
	b.mu.RUnlock()

	if !paired || cli == nil || sess == nil {
		return false, errNotPaired
	}

	if b.reauthCookiesFn != nil {
		return b.reauthCookiesFn(cli, sess, cookies)
	}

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
		if err := b.saveSession(); err != nil {
			b.mu.Lock()
			b.setLastErrorLocked("refreshed cookies are active, but the session could not be saved securely")
			b.mu.Unlock()
			return false, fmt.Errorf("persist refreshed cookies: %w", err)
		}
		b.log.Debug().Msg("Cookie reauth: applied rotated cookies in place — no reconnect needed")
		return true, nil
	}

	// Identity changed, or the poll is down: swap the cookies on the live AuthData (thread-safe
	// via CookiesLock), then reconnect so the fresh cookies are used for the token refresh +
	// long-poll.
	sess.SetCookies(mergeCookies(b.lastCookies, cookies))
	if err := cli.Reconnect(context.Background()); err != nil {
		b.mu.Lock()
		b.setLastErrorLocked("cookie reauth reconnect failed: " + err.Error())
		b.mu.Unlock()
		return false, fmt.Errorf("reconnect after cookie refresh failed: %w", err)
	}
	// Record the reconnect time so an on-demand reconnectForAuth within the debounce
	// window skips redundantly tearing this fresh long-poll back down, and remember the
	// applied cookies so the next identical scrape can skip the reconnect above.
	b.lastReauth = time.Now()
	b.lastCookies = cloneCookies(cookies)

	// Persist the updated AuthData (now carrying the fresh cookies) atomically.
	if err := b.saveSession(); err != nil {
		b.mu.Lock()
		b.setLastErrorLocked("cookie reauth connected, but the session could not be saved securely")
		b.mu.Unlock()
		return false, fmt.Errorf("persist reauthenticated session: %w", err)
	}

	// A prior GAIA_LOGGED_OUT / expired-cookie failure left state=StateFailed;
	// a successful reconnect recovers it to paired. Clear the stale error.
	b.mu.Lock()
	if b.state == StateFailed {
		b.state = StatePaired
	}
	b.setLastErrorLocked("")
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

// callRPC runs one value-returning libgm call under a hard timeout and turns running
// out of time into errRPCTimeout. The call's own context has the same deadline, so libgm
// returns at about the same moment; the timer is the backstop for a call that ignores its
// context. The buffered result channel lets a late goroutine finish and exit cleanly, with
// nothing left waiting on it.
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
	withSafeError(b.log.Warn(), err).
		Str("operation", reviewedOperation(op)).
		Msg("RCS operation hit an auth error — refreshing token and retrying once")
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
			b.log.Warn().Str("operation", reviewedOperation(op)).Int("attempt", attempt).Dur("budget", reauthLadderBudget).
				Msg("RCS auth-retry ladder hit its overall budget — giving up rather than outliving the caller")
			if lastErr != nil {
				return lastErr
			}
			return fmt.Errorf("%s failed: the RCS session did not recover within %s", op, reauthLadderBudget)
		}
		if !connected {
			b.log.Info().Str("operation", reviewedOperation(op)).Int("attempt", attempt).Dur("max_wait", retrySettleTimeout).Msg("awaiting refreshed RCS session to settle before retry")
			connected = settle()
		}
		lastErr = fn()
		if lastErr == nil {
			b.log.Info().Str("operation", reviewedOperation(op)).Int("attempt", attempt).Msg("RCS operation succeeded after an automatic token refresh")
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
	withSafeError(b.log.Warn(), lastErr).
		Str("operation", reviewedOperation(op)).
		Msg("RCS operation still failed after an automatic token refresh")
	return lastErr
}

// withReadReauthRetry gives direct and background read operations the same permanent lifecycle
// admission as control calls. Mutation operations deliberately use withReauthRetry directly: they
// already own mutationGate, and taking lifecycle admission after that lease would invert Unpair's
// lifecycle -> mutation ordering when a Shutdown writer is pending.
func (b *Bridge) withReadReauthRetry(op string, fn func() error) error {
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return errMutationAdmissionClosed
	}
	return b.withReauthRetry(op, fn)
}

// reconnectForAuth refreshes the Google auth token by reconnecting with the STORED
// cookies (libgm Reconnect -> Connect -> refreshAuthToken). The cookies are the
// long-lived credential and are reused untouched, so this is NEVER a re-pair — it
// is the same thing libgm itself does after pairing. Serialized + debounced via
// sessionMu so a burst of failing sends triggers at most one reconnect. When the
// reconnect's own refresh POST is auth-rejected, the cookies themselves have
// expired — markCookiesExpired surfaces the dashboard-reauth alert.
func (b *Bridge) reconnectForAuth() (bool, error) {
	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()
	if b.sessionSaveBlockedByPairing {
		return false, errPairingSessionUncommitted
	}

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
	b.mu.RLock()
	sess := b.sess
	b.mu.RUnlock()
	if sess != nil {
		sess.TachyonExpiry = time.Now().UTC()
	}

	cli, err := b.client()
	if err != nil {
		return false, err
	}
	b.log.Warn().Msg("Refreshing RCS auth token (Reconnect, reusing stored cookies — no re-pair)")
	if err := cli.Reconnect(context.Background()); err != nil {
		if isAuthError(err) {
			b.markCookiesExpired("automatic token refresh was rejected — the Google cookies have expired")
		} else {
			b.mu.Lock()
			b.setLastErrorLocked("token refresh reconnect failed: " + err.Error())
			b.mu.Unlock()
		}
		return false, fmt.Errorf("reconnect for token refresh failed: %w", err)
	}
	b.lastReauth = time.Now()
	if err := b.saveSession(); err != nil {
		b.mu.Lock()
		b.setLastErrorLocked("RCS auth refreshed, but the session could not be saved securely")
		b.mu.Unlock()
		return false, fmt.Errorf("persist refreshed RCS auth: %w", err)
	}

	// A prior expired-token/cookie failure may have left state=Failed; a successful
	// refresh recovers it. Clear the stale error.
	b.mu.Lock()
	if b.state == StateFailed {
		b.state = StatePaired
	}
	b.setLastErrorLocked("")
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
	b.setLastErrorLocked(reason + " — re-authenticate on the server dashboard")
	providerEpoch := b.providerEpoch
	b.mu.Unlock()
	b.log.Error().Msg("RCS cookies expired — dashboard re-auth required")
	b.broadcast("alert", map[string]any{
		"alertType":     "GAIA_LOGGED_OUT",
		"providerEpoch": providerEpoch,
	})
}

// Shutdown disconnects and flushes the session; called on SIGINT/SIGTERM.
func (b *Bridge) Shutdown() {
	b.shutdownMu.Lock()
	defer b.shutdownMu.Unlock()
	if b.shutdownComplete {
		return
	}

	// Wait for already-admitted startup, control, unpair, session-export, and read-side reconnect work,
	// then publish the permanent fence briefly so later direct callers reject instead of waiting
	// behind a wedged physical drain.
	b.lifecycleMu.Lock()
	b.shutdownRequested = true
	b.lifecycleMu.Unlock()
	b.fullSize.close()

	// Let sends and other changes already admitted finish before the client is disconnected and the
	// session saved, but for at most the drain timeout: a stuck request must not stop the shutdown.
	if stillRunning := b.mutations.closeForShutdown(b.mutationDrainDeadline()); stillRunning > 0 {
		b.log.Warn().
			Int("active_mutations", boundedLogCount(stillRunning)).
			Msg("Stopped waiting for in-flight Google calls; shutting down anyway")
	}
	b.sessionMu.Lock()
	skipSessionSave := b.sessionSaveBlockedByPairing
	pairDone := b.cancelPairingLocked()
	b.mu.Lock()
	b.sessionGeneration++
	cli := b.cli
	b.mu.Unlock()
	// Cancellation is only intent. Pairing closes this owned-call boundary before it can reacquire
	// sessionMu, so teardown cannot race the synchronous pairing/AuthData work. The pinned libgm
	// long-poll publication gap remains a separate process-containment residual.
	b.joinPairingLocked(pairDone)
	if cli != nil {
		cli.Disconnect()
	}
	if !skipSessionSave {
		if err := b.saveSession(); err != nil {
			withSafeError(b.log.Error(), err).
				Str("operation", "session_save_at_shutdown").
				Msg("Failed to save the session during shutdown")
		}
	}
	b.sessionMu.Unlock()
	b.closeAllSubscribers()
	b.shutdownComplete = true
}

// ---- status ----

// StatusSnapshot is the JSON body of GET /status.
type StatusSnapshot struct {
	Paired            bool   `json:"paired"`
	Connected         bool   `json:"connected"`
	State             string `json:"state"`
	PhoneID           string `json:"phoneID"`
	ProviderEpoch     string `json:"providerEpoch"`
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
		ProviderEpoch:     b.providerEpoch,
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

// setLastErrorLocked records the error GET /pair/status reports, cut to maxLastErrorBytes. The
// caller holds b.mu.
func (b *Bridge) setLastErrorLocked(message string) {
	b.lastError = truncateLastError(message)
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
// Gating on isPairedLocked() (Browser populated => handshake finished), a non-empty phoneID, AND
// the epoch derived only after the pairing session is durably saved makes /status internally
// consistent: connected:true only once the session is genuinely usable and its provider-owned ids
// can be scoped safely. A legacy session without PairingID remains disconnected until re-paired.
func (b *Bridge) connectedLocked() bool {
	return b.isPairedLocked() && b.phoneID != "" && b.providerEpoch != "" && b.cli.IsConnected()
}

func (b *Bridge) client() (*libgm.Client, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.cli == nil {
		return nil, errors.New("not paired")
	}
	return b.cli, nil
}

// SessionBytes returns the raw AuthData JSON. Only tests call it: no HTTP route returns it, because
// the blob holds the Google account's auth tokens and cookies. Never log it.
func (b *Bridge) SessionBytes() ([]byte, error) {
	b.lifecycleMu.RLock()
	defer b.lifecycleMu.RUnlock()
	if b.shutdownRequested {
		return nil, errMutationAdmissionClosed
	}

	b.sessionMu.Lock()
	defer b.sessionMu.Unlock()
	if b.sessionSaveBlockedByPairing {
		return nil, errPairingSessionUncommitted
	}

	b.mu.RLock()
	sess := b.sess
	b.mu.RUnlock()
	if sess == nil {
		return nil, errors.New("no session")
	}
	// AuthData.MarshalJSON holds CookiesLock for the read.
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
	identity := b.captureProviderIdentity()
	var out []NormConversation
	err := b.withReadReauthRetry("list-conversations", func() error {
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		call := b.listConvsFn
		if call == nil {
			cli, cerr := b.clientForProviderIdentity(identity)
			if cerr != nil {
				return cerr
			}
			call = func(count int, folder gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
				ctx, cancel := rpcContext(b.rpcDeadline())
				defer cancel()
				return cli.ListConversations(ctx, &gmproto.ListConversationsRequest{Count: int64(count), Folder: folder})
			}
		}
		resp, rerr := callRPC(b.rpcDeadline(), func() (*gmproto.ListConversationsResponse, error) {
			return call(count, folder)
		})
		if rerr != nil {
			if !b.providerIdentityIsCurrent(identity) {
				return errSessionIdentityChanged
			}
			return rerr
		}
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		convs := resp.GetConversations()
		out = make([]NormConversation, 0, len(convs))
		for _, c := range convs {
			b.self.observeConversation(identity.epoch, c)
			conversation := normalizeConversation(c)
			conversation.ProviderEpoch = identity.epoch
			out = append(out, conversation)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// FetchMessages returns messages OLDEST->NEWEST, the next cursor (for paging further back in
// history), the phone's diagnostic total, and the exact provider epoch captured for this page.
// `cursorID`/`cursorTS` come from a prior page.
// Timeout-bounded and auth-retried for the reason documented on ListConversations.
// The int64 return is the phone's OWN count of messages in this conversation
// (ListMessagesResponse.totalMessages, previously discarded here). It is a DIAGNOSTIC ONLY and
// must never be used as a completeness test — the phone's total includes message types we
// deliberately drop, so `stored < total` is expected and healthy. It is, however, the only
// instrument that can ever answer "how much does the phone still hold?", which is the question
// nobody has been able to answer during this whole investigation.
func (b *Bridge) FetchMessages(convID string, count int64, cursorID string, cursorTS int64) ([]NormMessage, *gmproto.Cursor, int64, string, error) {
	identity := b.captureProviderIdentity()
	var cursor *gmproto.Cursor
	if cursorID != "" || cursorTS != 0 {
		cursor = &gmproto.Cursor{LastItemID: cursorID, LastItemTimestamp: cursorTS}
	}
	var out []NormMessage
	var raw []*gmproto.Message
	var next *gmproto.Cursor
	var total int64
	err := b.withReadReauthRetry("fetch-messages", func() error {
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		call := b.fetchMsgsFn
		if call == nil {
			cli, cerr := b.clientForProviderIdentity(identity)
			if cerr != nil {
				return cerr
			}
			call = func(convID string, count int64, cursor *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
				ctx, cancel := rpcContext(b.rpcDeadline())
				defer cancel()
				return cli.FetchMessages(ctx, convID, count, cursor)
			}
		}
		resp, rerr := callRPC(b.rpcDeadline(), func() (*gmproto.ListMessagesResponse, error) {
			return call(convID, count, cursor)
		})
		if rerr != nil {
			if !b.providerIdentityIsCurrent(identity) {
				return errSessionIdentityChanged
			}
			return rerr
		}
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		msgs := resp.GetMessages()
		raw = msgs
		out = make([]NormMessage, 0, len(msgs))
		// Our own frames on this page may name our id before a reaction of ours does.
		for _, m := range msgs {
			b.self.observeMessage(identity.epoch, m)
		}
		// libgm returns newest-first; reverse to oldest->newest.
		for i := len(msgs) - 1; i >= 0; i-- {
			message := normalizeMessage(msgs[i])
			b.self.markReactions(identity.epoch, &message)
			message.ProviderEpoch = identity.epoch
			out = append(out, message)
		}
		next = resp.GetCursor()
		total = resp.GetTotalMessages()
		return nil
	})
	if err != nil {
		return nil, nil, 0, identity.epoch, err
	}
	// Sweeps and backfill page through here. Only the page that succeeded is shown, so a retried
	// attempt is not counted twice; preview-only parts within the sweep window are asked for in full.
	for _, m := range raw {
		b.fullSize.observe(m, identity, false)
	}
	return out, next, total, identity.epoch, nil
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
	b.log.Warn().Str("operation", reviewedOperation(op)).Msg("RCS bridge is disconnected before a send — reconnecting first")
	reconnect := b.reconnectFn
	if reconnect == nil {
		reconnect = b.reconnectForAuth
	}
	connected, err := reconnect()
	if err != nil {
		withSafeError(b.log.Warn(), err).
			Str("operation", reviewedOperation(op)).
			Msg("pre-send reconnect failed — the send will surface its own error")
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
func (b *Bridge) Send(convID, text, tmpID, replyToMessageID string) (*SendResult, error) {
	lease, err := b.beginMutation()
	if err != nil {
		return nil, err
	}
	defer lease.release()

	b.ensureConnectedForSend("send")
	if tmpID == "" {
		tmpID = uuid.NewString()
	}
	var res *SendResult
	err = b.withReauthRetry("send", func() error {
		var e error
		res, e = b.sendWithInfo(convID, tmpID, replyToMessageID, func() []*gmproto.MessageInfo {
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
func (b *Bridge) SendMedia(
	convID, text, fileName, mime string,
	data []byte,
	tmpID, replyToMessageID string,
) (*SendResult, error) {
	lease, err := b.beginMutation()
	if err != nil {
		return nil, err
	}
	defer lease.release()

	b.ensureConnectedForSend("send-media")
	if tmpID == "" {
		tmpID = uuid.NewString()
	}
	var res *SendResult
	err = b.withReauthRetry("send-media", func() error {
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
		media, e := cli.UploadMedia(context.Background(), data, fileName, mime)
		if e != nil {
			return fmt.Errorf("failed to upload media: %w", classifyUploadError(e))
		}
		res, e = b.sendWithInfo(convID, tmpID, replyToMessageID, func() []*gmproto.MessageInfo {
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
func (b *Bridge) sendWithInfo(
	convID,
	tmpID,
	replyToMessageID string,
	buildInfo func() []*gmproto.MessageInfo,
) (*SendResult, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	conv, err := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
		ctx, cancel := rpcContext(rpcTimeout)
		defer cancel()
		return cli.GetConversation(ctx, convID)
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
	// An inline reply names the message it answers. Google Messages only threads RCS chats; for
	// SMS/MMS it sends a plain message, as the connector does (handlematrix.go).
	if replyToMessageID != "" && conv.GetType() == gmproto.ConversationType_RCS {
		req.Reply = &gmproto.ReplyPayload{MessageID: replyToMessageID}
	}
	resp, err := callRPC(rpcTimeout, func() (*gmproto.SendMessageResponse, error) {
		ctx, cancel := rpcContext(rpcTimeout)
		defer cancel()
		return cli.SendMessage(ctx, req)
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

// GetOrCreateConversation finds (or creates) the conversation for one phone number, or the group
// for several, and returns it normalized. Mirrors the connector's ResolveIdentifier and CreateGroup
// (connector/startchat.go): ContactNumber{MysteriousInt:2, Number, Number2} per member, and a second
// request with CreateRCSGroup when Google answers CREATE_RCS for a group that does not exist yet.
func (b *Bridge) GetOrCreateConversation(addresses []string) (*NormConversation, error) {
	identity := b.captureProviderIdentity()
	lease, err := b.beginMutation()
	if err != nil {
		return nil, err
	}
	defer lease.release()

	b.ensureConnectedForSend("create-conversation")
	var out *NormConversation
	err = b.withReauthRetry("create-conversation", func() error {
		cli, e := b.clientForProviderIdentity(identity)
		if e != nil {
			return e
		}
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		req := conversationRequest(addresses)
		request := func() (*gmproto.GetOrCreateConversationResponse, error) {
			return callRPC(rpcTimeout, func() (*gmproto.GetOrCreateConversationResponse, error) {
				ctx, cancel := rpcContext(rpcTimeout)
				defer cancel()
				return cli.GetOrCreateConversation(ctx, req)
			})
		}
		resp, e := request()
		if e == nil && len(addresses) > 1 &&
			resp.GetStatus() == gmproto.GetOrCreateConversationResponse_CREATE_RCS {
			if !b.providerIdentityIsCurrent(identity) {
				return errSessionIdentityChanged
			}
			emptyName, create := "", true
			req.RCSGroupName = &emptyName
			req.CreateRCSGroup = &create
			resp, e = request()
		}
		if e != nil {
			return e
		}
		if !b.providerIdentityIsCurrent(identity) {
			return errSessionIdentityChanged
		}
		conv := resp.GetConversation()
		if conv == nil || conv.GetConversationID() == "" {
			return fmt.Errorf("no conversation returned (status: %s)", resp.GetStatus())
		}
		b.self.observeConversation(identity.epoch, conv)
		nc := normalizeConversation(conv)
		nc.ProviderEpoch = identity.epoch
		out = &nc
		return nil
	})
	return out, err
}

// conversationRequest names every member of the conversation to find or create.
func conversationRequest(addresses []string) *gmproto.GetOrCreateConversationRequest {
	numbers := make([]*gmproto.ContactNumber, len(addresses))
	for i, address := range addresses {
		numbers[i] = &gmproto.ContactNumber{MysteriousInt: 2, Number: address, Number2: address}
	}
	return &gmproto.GetOrCreateConversationRequest{Numbers: numbers}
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
	err := b.withReadReauthRetry("download-media", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		body, e := cli.DownloadMedia(context.Background(), mediaID, key)
		if e != nil {
			return e
		}
		defer body.Close()
		data, e := io.ReadAll(io.LimitReader(body, maxMediaDownloadBytes+1))
		if e != nil {
			return e
		}
		if int64(len(data)) > maxMediaDownloadBytes {
			return fmt.Errorf("media download exceeds %d bytes", maxMediaDownloadBytes)
		}
		out = data
		return nil
	})
	return out, err
}

// requestFullSizeImage asks Google, through the phone, for the full picture of one preview-only
// part (libgm GetFullSizeImage; upstream requestFullMedia). The answer carries nothing we use: the
// full picture arrives later as an update of the message. It is refused once shutdown has begun or
// when the pairing that saw the part is no longer current. It is a single call with its own short
// deadline, holding no lifecycle lease and running no auth-retry ladder, so a background request
// never delays teardown or triggers a reconnect. Any failure, an auth error included, is retried
// once by the requester: the next time a frame, sweep or backfill shows the part at least an hour
// after the failure. There is no timer.
func (b *Bridge) requestFullSizeImage(job fullSizeJob) error {
	b.lifecycleMu.RLock()
	closed := b.shutdownRequested
	b.lifecycleMu.RUnlock()
	if closed {
		return errMutationAdmissionClosed
	}
	if !b.providerIdentityIsCurrent(job.identity) {
		return errSessionIdentityChanged
	}
	call := b.fullSizeFn
	if call == nil {
		cli, err := b.clientForProviderIdentity(job.identity)
		if err != nil {
			return err
		}
		call = func(messageID, actionMessageID string) (*gmproto.GetFullSizeImageResponse, error) {
			ctx, cancel := rpcContext(b.fullSizeDeadline())
			defer cancel()
			return cli.GetFullSizeImage(ctx, messageID, actionMessageID)
		}
	}
	_, err := callRPC(b.fullSizeDeadline(), func() (*gmproto.GetFullSizeImageResponse, error) {
		return call(job.key.messageID, job.key.partID)
	})
	return err
}

// fullSizeDeadline is the full-size request's own deadline; tests shorten it with
// fullSizeTimeoutOverride.
func (b *Bridge) fullSizeDeadline() time.Duration {
	if b.fullSizeTimeoutOverride > 0 {
		return b.fullSizeTimeoutOverride
	}
	return fullSizeRequestDeadline
}

// MarkRead marks a conversation read up to messageID (libgm
// Client.MarkRead(conversationID, messageID) — verified methods.go). libgm
// requires a concrete messageID; when the caller omits it we look up the
// conversation's latest message ID (mirrors the connector's read-receipt path,
// which resolves the last message before marking read).
func (b *Bridge) MarkRead(convID, messageID string) error {
	lease, err := b.beginMutation()
	if err != nil {
		return err
	}
	defer lease.release()

	return b.withReauthRetry("mark-read", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		mID := messageID
		if mID == "" {
			conv, e := callRPC(rpcTimeout, func() (*gmproto.Conversation, error) {
				ctx, cancel := rpcContext(rpcTimeout)
				defer cancel()
				return cli.GetConversation(ctx, convID)
			})
			if e != nil {
				return fmt.Errorf("failed to look up conversation for mark-read: %w", e)
			}
			mID = conv.GetLatestMessageID()
			if mID == "" {
				return errors.New("conversation has no latest message to mark read")
			}
		}
		return callRPCVoid(rpcTimeout, func() error {
			ctx, cancel := rpcContext(rpcTimeout)
			defer cancel()
			return cli.MarkRead(ctx, convID, mID)
		})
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
	lease, err := b.beginMutation()
	if err != nil {
		return err
	}
	defer lease.release()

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
			ctx, cancel := rpcContext(rpcTimeout)
			defer cancel()
			return cli.GetConversation(ctx, convID)
		})
		if e != nil {
			return fmt.Errorf("failed to look up conversation for typing: %w", e)
		}
		// cli.SetTyping is a fire-and-forget POST (sendMessageNoResponse), so it
		// cannot hang on the RPC response channel — no callRPC wrapper needed.
		ctx, cancel := rpcContext(rpcTimeout)
		defer cancel()
		return cli.SetTyping(ctx, convID, conv.GetSimCard().GetSIMData().GetSIMPayload())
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
	lease, err := b.beginMutation()
	if err != nil {
		return nil, err
	}
	defer lease.release()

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
	err = b.withReauthRetry("send-reaction", func() error {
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
				ctx, cancel := rpcContext(rpcTimeout)
				defer cancel()
				return cli.GetConversation(ctx, convID)
			})
			if ce != nil {
				return fmt.Errorf("failed to look up conversation for reaction: %w", ce)
			}
			req.SIMPayload = conv.GetSimCard().GetSIMData().GetSIMPayload()
		}
		resp, e := callRPC(rpcTimeout, func() (*gmproto.SendReactionResponse, error) {
			ctx, cancel := rpcContext(rpcTimeout)
			defer cancel()
			return cli.SendReaction(ctx, req)
		})
		if e != nil {
			return e
		}
		result = &ReactionResult{Ok: resp.GetSuccess(), Success: resp.GetSuccess()}
		return nil
	})
	return result, err
}

// DeleteMessage deletes one message from Google Messages on the phone. The result has the same
// shape as a reaction's: Success is Google's own answer.
func (b *Bridge) DeleteMessage(messageID string) (*ReactionResult, error) {
	lease, err := b.beginMutation()
	if err != nil {
		return nil, err
	}
	defer lease.release()

	b.ensureConnectedForSend("delete-message")
	if messageID == "" {
		return nil, errors.New("messageID is required")
	}
	var result *ReactionResult
	err = b.withReauthRetry("delete-message", func() error {
		cli, e := b.client()
		if e != nil {
			return e
		}
		resp, e := callRPC(rpcTimeout, func() (*gmproto.DeleteMessageResponse, error) {
			ctx, cancel := rpcContext(rpcTimeout)
			defer cancel()
			return cli.DeleteMessage(ctx, messageID)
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

// handleEvent is the single libgm callback. Each client captures the generation
// it was created for. Holding mu through the small, non-blocking broadcast makes
// the ordering exact: an event is either fully handled before Unpair invalidates
// that generation, or is dropped afterwards.
func (b *Bridge) handleEvent(generation uint64, rawEvt any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.sessionGeneration != generation {
		return
	}

	switch evt := rawEvt.(type) {
	case *libgm.WrappedMessage:
		b.lastPhoneResponse = time.Now()
		b.phoneResponding = true
		b.self.observeMessage(b.providerEpoch, evt.Message)
		message := normalizeWrapped(evt)
		b.self.markReactions(b.providerEpoch, &message)
		// Retain physical-phone evidence separately from the authoritative provider epoch. Stamp
		// both while this callback's session generation and identity are protected by the same lock,
		// so BBD never has to race a separate /status probe against a re-pair.
		message.PhoneID = b.phoneID
		message.ProviderEpoch = b.providerEpoch
		b.broadcast("message", message)
		// A preview-only picture part is asked for in full, in the background. b.mu is held here, so
		// the pairing is read from the fields directly. A message Google replays from history asks
		// only within the sweep window.
		b.fullSize.observe(evt.Message, providerIdentitySnapshot{
			generation: b.sessionGeneration,
			client:     b.cli,
			epoch:      b.providerEpoch,
		}, !evt.IsOld)
	case *gmproto.Conversation:
		b.lastPhoneResponse = time.Now()
		b.phoneResponding = true
		b.self.observeConversation(b.providerEpoch, evt)
		conversation := normalizeConversation(evt)
		conversation.ProviderEpoch = b.providerEpoch
		b.broadcast("conversation", conversation)
	case *gmproto.Settings:
		// Not relayed; only the SIMs' own participant ids are kept (see selfids.go).
		b.self.observeSettings(b.providerEpoch, evt)
	case *gmproto.TypingData:
		b.lastPhoneResponse = time.Now()
		b.phoneResponding = true
		b.broadcast("typing", map[string]any{
			"conversationID": evt.GetConversationID(),
			"providerEpoch":  b.providerEpoch,
			"typingType":     evt.GetType().String(),
			"isTyping":       evt.GetType() == gmproto.TypingTypes_STARTED_TYPING,
			"sender":         evt.GetUser().GetNumber(),
		})
	case *gmproto.UserAlertEvent:
		b.lastPhoneResponse = time.Now()
		b.phoneResponding = true
		switch evt.GetAlertType() {
		case gmproto.AlertType_BROWSER_ACTIVE:
			b.browserActive = true
		case gmproto.AlertType_BROWSER_INACTIVE,
			gmproto.AlertType_BROWSER_INACTIVE_FROM_TIMEOUT,
			gmproto.AlertType_BROWSER_INACTIVE_FROM_INACTIVITY:
			b.browserActive = false
		}
		b.broadcast("alert", map[string]any{
			"alertType":     evt.GetAlertType().String(),
			"providerEpoch": b.providerEpoch,
		})
	case *events.PairSuccessful:
		// Ignore libgm's transient source/registration-integer composite. The exact destination
		// UUID in AuthData identifies the physical phone and survives save/restart.
		b.phoneID = phoneIDFromSession(b.sess)
		// runPairing persists after DoGaiaPairing returns while holding sessionMu.
		// Saving directly from this synchronous callback could deadlock against a
		// concurrent session mutation and previously let stale pair callbacks write.
		b.log.Info().Msg("Pair successful")
	case *events.ClientReady:
		out := make([]NormConversation, 0, len(evt.Conversations))
		// libgm v0.2605.0 defines ClientReady but never sends it, so self ids come from Settings,
		// conversation events, list and fetch results instead.
		for _, c := range evt.Conversations {
			conversation := normalizeConversation(c)
			conversation.ProviderEpoch = b.providerEpoch
			out = append(out, conversation)
		}
		b.broadcast("ready", map[string]any{
			"sessionID":     evt.SessionID,
			"providerEpoch": b.providerEpoch,
			"conversations": out,
		})
	case *events.PhoneNotResponding:
		b.phoneResponding = false
		b.broadcast("alert", map[string]any{
			"alertType":     "PHONE_NOT_RESPONDING",
			"providerEpoch": b.providerEpoch,
		})
		b.log.Warn().Msg("Phone not responding")
	case *events.PhoneRespondingAgain:
		b.lastPhoneResponse = time.Now()
		b.phoneResponding = true
		b.broadcast("alert", map[string]any{
			"alertType":     "PHONE_RESPONDING_AGAIN",
			"providerEpoch": b.providerEpoch,
		})
		b.log.Info().Msg("Phone responding again")
	case *events.AuthTokenRefreshed:
		// Reconnect may emit this callback while its caller already holds sessionMu.
		// Save asynchronously so the callback cannot self-deadlock; the helper waits
		// for the barrier and rechecks the generation before touching disk.
		go func() {
			saved, err := b.saveSessionForGeneration(generation)
			if err != nil {
				b.mu.Lock()
				if b.sessionGeneration == generation {
					b.setLastErrorLocked(authTokenPersistenceError)
				}
				b.mu.Unlock()
				withSafeError(b.log.Error(), err).
					Str("operation", "session_save_after_token_refresh").
					Msg("Auth token refreshed but the session could not be saved")
				return
			}
			if saved {
				b.mu.Lock()
				if b.sessionGeneration == generation && b.lastError == authTokenPersistenceError {
					b.setLastErrorLocked("")
				}
				b.mu.Unlock()
				b.log.Debug().Msg("Auth token refreshed — session saved")
			}
		}()
	case *events.GaiaLoggedOut:
		b.state = StateFailed
		b.setLastErrorLocked("gaia logged out — cookies/session expired, re-pair or refresh cookies")
		b.broadcast("alert", map[string]any{
			"alertType":     "GAIA_LOGGED_OUT",
			"providerEpoch": b.providerEpoch,
		})
		b.log.Error().Msg("Gaia logged out")
	case *events.ListenFatalError:
		b.broadcast("alert", map[string]any{
			"alertType":     "LISTEN_FATAL_ERROR",
			"providerEpoch": b.providerEpoch,
		})
		withSafeError(b.log.Error(), evt.Error).Msg("Fatal listen error")
	case *events.ListenTemporaryError:
		withSafeError(b.log.Warn(), evt.Error).Msg("Temporary listen error")
	default:
		b.log.Debug().Msg("Unhandled event")
	}
}

func (b *Bridge) generationIsCurrent(generation uint64) bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.sessionGeneration == generation
}

func (b *Bridge) snapshotConversationsAfter(d time.Duration, generation uint64) {
	time.Sleep(d)
	identity := b.captureProviderIdentity()
	if identity.generation != generation {
		return
	}
	convs, err := b.ListConversations(25, gmproto.ListConversationsRequest_INBOX)
	if err != nil {
		if b.generationIsCurrent(generation) {
			withSafeError(b.log.Warn(), err).Msg("Initial conversation snapshot failed")
		}
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.sessionGeneration != identity.generation ||
		b.cli != identity.client ||
		b.providerEpoch != identity.epoch {
		return
	}
	b.broadcast("ready", map[string]any{
		"sessionID":     "",
		"providerEpoch": identity.epoch,
		"conversations": convs,
		"synthetic":     true,
	})
	b.log.Info().Int("count", boundedLogCount(len(convs))).Msg("Initial conversation snapshot fanned out")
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
	delete(b.droppedEvents, id)
}

func (b *Bridge) closeAllSubscribers() {
	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	for id, ch := range b.subscribers {
		delete(b.subscribers, id)
		close(ch)
		delete(b.droppedEvents, id)
	}
}

// broadcast marshals one NDJSON line ({"kind":..., ...payload}) and pushes it to
// every subscriber non-blockingly, so the libgm callback never stalls. When a
// consumer's buffer is full the line is dropped for that consumer only. Drops are
// logged once when they start and once, with a count, when the consumer has worked
// its backlog down to half the buffer. The consumer itself is never closed or blocked.
func (b *Bridge) broadcast(kind string, payload any) {
	env := map[string]any{"kind": kind}
	if payload != nil {
		pb, err := json.Marshal(payload)
		if err != nil {
			withSafeError(b.log.Error(), err).
				Str("event_kind", reviewedEventKind(kind)).
				Msg("Failed to marshal event payload")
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
		withSafeError(b.log.Error(), err).
			Str("event_kind", reviewedEventKind(kind)).
			Msg("Failed to marshal event line")
		return
	}
	line = append(line, '\n')

	b.hubMu.Lock()
	defer b.hubMu.Unlock()
	for id, ch := range b.subscribers {
		select {
		case ch <- line:
			// Wait for half the buffer to be free, not just one slot. A consumer that only
			// just keeps up frees one slot at a time, and would otherwise start and end a
			// new episode (two warnings) for almost every dropped line.
			if dropped := b.droppedEvents[id]; dropped > 0 && len(ch) <= cap(ch)/2 {
				delete(b.droppedEvents, id)
				b.log.Warn().Int("count", boundedLogCount(dropped)).Msg("Slow /events consumer caught up after dropping events")
			}
		default:
			// Log once when a consumer starts falling behind, not once per dropped line.
			if b.droppedEvents[id] == 0 {
				b.log.Warn().Str("event_kind", reviewedEventKind(kind)).Msg("Dropping events for slow /events consumer")
			}
			b.droppedEvents[id]++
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

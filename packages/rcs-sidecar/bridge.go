// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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

// Start loads the session file (if present) and connects without re-pairing.
// A missing file is not an error — the bridge simply comes up unpaired.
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
		return fmt.Errorf("failed to load session: %w", err)
	}

	cli := libgm.NewClient(sess, nil, b.log)
	cli.SetEventHandler(b.handleEvent)

	b.mu.Lock()
	b.sess = sess
	b.cli = cli
	b.state = StatePaired
	if sess.Mobile != nil {
		b.phoneID = sess.Mobile.GetSourceID()
	}
	b.mu.Unlock()

	if err := cli.Connect(); err != nil {
		return fmt.Errorf("failed to connect with saved session: %w", err)
	}
	b.log.Info().Msg("Resumed saved session — connecting without re-pairing")
	go b.snapshotConversationsAfter(3 * time.Second)
	return nil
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
	cli := libgm.NewClient(sess, nil, b.log)
	cli.SetEventHandler(b.handleEvent)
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

	// Swap the cookies on the live AuthData (thread-safe via CookiesLock), then
	// reconnect so the fresh cookies are used for the token refresh + long-poll.
	sess.SetCookies(cookies)
	if err := cli.Reconnect(); err != nil {
		b.mu.Lock()
		b.lastError = "cookie reauth reconnect failed: " + err.Error()
		b.mu.Unlock()
		return false, fmt.Errorf("reconnect after cookie refresh failed: %w", err)
	}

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

func (b *Bridge) ListConversations(count int) ([]NormConversation, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	resp, err := cli.ListConversations(count, gmproto.ListConversationsRequest_INBOX)
	if err != nil {
		return nil, err
	}
	out := make([]NormConversation, 0, len(resp.GetConversations()))
	for _, c := range resp.GetConversations() {
		out = append(out, normalizeConversation(c))
	}
	return out, nil
}

// FetchMessages returns messages OLDEST->NEWEST plus the next cursor (for
// paging further back in history). `cursorID`/`cursorTS` come from a prior page.
func (b *Bridge) FetchMessages(convID string, count int64, cursorID string, cursorTS int64) ([]NormMessage, *gmproto.Cursor, error) {
	cli, err := b.client()
	if err != nil {
		return nil, nil, err
	}
	var cursor *gmproto.Cursor
	if cursorID != "" || cursorTS != 0 {
		cursor = &gmproto.Cursor{LastItemID: cursorID, LastItemTimestamp: cursorTS}
	}
	resp, err := cli.FetchMessages(convID, count, cursor)
	if err != nil {
		return nil, nil, err
	}
	msgs := resp.GetMessages()
	out := make([]NormMessage, 0, len(msgs))
	// libgm returns newest-first; reverse to oldest->newest.
	for i := len(msgs) - 1; i >= 0; i-- {
		out = append(out, normalizeMessage(msgs[i]))
	}
	return out, resp.GetCursor(), nil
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

// Send sends a plain text to an existing conversation.
func (b *Bridge) Send(convID, text, tmpID string) (*SendResult, error) {
	return b.sendWithInfo(convID, tmpID, func() []*gmproto.MessageInfo {
		return []*gmproto.MessageInfo{{
			Data: &gmproto.MessageInfo_MessageContent{
				MessageContent: &gmproto.MessageContent{Content: text},
			},
		}}
	})
}

// SendMedia uploads bytes then sends them (optionally with a caption) to a
// conversation. Mirrors the mautrix connector's media path
// (connector/handlematrix.go: UploadMedia -> MessageInfo_MediaContent, caption
// appended as a second MessageInfo_MessageContent).
func (b *Bridge) SendMedia(convID, text, fileName, mime string, data []byte, tmpID string) (*SendResult, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	media, err := cli.UploadMedia(data, fileName, mime)
	if err != nil {
		return nil, fmt.Errorf("failed to upload media: %w", err)
	}
	return b.sendWithInfo(convID, tmpID, func() []*gmproto.MessageInfo {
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
}

func (b *Bridge) sendWithInfo(convID, tmpID string, buildInfo func() []*gmproto.MessageInfo) (*SendResult, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	conv, err := cli.GetConversation(convID)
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
	resp, err := cli.SendMessage(req)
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
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	resp, err := cli.GetOrCreateConversation(&gmproto.GetOrCreateConversationRequest{
		Numbers: []*gmproto.ContactNumber{{
			MysteriousInt: 2,
			Number:        address,
			Number2:       address,
		}},
	})
	if err != nil {
		return nil, err
	}
	conv := resp.GetConversation()
	if conv == nil || conv.GetConversationID() == "" {
		return nil, fmt.Errorf("no conversation returned (status: %s)", resp.GetStatus())
	}
	nc := normalizeConversation(conv)
	return &nc, nil
}

// DownloadMedia fetches and decrypts one attachment's bytes. `key` is the
// std-base64 DecryptionKey exposed in the attachment JSON.
func (b *Bridge) DownloadMedia(mediaID string, key []byte) ([]byte, error) {
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
	return cli.DownloadMedia(mediaID, key)
}

// MarkRead marks a conversation read up to messageID (libgm
// Client.MarkRead(conversationID, messageID) — verified methods.go). libgm
// requires a concrete messageID; when the caller omits it we look up the
// conversation's latest message ID (mirrors the connector's read-receipt path,
// which resolves the last message before marking read).
func (b *Bridge) MarkRead(convID, messageID string) error {
	cli, err := b.client()
	if err != nil {
		return err
	}
	if messageID == "" {
		conv, err := cli.GetConversation(convID)
		if err != nil {
			return fmt.Errorf("failed to look up conversation for mark-read: %w", err)
		}
		messageID = conv.GetLatestMessageID()
		if messageID == "" {
			return errors.New("conversation has no latest message to mark read")
		}
	}
	return cli.MarkRead(convID, messageID)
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
	cli, err := b.client()
	if err != nil {
		return err
	}
	if !typing {
		// No stop-typing capability in libgm; treat as a successful no-op.
		return nil
	}
	conv, err := cli.GetConversation(convID)
	if err != nil {
		return fmt.Errorf("failed to look up conversation for typing: %w", err)
	}
	return cli.SetTyping(convID, conv.GetSimCard().GetSIMData().GetSIMPayload())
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
	cli, err := b.client()
	if err != nil {
		return nil, err
	}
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

	req := &gmproto.SendReactionRequest{
		MessageID:    messageID,
		ReactionData: gmproto.MakeReactionData(emoji),
		Action:       act,
	}
	// The connector attaches the SIM for add/switch but not for remove.
	if act != gmproto.SendReactionRequest_REMOVE {
		conv, err := cli.GetConversation(convID)
		if err != nil {
			return nil, fmt.Errorf("failed to look up conversation for reaction: %w", err)
		}
		req.SIMPayload = conv.GetSimCard().GetSIMData().GetSIMPayload()
	}

	resp, err := cli.SendReaction(req)
	if err != nil {
		return nil, err
	}
	return &ReactionResult{Ok: resp.GetSuccess(), Success: resp.GetSuccess()}, nil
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
	convs, err := b.ListConversations(25)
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

// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

const heartbeatInterval = 20 * time.Second

// Server is the loopback-only HTTP surface over the Bridge.
type Server struct {
	bridge *Bridge
	secret string
	log    zerolog.Logger
}

func NewServer(bridge *Bridge, secret string, log zerolog.Logger) *Server {
	return &Server{bridge: bridge, secret: secret, log: log}
}

// Handler builds the mux. Every route is wrapped in auth + panic-recovery.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("POST /pair/start", s.handlePairStart)
	mux.HandleFunc("GET /pair/status", s.handlePairStatus)
	mux.HandleFunc("POST /unpair", s.handleUnpair)
	mux.HandleFunc("POST /reauth-cookies", s.handleReauthCookies)
	mux.HandleFunc("GET /status", s.handleStatus)
	mux.HandleFunc("GET /session", s.handleSession)
	mux.HandleFunc("GET /conversations", s.handleConversations)
	mux.HandleFunc("POST /conversations", s.handleCreateConversation)
	mux.HandleFunc("GET /conversations/{id}/messages", s.handleMessages)
	mux.HandleFunc("POST /send", s.handleSend)
	mux.HandleFunc("POST /send-media", s.handleSendMedia)
	mux.HandleFunc("POST /send-reaction", s.handleSendReaction)
	mux.HandleFunc("POST /mark-read", s.handleMarkRead)
	mux.HandleFunc("POST /typing", s.handleTyping)
	mux.HandleFunc("GET /media/{mediaID}", s.handleMedia)
	mux.HandleFunc("GET /events", s.handleEvents)

	return s.recoverMW(s.authMW(mux))
}

// ---- middleware ----

func (s *Server) authMW(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const prefix = "Bearer "
		h := r.Header.Get("Authorization")
		if !strings.HasPrefix(h, prefix) ||
			subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(h, prefix)), []byte(s.secret)) != 1 {
			writeErr(w, http.StatusUnauthorized, "missing or invalid bearer token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) recoverMW(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				s.log.Error().Interface("panic", rec).Str("path", r.URL.Path).Msg("Recovered panic in handler")
				writeErr(w, http.StatusInternalServerError, "internal error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// ---- handlers ----

func (s *Server) handlePairStart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Cookies string `json:"cookies"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.Cookies) == "" {
		writeErr(w, http.StatusBadRequest, "cookies field is required")
		return
	}
	cookies, missing, err := parseCookies(body.Cookies)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "could not parse cookies: "+err.Error())
		return
	}
	if len(missing) > 0 {
		s.log.Warn().Strs("missing", missing).Msg("Some required cookies missing; pairing may fail")
	}
	if err := s.bridge.StartPairing(cookies); err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, s.bridge.PairStatus())
}

func (s *Server) handlePairStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.bridge.PairStatus())
}

func (s *Server) handleUnpair(w http.ResponseWriter, r *http.Request) {
	if err := s.bridge.Unpair(); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleReauthCookies refreshes an already-paired session's Google cookies
// without re-pairing (see Bridge.ReauthCookies). Body is the same
// `{"cookies":"<raw header OR copy-as-cURL>"}` shape as /pair/start; the cookie
// VALUES are never logged. Rejects with 409 when unpaired (that's /pair/start's
// job) and 502 when the reconnect itself fails.
func (s *Server) handleReauthCookies(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Cookies string `json:"cookies"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.Cookies) == "" {
		writeErr(w, http.StatusBadRequest, "cookies field is required")
		return
	}
	cookies, missing, err := parseCookies(body.Cookies)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "could not parse cookies: "+err.Error())
		return
	}
	if len(missing) > 0 {
		s.log.Warn().Strs("missing", missing).Msg("Some required cookies missing; reauth may fail")
	}
	connected, err := s.bridge.ReauthCookies(cookies)
	if err != nil {
		if errors.Is(err, errNotPaired) {
			writeErr(w, http.StatusConflict, err.Error())
			return
		}
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "connected": connected})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.bridge.Status())
}

// handleSession returns the raw AuthData blob so the parent can vault it.
// Gated by bearer + loopback (like every route). The blob is secret — never log.
func (s *Server) handleSession(w http.ResponseWriter, r *http.Request) {
	blob, err := s.bridge.SessionBytes()
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(blob)
}

func (s *Server) handleConversations(w http.ResponseWriter, r *http.Request) {
	count := queryInt(r, "count", 25)
	folder, ok := parseFolder(r.URL.Query().Get("folder"))
	if !ok {
		writeErr(w, http.StatusBadRequest, "folder must be one of: inbox, archive, spam_blocked")
		return
	}
	convs, err := s.bridge.ListConversations(count, folder)
	if err != nil {
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, convs)
}

// parseFolder maps the optional `?folder=` query param onto libgm's folder enum.
// Absent/empty means INBOX, which is exactly today's hard-coded behaviour — so an old
// bbd talking to a new sidecar sees no change at all.
//
// An UNRECOGNISED value is REJECTED rather than silently defaulted: quietly serving the
// inbox for `?folder=archive` typo'd as `?folder=archived` would look like "the archive
// is empty", which is precisely the kind of false-negative this whole phase exists to
// stop. gmproto also has UNKNOWN(0), deliberately not exposed — it is not a folder.
func parseFolder(raw string) (gmproto.ListConversationsRequest_Folder, bool) {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "", "INBOX":
		return gmproto.ListConversationsRequest_INBOX, true
	case "ARCHIVE":
		return gmproto.ListConversationsRequest_ARCHIVE, true
	case "SPAM_BLOCKED", "SPAM":
		return gmproto.ListConversationsRequest_SPAM_BLOCKED, true
	default:
		return gmproto.ListConversationsRequest_INBOX, false
	}
}

func (s *Server) handleCreateConversation(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Address string `json:"address"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if strings.TrimSpace(body.Address) == "" {
		writeErr(w, http.StatusBadRequest, "address field is required")
		return
	}
	conv, err := s.bridge.GetOrCreateConversation(body.Address)
	if err != nil {
		s.log.Warn().Err(err).Msg("RCS create-conversation failed")
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, conv)
}

func (s *Server) handleMessages(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if convID == "" {
		writeErr(w, http.StatusBadRequest, "conversation id is required")
		return
	}
	count := int64(queryInt(r, "count", 50))
	// cursor is opaque "lastItemID:lastItemTimestamp" (both from a prior page).
	var cursorID string
	var cursorTS int64
	if cur := r.URL.Query().Get("cursor"); cur != "" {
		id, ts := parseCursor(cur)
		cursorID, cursorTS = id, ts
	}
	msgs, next, total, err := s.bridge.FetchMessages(convID, count, cursorID, cursorTS)
	if err != nil {
		writeBridgeErr(w, err)
		return
	}
	resp := map[string]any{"messages": msgs}
	// Diagnostic only — see FetchMessages. `stored < totalMessages` is EXPECTED, because the
	// phone counts message types this bridge deliberately drops.
	if total > 0 {
		resp["totalMessages"] = total
	}
	if next != nil && (next.GetLastItemID() != "" || next.GetLastItemTimestamp() != 0) {
		resp["cursor"] = encodeCursor(next.GetLastItemID(), next.GetLastItemTimestamp())
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSend(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversationID"`
		Text           string `json:"text"`
		TmpID          string `json:"tmpID"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.ConversationID == "" {
		writeErr(w, http.StatusBadRequest, "conversationID is required")
		return
	}
	if body.Text == "" {
		writeErr(w, http.StatusBadRequest, "text is required")
		return
	}
	res, err := s.bridge.Send(body.ConversationID, body.Text, body.TmpID)
	if err != nil {
		s.log.Warn().Err(err).Str("conversationID", body.ConversationID).Int("textLen", len(body.Text)).Msg("RCS send failed")
		writeBridgeErr(w, err)
		return
	}
	s.log.Debug().Str("conversationID", body.ConversationID).Str("status", res.Status).Str("type", res.Type).Msg("RCS send accepted")
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSendMedia(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversationID"`
		Text           string `json:"text"`
		FileName       string `json:"fileName"`
		MimeType       string `json:"mimeType"`
		DataBase64     string `json:"dataBase64"`
		TmpID          string `json:"tmpID"`
	}
	// 160 MiB: covers Google's ~100 MB raw media limit after base64 inflation (~133 MB) +
	// JSON overhead. Scoped to THIS route — every other route keeps the 64 MiB default.
	if err := decodeJSONLimit(r, &body, 160<<20); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.ConversationID == "" {
		writeErr(w, http.StatusBadRequest, "conversationID is required")
		return
	}
	if body.DataBase64 == "" || body.MimeType == "" {
		writeErr(w, http.StatusBadRequest, "dataBase64 and mimeType are required")
		return
	}
	data, err := base64.StdEncoding.DecodeString(body.DataBase64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "dataBase64 is not valid base64")
		return
	}
	fileName := body.FileName
	if fileName == "" {
		fileName = "attachment"
	}
	res, err := s.bridge.SendMedia(body.ConversationID, body.Text, fileName, body.MimeType, data, body.TmpID)
	if err != nil {
		s.log.Warn().Err(err).Str("conversationID", body.ConversationID).Str("mimeType", body.MimeType).Int("bytes", len(data)).Msg("RCS send-media failed")
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSendReaction(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversationID"`
		MessageID      string `json:"messageID"`
		Emoji          string `json:"emoji"`
		Action         string `json:"action"` // "add" (default) | "remove" | "switch"
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.ConversationID == "" {
		writeErr(w, http.StatusBadRequest, "conversationID is required")
		return
	}
	if body.MessageID == "" {
		writeErr(w, http.StatusBadRequest, "messageID is required")
		return
	}
	if body.Emoji == "" {
		writeErr(w, http.StatusBadRequest, "emoji is required")
		return
	}
	res, err := s.bridge.SendReaction(body.ConversationID, body.MessageID, body.Emoji, body.Action)
	if err != nil {
		s.log.Warn().Err(err).Str("conversationID", body.ConversationID).Str("messageID", body.MessageID).Str("action", body.Action).Msg("RCS send-reaction failed")
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversationID"`
		MessageID      string `json:"messageID"` // optional; defaults to the conversation's latest message
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.ConversationID == "" {
		writeErr(w, http.StatusBadRequest, "conversationID is required")
		return
	}
	if err := s.bridge.MarkRead(body.ConversationID, body.MessageID); err != nil {
		s.log.Warn().Err(err).Str("conversationID", body.ConversationID).Msg("RCS mark-read failed")
		writeBridgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleTyping(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConversationID string `json:"conversationID"`
		Typing         *bool  `json:"typing"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if body.ConversationID == "" {
		writeErr(w, http.StatusBadRequest, "conversationID is required")
		return
	}
	if body.Typing == nil {
		writeErr(w, http.StatusBadRequest, "typing (bool) is required")
		return
	}
	if err := s.bridge.SetTyping(body.ConversationID, *body.Typing); err != nil {
		writeBridgeErr(w, err)
		return
	}
	// NOTE: typing:false is a no-op (libgm has no stop-typing wire message).
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMedia(w http.ResponseWriter, r *http.Request) {
	mediaID := r.PathValue("mediaID")
	if mediaID == "" {
		writeErr(w, http.StatusBadRequest, "mediaID is required")
		return
	}
	keyB64 := r.URL.Query().Get("key")
	if keyB64 == "" {
		writeErr(w, http.StatusBadRequest, "key query param (std-base64 decryption key) is required")
		return
	}
	key, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil {
		// tolerate url-safe base64 too
		key, err = base64.URLEncoding.DecodeString(keyB64)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "key is not valid base64")
			return
		}
	}
	data, err := s.bridge.DownloadMedia(mediaID, key)
	if err != nil {
		writeBridgeErr(w, err)
		return
	}
	ct := r.URL.Query().Get("mime")
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// handleEvents is the long-lived NDJSON stream. Emits one line per event plus a
// heartbeat every ~20s. Ends when the client disconnects (request context done).
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	id, ch := s.bridge.Subscribe()
	defer s.bridge.Unsubscribe(id)

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	// Prime the stream with an immediate heartbeat so the parent confirms liveness.
	s.bridge.heartbeat()

	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	ctx := r.Context()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.bridge.heartbeat()
		case line, open := <-ch:
			if !open {
				return
			}
			if _, err := w.Write(line); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// ---- helpers ----

func decodeJSON(r *http.Request, dst any) error {
	return decodeJSONLimit(r, dst, 64<<20) // 64 MiB — plenty for every non-media route
}

// decodeJSONLimit is decodeJSON with a caller-chosen body cap. /send-media needs a
// bigger one: Google's RCS media limit is ~100 MB RAW, which base64-inflates to
// ~133 MB plus JSON overhead — under the shared 64 MiB cap the real ceiling was a
// silent ~48 MB, failing bigger media with an opaque "invalid JSON body" 400.
func decodeJSONLimit(r *http.Request, dst any, limit int64) error {
	if r.Body == nil {
		return errors.New("empty body")
	}
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, limit))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// statusForBridgeErr maps a bridge failure to an HTTP status that says what actually went wrong.
//
// Every handler used to answer a blanket 502, which collapsed three very different conditions
// into one indistinguishable response: an upstream timeout (retry me), rejected credentials (do
// NOT retry — a human must re-auth), and "not paired yet" (a setup state, not a failure). The
// daemon could not make a retry decision from that, so it made none.
//
//	504 — our RPC budget expired waiting on Google. Transient; the caller may retry.
//	401 — Google rejected the credentials and an automatic refresh could not fix it.
//	409 — the bridge is not paired; retrying cannot help until someone pairs it.
//	502 — anything else upstream.
func statusForBridgeErr(err error) int {
	switch {
	case errors.Is(err, errRPCTimeout):
		return http.StatusGatewayTimeout
	case errors.Is(err, errNotPaired):
		return http.StatusConflict
	case isAuthError(err):
		return http.StatusUnauthorized
	default:
		return http.StatusBadGateway
	}
}

// writeBridgeErr is writeErr with the status derived from the error.
func writeBridgeErr(w http.ResponseWriter, err error) {
	writeErr(w, statusForBridgeErr(err), err.Error())
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func queryInt(r *http.Request, key string, def int) int {
	if v := r.URL.Query().Get(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

// cursor is encoded as base64("lastItemID\x1flastItemTimestamp").
func encodeCursor(id string, ts int64) string {
	raw := id + "\x1f" + strconv.FormatInt(ts, 10)
	return base64.URLEncoding.EncodeToString([]byte(raw))
}

func parseCursor(cur string) (id string, ts int64) {
	raw, err := base64.URLEncoding.DecodeString(cur)
	if err != nil {
		return "", 0
	}
	parts := strings.SplitN(string(raw), "\x1f", 2)
	id = parts[0]
	if len(parts) == 2 {
		ts, _ = strconv.ParseInt(parts[1], 10, 64)
	}
	return id, ts
}

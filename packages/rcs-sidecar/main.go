// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gator-rcs is the production RCS/SMS/MMS bridge sidecar for the Gator
// (BlueBubbles) server. It embeds go.mau.fi/mautrix-gmessages (libgm), the
// reverse-engineered "Messages for Web" protocol library, to pair with Google
// Messages on an Android phone as a companion device and expose a loopback-only
// HTTP API (pairing, conversations, messages, send, media, and an NDJSON event
// stream) for the Node server to consume over arm's-length IPC.
//
// AGPL NOTICE: because it links libgm, this binary is a combined AGPL-3.0-or-later work
// (see the LICENSE file next to this source). It is a SEPARATE PROGRAM from the
// Node server / RN app — it shares no code with them and communicates only over
// HTTP. Keep it that way: never import this package into the Node/TS codebase,
// and keep the IPC boundary at HTTP so the AGPL obligation does not spread to
// the rest of the project.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/rs/zerolog"
)

// Environment contract (supplied by the parent supervisor — Prompt 3 / bbd):
//
//	BBD_RCS_PORT         listen port on 127.0.0.1 (required). bbd always passes its fixed
//	                     port (8099); 0 lets the OS pick a port, for tests and manual runs only.
//	BBD_RCS_SECRET       bearer token required on EVERY request (required). bbd makes a new
//	                     one for every child it starts.
//	BBD_RCS_SESSION_FILE path to the AuthData JSON session (required; may not
//	                     exist yet, in which case the bridge boots unpaired)
//	BBD_RCS_LOG_LEVEL    zerolog level: trace|debug|info|warn|error (default info)
//	BBD_RCS_PING_MINUTES libgm liveness-ping cadence in minutes (optional; libgm's own
//	                     default of 1 applies when absent/invalid). Must be 1..239 —
//	                     libgm silently ignores anything outside [1min, 4h).
//	BBD_RCS_PARENT_LIFETIME stdin-eof opts into exiting when the supervisor's stdin
//	                     pipe closes; absent/other values leave standalone use unchanged.
//
// Once the listener is bound, and before the Google session starts, gator-rcs prints exactly one
// line on stdout: GATOR_RCS_LISTENING_PORT=<port>. See listeningPortReportPrefix.
const (
	envPort           = "BBD_RCS_PORT"
	envSecret         = "BBD_RCS_SECRET"
	envSessionFile    = "BBD_RCS_SESSION_FILE"
	envLogLevel       = "BBD_RCS_LOG_LEVEL"
	envPingMinutes    = "BBD_RCS_PING_MINUTES"
	envParentLifetime = "BBD_RCS_PARENT_LIFETIME"
	parentLossTimeout = 3 * time.Second
)

// listeningPortReportPrefix starts the one line gator-rcs prints on stdout once its listener is
// bound. bbd reads that line from this child's own stdout pipe and sends nothing (no bearer, no
// cookies) until it does, so a program that grabbed the port first is never contacted: this child
// fails to bind, prints no line, and exits.
const listeningPortReportPrefix = "GATOR_RCS_LISTENING_PORT="

// listenLoopback binds 127.0.0.1:port, then writes one line to report naming the port it really
// holds. It writes nothing when the bind fails. The line goes out in a single small write, and a
// pipe delivers a small write whole, so bbd never has to join two pieces of it.
func listenLoopback(port string, report io.Writer) (net.Listener, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		return nil, err
	}
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return nil, errors.New("loopback listener has no TCP address")
	}
	if _, err := fmt.Fprintf(report, "%s%d\n", listeningPortReportPrefix, addr.Port); err != nil {
		_ = ln.Close()
		return nil, err
	}
	return ln, nil
}

// watchParentLifetime does nothing unless the supervisor explicitly owns stdin as a lifetime
// pipe. EOF and read failure both mean that ownership is gone. The independent timer starts
// before cleanup, so a stuck startup, handler join, or bridge shutdown cannot leave an orphan.
func watchParentLifetime(mode string, parent io.Reader, timeout time.Duration, cleanup func(), exit func(int)) {
	if mode != "stdin-eof" {
		return
	}
	go func() {
		_, _ = io.Copy(io.Discard, parent)
		var exitOnce sync.Once
		finish := func(code int) { exitOnce.Do(func() { exit(code) }) }
		timer := time.AfterFunc(timeout, func() { finish(1) })
		cleanup()
		timer.Stop()
		finish(0)
	}()
}

// shutdownAdmissionHandler closes application admission before http.Server shutdown and exposes
// an exact join for every handler that crossed that boundary. The server's own connection drain is
// still useful, but its context deadline alone cannot prove a non-context-aware handler returned.
type shutdownAdmissionHandler struct {
	next        http.Handler
	mu          sync.Mutex
	accepting   bool
	active      int
	drained     chan struct{}
	drainClosed bool
}

func newShutdownAdmissionHandler(next http.Handler) *shutdownAdmissionHandler {
	return &shutdownAdmissionHandler{
		next:      next,
		accepting: true,
		drained:   make(chan struct{}),
	}
}

func (h *shutdownAdmissionHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	if !h.accepting {
		h.mu.Unlock()
		writeErr(w, http.StatusServiceUnavailable, "server is shutting down")
		return
	}
	h.active++
	h.mu.Unlock()

	defer h.release()
	h.next.ServeHTTP(w, r)
}

func (h *shutdownAdmissionHandler) closeAdmission() <-chan struct{} {
	h.mu.Lock()
	h.accepting = false
	if h.active == 0 && !h.drainClosed {
		h.drainClosed = true
		close(h.drained)
	}
	drained := h.drained
	h.mu.Unlock()
	return drained
}

func (h *shutdownAdmissionHandler) release() {
	h.mu.Lock()
	if h.active <= 0 {
		h.mu.Unlock()
		panic("RCS HTTP shutdown handler count underflow")
	}
	h.active--
	if !h.accepting && h.active == 0 && !h.drainClosed {
		h.drainClosed = true
		close(h.drained)
	}
	h.mu.Unlock()
}

func main() {
	log := newLogger(os.Getenv(envLogLevel))

	port := os.Getenv(envPort)
	secret := os.Getenv(envSecret)
	sessionFile := os.Getenv(envSessionFile)

	if port == "" || secret == "" || sessionFile == "" {
		log.Fatal().
			Bool("has_port", port != "").
			Bool("has_secret", secret != "").
			Bool("has_session_file", sessionFile != "").
			Msg("Required sidecar configuration is missing")
	}
	bridge := NewBridge(log, sessionFile)

	// bbd has exported BBD_RCS_PING_MINUTES (config `rcsPingMinutes`, default 20) since the
	// sidecar was written, but nothing here ever read it — so libgm kept its 60s default and
	// the setting was inert: 1,440 phone round-trips a day instead of 72. Applied BEFORE
	// bridge.Start(), which is where the client gets built.
	if raw := os.Getenv(envPingMinutes); raw != "" {
		minutes, ok := parsePingMinutes(raw)
		if !ok {
			log.Warn().Msg("Invalid liveness-ping cadence ignored; expected whole minutes in 1..239")
		} else if !bridge.SetPingInterval(time.Duration(minutes) * time.Minute) {
			log.Warn().Msg("Invalid liveness-ping cadence ignored; expected whole minutes in 1..239")
		} else {
			log.Info().Int("minutes", minutes).Msg("libgm liveness-ping cadence set from the environment")
		}
	}

	srv := NewServer(bridge, secret, log)

	// BIND BEFORE CONNECTING — order is load-bearing, not stylistic.
	//
	// The HTTP surface is the ONLY channel through which this process can be repaired
	// (POST /reauth-cookies, POST /pair/start). If anything about the Google session is
	// wrong, the repair route has to already exist. Binding after bridge.Start() meant an
	// expired credential killed the process before the socket opened, so the repair channel
	// never came into being — the four-day outage of 2026-07-23. Bridge.Start() no longer
	// returns an error for a credential problem either (see its doc comment); this ordering
	// is the second, independent guarantee.
	//
	// Loopback bind is enforced by the LISTEN ADDRESS, not just a per-request check:
	// nothing off-host can reach the socket. listenLoopback also prints the port line bbd waits
	// for (see listeningPortReportPrefix). Like the bind, it happens before bridge.Start(), so
	// bbd can reach the repair routes while the Google session is still starting.
	ln, err := listenLoopback(port, os.Stdout)
	if err != nil {
		withSafeError(log.Fatal(), err).Msg("Failed to bind loopback listener")
	}
	requestRoot, cancelRequests := context.WithCancel(context.Background())

	handler := newShutdownAdmissionHandler(srv.Handler())
	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		BaseContext: func(net.Listener) context.Context {
			return requestRoot
		},
		// No global write timeout: GET /events is a long-lived stream.
	}
	httpSrv.RegisterOnShutdown(cancelRequests)

	// Arm before bridge.Start(), which can wait on Google or session work. Retain the listener
	// as a cross-process fence until bridge teardown finishes: a replacement must not bind and
	// open the same session while this child is still saving it. The independent exit deadline
	// bounds that fence if any drain hangs. No parent-loss logging into the dead parent pipes.
	watchParentLifetime(os.Getenv(envParentLifetime), os.Stdin, parentLossTimeout, func() {
		zerolog.SetGlobalLevel(zerolog.Disabled)
		handlersDrained := handler.closeAdmission()
		cancelRequests()
		<-handlersDrained
		bridge.Shutdown()
		_ = httpSrv.Close()
		_ = ln.Close()
	}, os.Exit)

	serveErr := make(chan error, 1)
	go func() {
		log.Info().Msg("gator-rcs listening (loopback only)")
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	// Now resume the session. A failure here is a RUNTIME state the HTTP surface reports
	// and can repair — never a reason to exit.
	if err := bridge.Start(); err != nil {
		withSafeError(log.Error(), err).
			Msg("Bridge startup reported an error — staying up so it can be repaired over HTTP")
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-serveErr:
		withSafeError(log.Error(), err).Msg("HTTP server error")
	case s := <-sig:
		log.Info().Str("signal", reviewedSignal(s)).Msg("Shutting down")
	}

	// Shutdown first closes listener admission, then its registered hook revokes every request
	// context so the long-lived /events stream leaves instead of consuming the HTTP drain budget.
	// The application gate closes before both steps, and its exact join keeps the bridge alive if a
	// non-context-aware handler survives the server's finite connection deadline.
	handlersDrained := handler.closeAdmission()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		withSafeError(log.Warn(), err).Msg("HTTP shutdown returned an error")
		if closeErr := httpSrv.Close(); closeErr != nil && !errors.Is(closeErr, http.ErrServerClosed) {
			withSafeError(log.Warn(), closeErr).Msg("Forced HTTP connection close returned an error")
		}
	}
	<-handlersDrained
	bridge.Shutdown()
	log.Info().Msg("Bye")
}

// parsePingMinutes validates the raw environment value before it can be
// multiplied into a time.Duration. Large integers can overflow during that
// conversion and otherwise appear to be an in-range duration.
func parsePingMinutes(raw string) (int, bool) {
	minutes, err := strconv.Atoi(raw)
	if err != nil || minutes < 1 || minutes > 239 {
		return 0, false
	}
	return minutes, true
}

func newLogger(level string) zerolog.Logger {
	lvl := zerolog.InfoLevel
	if level != "" {
		if parsed, err := zerolog.ParseLevel(level); err == nil {
			lvl = parsed
		}
	}
	return zerolog.New(zerolog.NewConsoleWriter(func(w *zerolog.ConsoleWriter) {
		w.Out = os.Stdout
		w.TimeFormat = time.RFC3339
	})).Level(lvl).With().Timestamp().Str("component", "gator-rcs").Logger()
}

// withSafeError deliberately records only a closed error class. Error() text is
// frequently assembled from remote responses, file paths, or user-controlled
// values and must never cross the stdout/stderr logging boundary.
func withSafeError(event *zerolog.Event, err error) *zerolog.Event {
	return event.Str("error_class", safeErrorClass(err))
}

func safeErrorClass(err error) string {
	switch {
	case err == nil:
		return "none"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, errRPCTimeout):
		return "timeout"
	case errors.Is(err, net.ErrClosed):
		return "closed"
	case errors.Is(err, os.ErrNotExist):
		return "not_found"
	case errors.Is(err, os.ErrPermission):
		return "permission"
	case isAuthError(err):
		return "authentication"
	default:
		return "other"
	}
}

// boundedLogCount prevents attacker-controlled sizes from becoming unbounded
// observability cardinality while retaining useful coarse numeric diagnostics.
func boundedLogCount(value int) int {
	const maxLoggedCount = 1_000_000_000
	if value < 0 {
		return 0
	}
	if value > maxLoggedCount {
		return maxLoggedCount
	}
	return value
}

func reviewedSignal(signal os.Signal) string {
	switch signal {
	case os.Interrupt:
		return "interrupt"
	case syscall.SIGTERM:
		return "terminate"
	default:
		return "other"
	}
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gator-rcs is the production RCS/SMS/MMS bridge sidecar for the Gator
// (BlueBubbles) server. It embeds go.mau.fi/mautrix-gmessages (libgm), the
// reverse-engineered "Messages for Web" protocol library, to pair with Google
// Messages on an Android phone as a companion device and expose a loopback-only
// HTTP API (pairing, conversations, messages, send, media, and an NDJSON event
// stream) for the Node server to consume over arm's-length IPC.
//
// AGPL NOTICE: because it links libgm, this binary is a combined AGPL-3.0 work
// (see the LICENSE file next to this source). It is a SEPARATE PROGRAM from the
// Node server / RN app — it shares no code with them and communicates only over
// HTTP. Keep it that way: never import this package into the Node/TS codebase,
// and keep the IPC boundary at HTTP so the AGPL obligation does not spread to
// the rest of the project.
package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/rs/zerolog"
)

// Environment contract (supplied by the parent supervisor — Prompt 3 / bbd):
//
//	BBD_RCS_PORT         listen port on 127.0.0.1 (required)
//	BBD_RCS_SECRET       bearer token required on EVERY request (required)
//	BBD_RCS_SESSION_FILE path to the AuthData JSON session (required; may not
//	                     exist yet, in which case the bridge boots unpaired)
//	BBD_RCS_LOG_LEVEL    zerolog level: trace|debug|info|warn|error (default info)
//	BBD_RCS_PING_MINUTES libgm liveness-ping cadence in minutes (optional; libgm's own
//	                     default of 1 applies when absent/invalid). Must be 1..239 —
//	                     libgm silently ignores anything outside [1min, 4h).
const (
	envPort        = "BBD_RCS_PORT"
	envSecret      = "BBD_RCS_SECRET"
	envSessionFile = "BBD_RCS_SESSION_FILE"
	envLogLevel    = "BBD_RCS_LOG_LEVEL"
	envPingMinutes = "BBD_RCS_PING_MINUTES"
)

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
			Msgf("%s, %s, and %s are all required", envPort, envSecret, envSessionFile)
	}

	bridge := NewBridge(log, sessionFile)

	// bbd has exported BBD_RCS_PING_MINUTES (config `rcsPingMinutes`, default 20) since the
	// sidecar was written, but nothing here ever read it — so libgm kept its 60s default and
	// the setting was inert: 1,440 phone round-trips a day instead of 72. Applied BEFORE
	// bridge.Start(), which is where the client gets built.
	if raw := os.Getenv(envPingMinutes); raw != "" {
		minutes, err := strconv.Atoi(raw)
		if err != nil || !bridge.SetPingInterval(time.Duration(minutes)*time.Minute) {
			log.Warn().Str("value", raw).Msgf(
				"%s must be a whole number of minutes in 1..239 — ignoring it and keeping libgm's default cadence", envPingMinutes)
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
	// nothing off-host can reach the socket.
	addr := net.JoinHostPort("127.0.0.1", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal().Err(err).Str("addr", addr).Msg("Failed to bind loopback listener")
	}

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		// No global write timeout: GET /events is a long-lived stream.
	}

	serveErr := make(chan error, 1)
	go func() {
		log.Info().Str("addr", addr).Msg("gator-rcs listening (loopback only)")
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	// Now resume the session. A failure here is a RUNTIME state the HTTP surface reports
	// and can repair — never a reason to exit.
	if err := bridge.Start(); err != nil {
		log.Error().Err(err).Msg("Bridge startup reported an error — staying up so it can be repaired over HTTP")
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-serveErr:
		log.Error().Err(err).Msg("HTTP server error")
	case s := <-sig:
		log.Info().Str("signal", s.String()).Msg("Shutting down")
	}

	// Graceful shutdown: stop accepting, disconnect libgm, flush session, close
	// event subscribers.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		log.Warn().Err(err).Msg("HTTP shutdown returned an error")
	}
	bridge.Shutdown()
	log.Info().Msg("Bye")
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

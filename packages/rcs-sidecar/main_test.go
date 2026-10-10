// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

type failedParentReader struct{}

func (failedParentReader) Read([]byte) (int, error) {
	return 0, errors.New("parent pipe read failed")
}

func TestWatchParentLifetime(t *testing.T) {
	t.Run("disabled and unknown modes leave stdin alone", func(t *testing.T) {
		for _, mode := range []string{"", "other"} {
			watchParentLifetime(mode, nil, time.Millisecond,
				func() { t.Errorf("cleanup called for %q", mode) },
				func(int) { t.Errorf("exit called for %q", mode) })
		}
	})

	t.Run("live pipe stays alive and EOF allows cleanup", func(t *testing.T) {
		parent, supervisor := io.Pipe()
		defer parent.Close()
		defer supervisor.Close()
		cleaned := make(chan struct{})
		exited := make(chan int, 1)
		watchParentLifetime("stdin-eof", parent, time.Second,
			func() { close(cleaned) }, func(code int) { exited <- code })
		if _, err := supervisor.Write([]byte("ignored lifetime pipe data")); err != nil {
			t.Fatal(err)
		}
		select {
		case <-cleaned:
			t.Fatal("cleaned up while supervisor still owned the pipe")
		default:
		}
		if err := supervisor.Close(); err != nil {
			t.Fatal(err)
		}
		select {
		case code := <-exited:
			if code != 0 {
				t.Fatalf("successful cleanup exited with code %d", code)
			}
		case <-time.After(time.Second):
			t.Fatal("did not exit after parent EOF")
		}
	})

	for _, parent := range []struct {
		name string
		io.Reader
	}{
		{"EOF", strings.NewReader("")},
		{"read error", failedParentReader{}},
	} {
		t.Run(parent.name+" forces exit even when cleanup hangs", func(t *testing.T) {
			cleanupStarted := make(chan struct{})
			releaseCleanup := make(chan struct{})
			defer close(releaseCleanup)
			exited := make(chan int, 1)
			watchParentLifetime("stdin-eof", parent.Reader, 20*time.Millisecond, func() {
				close(cleanupStarted)
				<-releaseCleanup
			}, func(code int) { exited <- code })
			select {
			case <-cleanupStarted:
			case <-time.After(time.Second):
				t.Fatal("parent loss did not begin cleanup")
			}
			select {
			case code := <-exited:
				if code != 1 {
					t.Fatalf("hung cleanup exited with code %d", code)
				}
			case <-time.After(time.Second):
				t.Fatal("hung cleanup bypassed the finite parent-loss deadline")
			}
		})
	}
}

// bbd sends nothing to its child until the child reports, on its own stdout, the port it holds.
// The report must name the port really bound, and a child that could not bind (for example
// because another program holds the port) must say nothing at all.
func TestListenLoopbackReportsOnlyAPortItHolds(t *testing.T) {
	var report bytes.Buffer
	ln, err := listenLoopback("0", &report)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || addr.Port == 0 {
		t.Fatalf("listener address = %v, want a bound TCP port", ln.Addr())
	}
	p := addr.Port
	if got, want := report.String(), fmt.Sprintf("GATOR_RCS_LISTENING_PORT=%d\n", p); got != want {
		t.Fatalf("report = %q, want %q", got, want)
	}

	var other bytes.Buffer
	second, err := listenLoopback(strconv.Itoa(p), &other)
	if err == nil {
		second.Close()
		t.Fatal("a second listener bound a port that is already held")
	}
	if other.Len() != 0 {
		t.Fatalf("a failed bind reported %q, want nothing", other.String())
	}
}

func TestParsePingMinutes(t *testing.T) {
	tests := []struct {
		name        string
		raw         string
		wantMinutes int
		wantOK      bool
	}{
		{name: "minimum", raw: "1", wantMinutes: 1, wantOK: true},
		{name: "default", raw: "20", wantMinutes: 20, wantOK: true},
		{name: "maximum", raw: "239", wantMinutes: 239, wantOK: true},
		{name: "zero", raw: "0", wantOK: false},
		{name: "above maximum", raw: "240", wantOK: false},
		{name: "nonnumeric", raw: "twenty", wantOK: false},
		{name: "two to the fifty-third plus two", raw: "9007199254740994", wantOK: false},
		{name: "above maximum int64", raw: "9223372036854775808", wantOK: false},
		{name: "below minimum int64", raw: "-9223372036854775809", wantOK: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gotMinutes, gotOK := parsePingMinutes(tt.raw)
			if gotMinutes != tt.wantMinutes || gotOK != tt.wantOK {
				t.Fatalf("parsePingMinutes(%q) = (%d, %v), want (%d, %v)",
					tt.raw, gotMinutes, gotOK, tt.wantMinutes, tt.wantOK)
			}
		})
	}
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"golang.org/x/sys/unix"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func writeSessionTestFile(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func privateSessionTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

// publicSessionTestDir is a parent folder other users could read, which every session operation
// refuses. The bridge tests below use it to make a save or a delete fail.
func publicSessionTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func saveSessionTestJSON(t *testing.T, path string, src any) error {
	t.Helper()
	data, err := json.Marshal(src)
	if err != nil {
		t.Fatal(err)
	}
	return saveSecureSessionData(path, data)
}

func requireSessionFileMode(t *testing.T, path string, want uint32) unix.Stat_t {
	t.Helper()
	var stat unix.Stat_t
	if err := unix.Lstat(path, &stat); err != nil {
		t.Fatal(err)
	}
	if got := uint32(stat.Mode) & 0o7777; got != want {
		t.Fatalf("mode = %#o, want %#o", got, want)
	}
	return stat
}

func TestSecureSessionRequiresPrivateParent(t *testing.T) {
	t.Run("public folder", func(t *testing.T) {
		parent := publicSessionTestDir(t)
		path := filepath.Join(parent, "session.json")
		writeSessionTestFile(t, path, []byte(`{"ok":true}`), 0o600)
		var got map[string]bool
		if err := loadSecureSessionJSON(path, &got); !errors.Is(err, errUnsafeSessionParent) {
			t.Fatalf("load error = %v, want errUnsafeSessionParent", err)
		}
		if err := saveSessionTestJSON(t, path, map[string]bool{"ok": false}); !errors.Is(err, errUnsafeSessionParent) {
			t.Fatalf("save error = %v, want errUnsafeSessionParent", err)
		}
		if err := removeSecureSessionFile(path); !errors.Is(err, errUnsafeSessionParent) {
			t.Fatalf("remove error = %v, want errUnsafeSessionParent", err)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != `{"ok":true}` {
			t.Fatalf("session in a public folder changed: data=%q err=%v", data, err)
		}
		if info, err := os.Stat(parent); err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("rejected parent was changed: info=%v err=%v", info, err)
		}
	})

	t.Run("symlinked folder", func(t *testing.T) {
		root := privateSessionTestDir(t)
		if err := os.Mkdir(filepath.Join(root, "real"), 0o700); err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(root, "alias")
		if err := os.Symlink("real", alias); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(alias, "session.json")
		var got map[string]bool
		if err := loadSecureSessionJSON(path, &got); !errors.Is(err, errUnsafeSessionParent) {
			t.Fatalf("load error = %v, want errUnsafeSessionParent", err)
		}
		if err := saveSessionTestJSON(t, path, map[string]bool{"ok": true}); !errors.Is(err, errUnsafeSessionParent) {
			t.Fatalf("save error = %v, want errUnsafeSessionParent", err)
		}
		if _, err := os.Lstat(filepath.Join(root, "real", "session.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("save went through the symlinked folder: %v", err)
		}
	})
}

func TestSecureSessionSaveIsAtomicAndPrivate(t *testing.T) {
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	if err := saveSessionTestJSON(t, path, map[string]string{"secret": "first-canary"}); err != nil {
		t.Fatalf("first save: %v", err)
	}
	firstStat := requireSessionFileMode(t, path, 0o600)
	if firstStat.Mode&unix.S_IFMT != unix.S_IFREG {
		t.Fatalf("saved file is not a regular file: mode=%#o", firstStat.Mode)
	}

	if err := saveSessionTestJSON(t, path, map[string]string{"secret": "second-canary"}); err != nil {
		t.Fatalf("replacement save: %v", err)
	}
	secondStat := requireSessionFileMode(t, path, 0o600)
	if firstStat.Ino == secondStat.Ino {
		t.Fatal("replacement wrote into the old file instead of renaming a new one over it")
	}
	var loaded map[string]string
	if err := loadSecureSessionJSON(path, &loaded); err != nil {
		t.Fatal(err)
	}
	if loaded["secret"] != "second-canary" {
		t.Fatalf("loaded replacement = %v", loaded)
	}
	entries, err := os.ReadDir(parent)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "session.json" {
		t.Fatalf("temporary file left behind after save: %v", entries)
	}
}

func TestSecureSessionLoadRejectsTrailingDocuments(t *testing.T) {
	path := filepath.Join(privateSessionTestDir(t), "session.json")
	for name, data := range map[string]string{
		"second document":  `{"ok":true}{"extra":true}`,
		"trailing garbage": `{"ok":true} private-canary`,
	} {
		t.Run(name, func(t *testing.T) {
			writeSessionTestFile(t, path, []byte(data), 0o600)
			var got map[string]bool
			if err := loadSecureSessionJSON(path, &got); err == nil {
				t.Fatal("load accepted trailing content")
			}
		})
	}
	writeSessionTestFile(t, path, []byte(" \n\t{\"ok\":true}\r\n"), 0o600)
	var got map[string]bool
	if err := loadSecureSessionJSON(path, &got); err != nil || !got["ok"] {
		t.Fatalf("one document with whitespace rejected: got=%v err=%v", got, err)
	}
}

func TestSecureSessionDoesNotFollowASymlink(t *testing.T) {
	parent := privateSessionTestDir(t)
	outside := filepath.Join(parent, "outside.json")
	path := filepath.Join(parent, "session.json")
	original := []byte(`{"outside":"must-survive"}`)
	writeSessionTestFile(t, outside, original, 0o600)
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}

	var got map[string]any
	if err := loadSecureSessionJSON(path, &got); err == nil {
		t.Fatal("load followed a symlinked session file")
	}
	// A save replaces the link itself with a private regular file.
	if err := saveSessionTestJSON(t, path, map[string]string{"secret": "canary"}); err != nil {
		t.Fatalf("save over a symlink: %v", err)
	}
	if data, err := os.ReadFile(outside); err != nil || !bytes.Equal(data, original) {
		t.Fatalf("save wrote through the symlink: data=%q err=%v", data, err)
	}
	if stat := requireSessionFileMode(t, path, 0o600); stat.Mode&unix.S_IFMT != unix.S_IFREG {
		t.Fatalf("session path is not a regular file after the save: mode=%#o", stat.Mode)
	}

	// A remove deletes the link, never the file it points to.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}
	if err := removeSecureSessionFile(path); err != nil {
		t.Fatalf("remove a symlink: %v", err)
	}
	if data, err := os.ReadFile(outside); err != nil || !bytes.Equal(data, original) {
		t.Fatalf("remove deleted the symlink's target: data=%q err=%v", data, err)
	}
}

func TestSecureSessionMissingFile(t *testing.T) {
	path := filepath.Join(privateSessionTestDir(t), "session.json")
	var got map[string]any
	if err := loadSecureSessionJSON(path, &got); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("load of a missing file = %v, want an os.ErrNotExist error", err)
	}

	writeSessionTestFile(t, path, []byte(`{"remove":true}`), 0o600)
	if err := removeSecureSessionFile(path); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session still exists: %v", err)
	}
	if err := removeSecureSessionFile(path); err != nil {
		t.Fatalf("remove of a missing file: %v", err)
	}
	if err := removeSecureSessionFile(filepath.Join(filepath.Dir(path), "no-such-folder", "session.json")); err != nil {
		t.Fatalf("remove under a missing folder: %v", err)
	}
}

func TestBridgePairingSurfacesSessionSaveFailure(t *testing.T) {
	path := filepath.Join(publicSessionTestDir(t), "session.json")

	b := NewBridge(zerolog.Nop(), path)
	finished := make(chan struct{})
	b.pairFn = func(_ context.Context, cli *libgm.Client, _ func(string)) error {
		cli.AuthData.PairingID = uuid.MustParse("33333333-3333-4333-8333-333333333333")
		return nil
	}
	b.pairingFinishedFn = func() { close(finished) }
	if err := b.StartPairing(map[string]string{"SID": "private-cookie-canary"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("pair completion did not return")
	}
	status := b.PairStatus()
	if status.State != string(StateFailed) || status.LastError == "" {
		t.Fatalf("save failure was not surfaced in pair status: %+v", status)
	}
	if got := b.Status().ProviderEpoch; got != "" {
		t.Fatalf("failed durable pair published provider epoch %q", got)
	}
	if _, err := b.SessionBytes(); !errors.Is(err, errPairingSessionUncommitted) {
		t.Fatalf("uncommitted pair export error = %v, want %v", err, errPairingSessionUncommitted)
	}
	b.mu.RLock()
	pairRetained := b.sess != nil
	b.mu.RUnlock()
	if !pairRetained {
		t.Fatal("recoverable in-memory pair was discarded")
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the refused save still wrote a session file: %v", err)
	}
}

func TestBridgeSaveReturnsFilesystemFailure(t *testing.T) {
	path := filepath.Join(publicSessionTestDir(t), "session.json")

	b := NewBridge(zerolog.Nop(), path)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	b.mu.Lock()
	b.sess = sess
	b.sessionGeneration = 7
	b.mu.Unlock()
	if err := b.saveSession(); err == nil {
		t.Fatal("saveSession swallowed a refused save")
	}
	if saved, err := b.saveSessionForGeneration(7); err == nil || saved {
		t.Fatalf("generation save = (%v, %v), want (false, error)", saved, err)
	}
}

func TestBridgeSessionMarshallingSynchronizesCookieUpdates(t *testing.T) {
	path := filepath.Join(privateSessionTestDir(t), "session.json")
	b := NewBridge(zerolog.Nop(), path)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	sess.SetCookies(map[string]string{"SID": "initial-cookie"})
	b.mu.Lock()
	b.sess = sess
	b.mu.Unlock()

	start := make(chan struct{})
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 2_000; i++ {
			// This is the same lock/mutation shape used by libgm's
			// UpdateCookiesFromResponse method.
			sess.CookiesLock.Lock()
			sess.Cookies["ROTATING"] = strings.Repeat("x", i%32+1)
			sess.CookiesLock.Unlock()
		}
	}()
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 50; i++ {
			if err := b.saveSession(); err != nil {
				errs <- err
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		<-start
		for i := 0; i < 2_000; i++ {
			if _, err := b.SessionBytes(); err != nil {
				errs <- err
				return
			}
		}
	}()
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent session marshal failed: %v", err)
	}
	var loaded libgm.AuthData
	if err := loadSecureSessionJSON(path, &loaded); err != nil {
		t.Fatalf("saved cookie snapshot is invalid: %v", err)
	}
}

func TestAuthTokenRefreshSaveFailureIsAPIVisible(t *testing.T) {
	path := filepath.Join(publicSessionTestDir(t), "session.json")
	b := NewBridge(zerolog.Nop(), path)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	b.mu.Lock()
	b.sess = sess
	b.sessionGeneration = 19
	b.state = StatePaired
	b.mu.Unlock()

	b.handleEvent(19, &events.AuthTokenRefreshed{})
	deadline := time.Now().Add(time.Second)
	for {
		status := b.PairStatus()
		if status.LastError != "" {
			if status.State != string(StatePaired) {
				t.Fatalf("durability error changed live pair state: %+v", status)
			}
			break
		}
		if !time.Now().Before(deadline) {
			t.Fatal("background save failure was not exposed through pair status")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestBridgeUnpairPreservesPairedMemoryWhenDeletionFails(t *testing.T) {
	path := filepath.Join(publicSessionTestDir(t), "session.json")
	writeSessionTestFile(t, path, []byte(`{"session":true}`), 0o600)

	b := NewBridge(zerolog.Nop(), path)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	cli := b.newClient(sess, 41)
	pairCtx, cancel := context.WithCancel(context.Background())
	b.sessionGeneration = 41
	b.pairCancel = cancel
	b.lastCookies = map[string]string{"SID": "memory-cookie-canary"}
	lastReauth := time.Now()
	b.lastReauth = lastReauth
	b.mu.Lock()
	b.sess = sess
	b.cli = cli
	b.state = StatePaired
	b.emoji = "memory-emoji"
	b.lastError = "memory-error"
	b.phoneID = "memory-phone"
	b.providerEpoch = "gpe1_memory"
	b.browserActive = true
	b.phoneResponding = true
	b.lastPhoneResponse = lastReauth
	b.mu.Unlock()

	if err := b.Unpair(); err == nil {
		t.Fatal("Unpair succeeded although the session could not be deleted")
	}
	select {
	case <-pairCtx.Done():
		t.Fatal("failed Unpair canceled the live pairing/session context")
	default:
	}
	b.mu.RLock()
	if b.sess != sess || b.cli != cli || b.sessionGeneration != 41 || b.state != StatePaired ||
		b.emoji != "memory-emoji" || b.lastError != "memory-error" || b.phoneID != "memory-phone" ||
		b.providerEpoch != "gpe1_memory" ||
		!b.browserActive || !b.phoneResponding || !b.lastPhoneResponse.Equal(lastReauth) {
		t.Fatalf("failed Unpair mutated paired memory: state=%s generation=%d", b.state, b.sessionGeneration)
	}
	b.mu.RUnlock()
	if b.lastCookies["SID"] != "memory-cookie-canary" || !b.lastReauth.Equal(lastReauth) || b.pairCancel == nil {
		t.Fatal("failed Unpair cleared session lifecycle metadata")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("failed Unpair deleted the session file: %v", err)
	}
	cancel()
}

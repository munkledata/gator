// SPDX-License-Identifier: AGPL-3.0-or-later
//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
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

func TestSecureSessionPathRequiresAbsoluteCleanDirectPath(t *testing.T) {
	unclean := t.TempDir() + string(filepath.Separator) + "nested" + string(filepath.Separator) + ".." + string(filepath.Separator) + "session.json"
	for _, path := range []string{"", "session.json", unclean, string(filepath.Separator), filepath.Join(string(filepath.Separator), "session.json")} {
		if _, err := newSecureSessionFile(path); !errors.Is(err, errUnsafeSessionPath) {
			t.Errorf("newSecureSessionFile(%q) error = %v, want errUnsafeSessionPath", path, err)
		}
	}

	valid := filepath.Join(t.TempDir(), "session.json")
	parsed, err := newSecureSessionFile(valid)
	if err != nil {
		t.Fatalf("valid path rejected: %v", err)
	}
	if parsed.name != "session.json" || parsed.parent != filepath.Dir(valid) {
		t.Fatalf("unexpected parsed path: %+v", parsed)
	}
}

func TestSecureSessionStatRejectsDifferentOwner(t *testing.T) {
	stat := unix.Stat_t{
		Mode:  unix.S_IFREG | 0o600,
		Uid:   uint32(os.Geteuid()) + 1,
		Nlink: 1,
	}
	if _, err := inspectSessionStat(stat); !errors.Is(err, errUnsafeSessionFile) {
		t.Fatalf("different-owner stat error = %v, want errUnsafeSessionFile", err)
	}
}

func TestSecureSessionRejectsIntermediateAndParentSymlinks(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	deepDir := filepath.Join(realDir, "deep")
	if err := os.MkdirAll(deepDir, 0o700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "alias")
	if err := os.Symlink("real", alias); err != nil {
		t.Fatal(err)
	}

	for name, path := range map[string]string{
		"intermediate": filepath.Join(alias, "deep", "session.json"),
		"parent":       filepath.Join(alias, "session.json"),
	} {
		t.Run(name, func(t *testing.T) {
			var dst map[string]any
			if err := loadSecureSessionJSON(path, &dst); err == nil {
				t.Fatal("load followed a parent-path symlink")
			}
			if err := saveSecureSessionJSON(path, map[string]string{"secret": "canary"}); err == nil {
				t.Fatal("save followed a parent-path symlink")
			}
			if err := removeSecureSessionFile(path); err == nil {
				t.Fatal("remove followed a parent-path symlink")
			}
		})
	}
	if _, err := os.Stat(filepath.Join(deepDir, "session.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("symlink traversal changed the real target: %v", err)
	}
}

func TestVerifiedDarwinRootAliases(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("Darwin root aliases only")
	}
	rootFD, err := unix.Open("/", unix.O_RDONLY|unix.O_CLOEXEC|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(rootFD)
	for alias, want := range map[string]string{"var": "private/var", "tmp": "private/tmp", "etc": "private/etc"} {
		got, err := resolveVerifiedDarwinRootAlias(rootFD, []string{alias, "canary"})
		if err != nil {
			t.Fatalf("verify /%s: %v", alias, err)
		}
		if joined := strings.Join(got[:2], "/"); joined != want || got[2] != "canary" {
			t.Fatalf("/%s translated to %v, want %s/canary", alias, got, want)
		}
	}
}

func TestSecureSessionRequiresPrivateParentAndMigratesSafeLegacyFile(t *testing.T) {
	root := t.TempDir()
	parent := filepath.Join(root, "legacy")
	if err := os.Mkdir(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(parent, "session.json")
	writeSessionTestFile(t, path, []byte(`{"legacy":true}`), 0o644)
	var rejected map[string]bool
	if err := loadSecureSessionJSON(path, &rejected); !errors.Is(err, errUnsafeSessionParent) {
		t.Fatalf("public parent load error = %v, want errUnsafeSessionParent", err)
	}
	if info, err := os.Stat(parent); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o755 {
		t.Fatalf("rejected parent was mutated to %#o", info.Mode().Perm())
	}
	if err := os.Chmod(parent, 0o700); err != nil {
		t.Fatal(err)
	}

	var got map[string]bool
	if err := loadSecureSessionJSON(path, &got); err != nil {
		t.Fatalf("load legacy session: %v", err)
	}
	if !got["legacy"] {
		t.Fatalf("loaded data = %v", got)
	}
	stat := requireSessionFileMode(t, path, 0o600)
	if stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 {
		t.Fatalf("unexpected ownership/link count: uid=%d links=%d", stat.Uid, stat.Nlink)
	}
}

func TestSecureSessionSaveIsBoundedAtomicAndPrivate(t *testing.T) {
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	first := map[string]string{"secret": "first-canary"}
	if err := saveSecureSessionJSON(path, first); err != nil {
		t.Fatalf("first save: %v", err)
	}
	firstStat := requireSessionFileMode(t, path, 0o600)
	if firstStat.Mode&unix.S_IFMT != unix.S_IFREG || firstStat.Uid != uint32(os.Geteuid()) || firstStat.Nlink != 1 {
		t.Fatalf("saved file failed invariants: mode=%#o uid=%d links=%d", firstStat.Mode, firstStat.Uid, firstStat.Nlink)
	}

	second := map[string]string{"secret": "second-canary"}
	if err := saveSecureSessionJSON(path, second); err != nil {
		t.Fatalf("replacement save: %v", err)
	}
	secondStat := requireSessionFileMode(t, path, 0o600)
	if firstStat.Ino == secondStat.Ino {
		t.Fatal("replacement did not install a new temp-file inode")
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
		t.Fatalf("temporary file leaked after save: %v", entries)
	}

	exactLimit := strings.Repeat("a", maxSessionFileBytes-2) // JSON quotes add two bytes.
	if err := saveSecureSessionJSON(path, exactLimit); err != nil {
		t.Fatalf("exactly 1 MiB JSON should save: %v", err)
	}
	if err := saveSecureSessionJSON(path, exactLimit+"a"); err == nil {
		t.Fatal("oversized JSON save succeeded")
	}
}

func TestSecureSessionLoadRejectsOversizeAndTrailingDocuments(t *testing.T) {
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	writeSessionTestFile(t, path, bytes.Repeat([]byte(" "), maxSessionFileBytes+1), 0o600)
	var dst map[string]any
	if err := loadSecureSessionJSON(path, &dst); err == nil || !strings.Contains(err.Error(), "1 MiB") {
		t.Fatalf("oversize load error = %v", err)
	}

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

func TestSecureSessionRejectsSymlinkHardlinkAndFIFO(t *testing.T) {
	t.Run("symlink", func(t *testing.T) {
		parent := privateSessionTestDir(t)
		outside := filepath.Join(parent, "outside.json")
		path := filepath.Join(parent, "session.json")
		original := []byte(`{"outside":"must-survive"}`)
		writeSessionTestFile(t, outside, original, 0o600)
		if err := os.Symlink("outside.json", path); err != nil {
			t.Fatal(err)
		}
		assertUnsafeSessionOperations(t, path)
		if got, err := os.ReadFile(outside); err != nil || !bytes.Equal(got, original) {
			t.Fatalf("outside target changed: data=%q err=%v", got, err)
		}
		if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("symlink was removed/replaced: info=%v err=%v", info, err)
		}
	})

	t.Run("hardlink", func(t *testing.T) {
		parent := privateSessionTestDir(t)
		source := filepath.Join(parent, "source.json")
		path := filepath.Join(parent, "session.json")
		writeSessionTestFile(t, source, []byte(`{"source":"must-survive"}`), 0o644)
		if err := os.Link(source, path); err != nil {
			t.Fatal(err)
		}
		assertUnsafeSessionOperations(t, path)
		stat := requireSessionFileMode(t, source, 0o644)
		if stat.Nlink != 2 {
			t.Fatalf("hardlink count = %d, want 2", stat.Nlink)
		}
	})

	t.Run("fifo", func(t *testing.T) {
		parent := privateSessionTestDir(t)
		path := filepath.Join(parent, "session.json")
		if err := unix.Mkfifo(path, 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			var got map[string]any
			done <- loadSecureSessionJSON(path, &got)
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("load accepted FIFO")
			}
		case <-time.After(time.Second):
			t.Fatal("load blocked opening FIFO")
		}
		if err := saveSecureSessionJSON(path, map[string]bool{"bad": true}); err == nil {
			t.Fatal("save replaced FIFO")
		}
		if err := removeSecureSessionFile(path); err == nil {
			t.Fatal("remove deleted FIFO")
		}
		if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeNamedPipe == 0 {
			t.Fatalf("FIFO was removed/replaced: info=%v err=%v", info, err)
		}
	})

	t.Run("directory", func(t *testing.T) {
		parent := privateSessionTestDir(t)
		path := filepath.Join(parent, "session.json")
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
		assertUnsafeSessionOperations(t, path)
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			t.Fatalf("directory was removed/replaced: info=%v err=%v", info, err)
		}
	})
}

func assertUnsafeSessionOperations(t *testing.T, path string) {
	t.Helper()
	var got map[string]any
	if err := loadSecureSessionJSON(path, &got); err == nil {
		t.Fatal("load accepted unsafe session target")
	}
	if err := saveSecureSessionJSON(path, map[string]bool{"bad": true}); err == nil {
		t.Fatal("save replaced unsafe session target")
	}
	if err := removeSecureSessionFile(path); err == nil {
		t.Fatal("remove deleted unsafe session target")
	}
}

func TestSecureSessionRemoveIsValidatedAndIdempotent(t *testing.T) {
	path := filepath.Join(privateSessionTestDir(t), "session.json")
	writeSessionTestFile(t, path, []byte(`{"remove":true}`), 0o600)
	if err := removeSecureSessionFile(path); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session still exists: %v", err)
	}
	if err := removeSecureSessionFile(path); err != nil {
		t.Fatalf("idempotent remove: %v", err)
	}
}

func TestBridgePairingSurfacesSessionSaveFailure(t *testing.T) {
	parent := privateSessionTestDir(t)
	outside := filepath.Join(parent, "outside.json")
	path := filepath.Join(parent, "session.json")
	writeSessionTestFile(t, outside, []byte(`{"outside":true}`), 0o600)
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}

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
	if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("unsafe target changed: info=%v err=%v", info, err)
	}
}

func TestBridgeSaveReturnsFilesystemFailure(t *testing.T) {
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	outside := filepath.Join(parent, "outside.json")
	writeSessionTestFile(t, outside, []byte(`{"outside":true}`), 0o600)
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}

	b := NewBridge(zerolog.Nop(), path)
	sess := &libgm.AuthData{Browser: &gmproto.Device{}}
	b.mu.Lock()
	b.sess = sess
	b.sessionGeneration = 7
	b.mu.Unlock()
	if err := b.saveSession(); err == nil {
		t.Fatal("saveSession swallowed an unsafe-target error")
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
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	outside := filepath.Join(parent, "outside.json")
	writeSessionTestFile(t, outside, []byte(`{"outside":true}`), 0o600)
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}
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
	parent := privateSessionTestDir(t)
	path := filepath.Join(parent, "session.json")
	outside := filepath.Join(parent, "outside.json")
	writeSessionTestFile(t, outside, []byte(`{"outside":true}`), 0o600)
	if err := os.Symlink("outside.json", path); err != nil {
		t.Fatal(err)
	}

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
		t.Fatal("Unpair succeeded despite unsafe session target")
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
	if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("failed Unpair changed unsafe target: info=%v err=%v", info, err)
	}
	cancel()
}

// SPDX-License-Identifier: AGPL-3.0-or-later
//go:build darwin || linux

package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/sys/unix"
)

const maxSessionFileBytes = 1 << 20

var (
	errUnsafeSessionPath   = errors.New("session file path must be absolute, clean, and name one file")
	errUnsafeSessionParent = errors.New("session file parent must be a current-user-owned directory at mode 0700")
	errUnsafeSessionFile   = errors.New("session file must be a current-user-owned regular single-link file at mode 0600")
)

// secureSessionFile is a descriptor-relative boundary for the RCS credential.
// Every parent component is traversed from an open root descriptor with
// O_NOFOLLOW, and all target operations use *at syscalls with a bare filename.
type secureSessionFile struct {
	parent string
	name   string
}

type sessionFileIdentity struct {
	device uint64
	inode  uint64
}

func newSecureSessionFile(path string) (secureSessionFile, error) {
	if path == "" || strings.IndexByte(path, 0) >= 0 || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return secureSessionFile{}, errUnsafeSessionPath
	}
	parent := filepath.Dir(path)
	name := filepath.Base(path)
	if parent == path || parent == string(filepath.Separator) || name == "" || name == "." || name == ".." || name == string(filepath.Separator) {
		return secureSessionFile{}, errUnsafeSessionPath
	}
	return secureSessionFile{parent: parent, name: name}, nil
}

func (s secureSessionFile) openParent() (int, error) {
	fd, err := openSessionDirectoryNoSymlinks(s.parent)
	if err != nil {
		return -1, fmt.Errorf("open session file parent: %w", err)
	}

	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		_ = unix.Close(fd)
		return -1, fmt.Errorf("inspect session file parent: %w", err)
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR || stat.Uid != uint32(os.Geteuid()) || stat.Mode&0o7777 != 0o700 {
		_ = unix.Close(fd)
		return -1, errUnsafeSessionParent
	}
	return fd, nil
}

func openSessionDirectoryNoSymlinks(path string) (int, error) {
	rootFD, err := unix.Open(string(filepath.Separator), unix.O_RDONLY|unix.O_CLOEXEC|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return -1, fmt.Errorf("open filesystem root: %w", err)
	}
	components := strings.Split(strings.TrimPrefix(path, string(filepath.Separator)), string(filepath.Separator))
	if len(components) == 1 && components[0] == "" {
		return rootFD, nil
	}

	if runtime.GOOS == "darwin" {
		components, err = resolveVerifiedDarwinRootAlias(rootFD, components)
		if err != nil {
			_ = unix.Close(rootFD)
			return -1, err
		}
	}

	currentFD := rootFD
	for _, component := range components {
		if component == "" || component == "." || component == ".." {
			_ = unix.Close(currentFD)
			return -1, errUnsafeSessionPath
		}
		nextFD, err := unix.Openat(currentFD, component, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
		_ = unix.Close(currentFD)
		if err != nil {
			return -1, fmt.Errorf("open session parent component: %w", err)
		}
		currentFD = nextFD
	}
	return currentFD, nil
}

// macOS exposes these three standard root entries as aliases into /private.
// Accept them only after proving the root-owned link and its exact Apple target;
// all translated target components are still opened descriptor-relatively with
// O_NOFOLLOW. No arbitrary or nested symlink is accepted.
func resolveVerifiedDarwinRootAlias(rootFD int, components []string) ([]string, error) {
	if len(components) == 0 {
		return components, nil
	}
	expectedTarget := ""
	switch components[0] {
	case "var":
		expectedTarget = "private/var"
	case "tmp":
		expectedTarget = "private/tmp"
	case "etc":
		expectedTarget = "private/etc"
	default:
		return components, nil
	}

	var stat unix.Stat_t
	if err := unix.Fstatat(rootFD, components[0], &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return nil, fmt.Errorf("inspect Darwin root alias: %w", err)
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFLNK || stat.Uid != 0 || stat.Nlink != 1 {
		return nil, errors.New("Darwin root alias is not the expected root-owned single symlink")
	}
	buf := make([]byte, 256)
	n, err := unix.Readlinkat(rootFD, components[0], buf)
	if err != nil {
		return nil, fmt.Errorf("read Darwin root alias: %w", err)
	}
	if n == len(buf) || string(buf[:n]) != expectedTarget {
		return nil, errors.New("Darwin root alias has an unexpected target")
	}
	translated := strings.Split(expectedTarget, string(filepath.Separator))
	return append(translated, components[1:]...), nil
}

func inspectSessionFD(fd int, repairMode bool) (unix.Stat_t, error) {
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		return stat, fmt.Errorf("inspect session file: %w", err)
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 {
		return stat, errUnsafeSessionFile
	}
	if stat.Mode&0o7777 != 0o600 {
		if !repairMode {
			return stat, errUnsafeSessionFile
		}
		// This is safe only after the open descriptor has proved that the inode is
		// regular, single-link, and owned by the effective user.
		if err := unix.Fchmod(fd, 0o600); err != nil {
			return stat, fmt.Errorf("secure session file permissions: %w", err)
		}
		if err := unix.Fsync(fd); err != nil {
			return stat, fmt.Errorf("persist session file permissions: %w", err)
		}
		if err := unix.Fstat(fd, &stat); err != nil {
			return stat, fmt.Errorf("reinspect session file: %w", err)
		}
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 || stat.Mode&0o7777 != 0o600 {
		return stat, errUnsafeSessionFile
	}
	return stat, nil
}

func identityForSessionFile(stat unix.Stat_t) sessionFileIdentity {
	return sessionFileIdentity{device: uint64(stat.Dev), inode: uint64(stat.Ino)}
}

func (s secureSessionFile) openExisting(parentFD int) (*os.File, sessionFileIdentity, error) {
	// O_NONBLOCK prevents a malicious FIFO from hanging startup before fstat can
	// reject it. O_NOFOLLOW rejects a symlink in the final component.
	fd, err := unix.Openat(parentFD, s.name, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, sessionFileIdentity{}, fmt.Errorf("open session file: %w", err)
	}
	stat, err := inspectSessionFD(fd, true)
	if err != nil {
		_ = unix.Close(fd)
		return nil, sessionFileIdentity{}, err
	}
	file := os.NewFile(uintptr(fd), "rcs-session")
	if file == nil {
		_ = unix.Close(fd)
		return nil, sessionFileIdentity{}, errors.New("adopt session file descriptor")
	}
	return file, identityForSessionFile(stat), nil
}

// verifyTargetIdentity brackets pathname-based rename/unlink with an inode check.
// It cannot make the two syscalls one atomic operation on both Darwin and Linux,
// but it rejects replacements observed before the mutation.
func (s secureSessionFile) verifyTargetIdentity(parentFD int, expected *sessionFileIdentity) error {
	var stat unix.Stat_t
	err := unix.Fstatat(parentFD, s.name, &stat, unix.AT_SYMLINK_NOFOLLOW)
	if expected == nil {
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("reinspect absent session target: %w", err)
		}
		return errors.New("session file target changed during operation")
	}
	if err != nil {
		return fmt.Errorf("reinspect session target: %w", err)
	}
	if _, err := inspectSessionStat(stat); err != nil {
		return err
	}
	actual := identityForSessionFile(stat)
	if actual != *expected {
		return errors.New("session file target changed during operation")
	}
	return nil
}

func inspectSessionStat(stat unix.Stat_t) (unix.Stat_t, error) {
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Uid != uint32(os.Geteuid()) || stat.Nlink != 1 || stat.Mode&0o7777 != 0o600 {
		return stat, errUnsafeSessionFile
	}
	return stat, nil
}

func loadSecureSessionJSON(path string, dst any) error {
	s, err := newSecureSessionFile(path)
	if err != nil {
		return err
	}
	parentFD, err := s.openParent()
	if err != nil {
		return err
	}
	defer unix.Close(parentFD)

	file, _, err := s.openExisting(parentFD)
	if err != nil {
		return err
	}
	defer file.Close()

	stat, err := file.Stat()
	if err != nil {
		return fmt.Errorf("inspect session file size: %w", err)
	}
	if stat.Size() > maxSessionFileBytes {
		return errors.New("session file exceeds the 1 MiB limit")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxSessionFileBytes+1))
	if err != nil {
		return fmt.Errorf("read session file: %w", err)
	}
	if len(data) > maxSessionFileBytes {
		return errors.New("session file exceeds the 1 MiB limit")
	}
	// Unmarshal, unlike a single Decoder.Decode call, requires exactly one JSON
	// document (apart from surrounding whitespace) and rejects trailing content.
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("session file does not contain exactly one valid JSON document")
	}
	return nil
}

func saveSecureSessionJSON(path string, src any) error {
	data, err := json.Marshal(src)
	if err != nil {
		return fmt.Errorf("marshal session file: %w", err)
	}
	return saveSecureSessionData(path, data)
}

func saveSecureSessionData(path string, data []byte) error {
	if len(data) > maxSessionFileBytes {
		return errors.New("session file exceeds the 1 MiB limit")
	}

	s, err := newSecureSessionFile(path)
	if err != nil {
		return err
	}
	parentFD, err := s.openParent()
	if err != nil {
		return err
	}
	defer unix.Close(parentFD)

	var existingIdentity *sessionFileIdentity
	existing, identity, err := s.openExisting(parentFD)
	switch {
	case err == nil:
		existingIdentity = &identity
		if err := existing.Close(); err != nil {
			return fmt.Errorf("close existing session file: %w", err)
		}
	case errors.Is(err, os.ErrNotExist):
		// A missing file is the normal first-pair case.
	default:
		return err
	}

	tempName, tempFile, err := createSecureSessionTemp(parentFD)
	if err != nil {
		return err
	}
	renamed := false
	defer func() {
		if !renamed {
			_ = unix.Unlinkat(parentFD, tempName, 0)
		}
	}()

	written, err := tempFile.Write(data)
	if err == nil && written != len(data) {
		err = io.ErrShortWrite
	}
	if err != nil {
		_ = tempFile.Close()
		return fmt.Errorf("write temporary session file: %w", err)
	}
	if err := tempFile.Sync(); err != nil {
		_ = tempFile.Close()
		return fmt.Errorf("sync temporary session file: %w", err)
	}
	if err := tempFile.Close(); err != nil {
		return fmt.Errorf("close temporary session file: %w", err)
	}

	if err := s.verifyTargetIdentity(parentFD, existingIdentity); err != nil {
		return err
	}
	if err := unix.Renameat(parentFD, tempName, parentFD, s.name); err != nil {
		return fmt.Errorf("install session file: %w", err)
	}
	renamed = true
	if err := unix.Fsync(parentFD); err != nil {
		return fmt.Errorf("sync session file parent: %w", err)
	}
	return nil
}

func createSecureSessionTemp(parentFD int) (string, *os.File, error) {
	for attempt := 0; attempt < 128; attempt++ {
		var randomBytes [16]byte
		if _, err := rand.Read(randomBytes[:]); err != nil {
			return "", nil, fmt.Errorf("generate temporary session filename: %w", err)
		}
		name := ".rcs-session-" + hex.EncodeToString(randomBytes[:]) + ".tmp"
		fd, err := unix.Openat(parentFD, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0o600)
		if errors.Is(err, unix.EEXIST) {
			continue
		}
		if err != nil {
			return "", nil, fmt.Errorf("create temporary session file: %w", err)
		}
		if _, err := inspectSessionFD(fd, true); err != nil {
			_ = unix.Close(fd)
			_ = unix.Unlinkat(parentFD, name, 0)
			return "", nil, err
		}
		file := os.NewFile(uintptr(fd), "rcs-session-temp")
		if file == nil {
			_ = unix.Close(fd)
			_ = unix.Unlinkat(parentFD, name, 0)
			return "", nil, errors.New("adopt temporary session file descriptor")
		}
		return name, file, nil
	}
	return "", nil, errors.New("could not allocate a unique temporary session file")
}

func removeSecureSessionFile(path string) error {
	s, err := newSecureSessionFile(path)
	if err != nil {
		return err
	}
	parentFD, err := s.openParent()
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer unix.Close(parentFD)

	file, identity, err := s.openExisting(parentFD)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close session file before deletion: %w", err)
	}
	if err := s.verifyTargetIdentity(parentFD, &identity); err != nil {
		return err
	}
	if err := unix.Unlinkat(parentFD, s.name, 0); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("delete session file: %w", err)
	}
	if err := unix.Fsync(parentFD); err != nil {
		return fmt.Errorf("sync deleted session file parent: %w", err)
	}
	return nil
}

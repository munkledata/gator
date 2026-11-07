// SPDX-License-Identifier: AGPL-3.0-or-later
//go:build darwin || linux

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// The RCS credential is one JSON file in a private folder. The folder must be a real directory at
// mode 0700, the file is read without following a symlink, and a save writes a 0600 temporary file
// beside it, syncs it and renames it over the old file, so a crash leaves the old file or the new
// one, never half of either. Other programs running as the same user are not defended against: the
// owner decided on 2026-11-05 that the same user is not a boundary.

var errUnsafeSessionParent = errors.New("session file parent must be a directory at mode 0700")

func checkSessionParent(path string) error {
	info, err := os.Lstat(filepath.Dir(path))
	if err != nil {
		return fmt.Errorf("inspect session file parent: %w", err)
	}
	if info.Mode() != os.ModeDir|0o700 {
		return errUnsafeSessionParent
	}
	return nil
}

func loadSecureSessionJSON(path string, dst any) error {
	if err := checkSessionParent(path); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return fmt.Errorf("open session file: %w", err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return fmt.Errorf("read session file: %w", err)
	}
	// Unmarshal, unlike a single Decoder.Decode call, requires exactly one JSON document (apart
	// from surrounding whitespace) and rejects trailing content.
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("session file does not contain exactly one valid JSON document")
	}
	return nil
}

func saveSecureSessionData(path string, data []byte) error {
	if err := checkSessionParent(path); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	temp, err := os.CreateTemp(dir, ".rcs-session-*.tmp") // CreateTemp makes the file at 0600
	if err != nil {
		return fmt.Errorf("create temporary session file: %w", err)
	}
	_, err = temp.Write(data)
	if err == nil {
		err = temp.Sync()
	}
	if closeErr := temp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(temp.Name())
		return fmt.Errorf("write temporary session file: %w", err)
	}
	// A rename replaces a symlink at path; it never writes through one.
	if err := os.Rename(temp.Name(), path); err != nil {
		_ = os.Remove(temp.Name())
		return fmt.Errorf("install session file: %w", err)
	}
	return syncSessionParent(dir)
}

func removeSecureSessionFile(path string) error {
	err := checkSessionParent(path)
	if err == nil {
		err = os.Remove(path)
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("delete session file: %w", err)
	}
	return syncSessionParent(filepath.Dir(path))
}

// syncSessionParent makes a rename or a removal in dir durable.
func syncSessionParent(dir string) error {
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open session file parent: %w", err)
	}
	defer unix.Close(fd)
	if err := unix.Fsync(fd); err != nil {
		return fmt.Errorf("sync session file parent: %w", err)
	}
	return nil
}

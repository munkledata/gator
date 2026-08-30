// SPDX-License-Identifier: AGPL-3.0-or-later
//go:build !darwin && !linux

package main

import "errors"

var errUnsupportedSecureSessionFiles = errors.New("secure RCS session files require Darwin or Linux")

func loadSecureSessionJSON(string, any) error { return errUnsupportedSecureSessionFiles }
func saveSecureSessionJSON(string, any) error { return errUnsupportedSecureSessionFiles }
func saveSecureSessionData(string, []byte) error {
	return errUnsupportedSecureSessionFiles
}
func removeSecureSessionFile(string) error { return errUnsupportedSecureSessionFiles }

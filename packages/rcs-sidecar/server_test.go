// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/rs/zerolog"
)

// GET /session used to hand the whole saved Google session, cookies included, to any caller that
// held the bearer. bbd never called it, so the route is gone: even the right bearer gets a 404.
func TestSessionRouteIsNotServed(t *testing.T) {
	b, _ := pairedBridgeWithSessionFile(t)
	req := httptest.NewRequest(http.MethodGet, "/session", nil)
	req.Header.Set("Authorization", "Bearer test-secret")
	rec := httptest.NewRecorder()

	NewServer(b, "test-secret", zerolog.Nop()).Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /session with a valid bearer = %d, want %d", rec.Code, http.StatusNotFound)
	}
}

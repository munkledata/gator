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

func TestConversationAddresses(t *testing.T) {
	if got, ok := conversationAddresses("+15550001111", nil); !ok || len(got) != 1 || got[0] != "+15550001111" {
		t.Errorf("single address: got %v, %v", got, ok)
	}
	if got, ok := conversationAddresses("", []string{"+15550001111", "+15550002222"}); !ok || len(got) != 2 {
		t.Errorf("group: got %v, %v", got, ok)
	}
	for name, tc := range map[string]struct {
		address   string
		addresses []string
	}{
		"nothing":         {"", nil},
		"blank member":    {"", []string{"+15550001111", " "}},
		"repeated member": {"", []string{"+15550001111", "+15550001111"}},
		"both fields":     {"+15550001111", []string{"+15550002222"}},
		"too many":        {"", make([]string, maxGroupAddresses+1)},
	} {
		if _, ok := conversationAddresses(tc.address, tc.addresses); ok {
			t.Errorf("%s: accepted", name)
		}
	}
	req := conversationRequest([]string{"+15550001111", "+15550002222"})
	if len(req.GetNumbers()) != 2 || req.GetNumbers()[1].GetNumber() != "+15550002222" || req.CreateRCSGroup != nil {
		t.Errorf("conversationRequest: got %v", req)
	}
}

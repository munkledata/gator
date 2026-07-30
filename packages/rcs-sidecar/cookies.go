// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"fmt"
	"regexp"
	"strings"
)

// requiredCookies are the Google auth cookies libgm needs for Gaia pairing.
// Any additional cookies (notably __Secure-* variants) are passed through as-is.
var requiredCookies = []string{"SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"}

var curlBFlag = regexp.MustCompile(`-b\s+\$?['"]([^'"]*)['"]`)

// parseCookies accepts EITHER a raw "Cookie:" header line (or just the bare
// "name=value; name2=value2" string) OR a devtools "Copy as cURL" paste, and
// returns the cookie name->value map. It keeps every cookie present (so
// __Secure-* extras survive) and reports which required cookies are missing.
//
// Ported verbatim from the Prompt-1 spike (spike/cookies.go); proven against
// the user's real Google account.
func parseCookies(raw string) (cookies map[string]string, missing []string, err error) {
	cookieStr := extractCookieString(raw)
	if strings.TrimSpace(cookieStr) == "" {
		return nil, nil, fmt.Errorf("could not find any cookies in the input")
	}
	cookies = make(map[string]string)
	for _, part := range strings.Split(cookieStr, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		name := strings.TrimSpace(part[:eq])
		val := strings.TrimSpace(part[eq+1:])
		if name != "" {
			cookies[name] = val
		}
	}
	if len(cookies) == 0 {
		return nil, nil, fmt.Errorf("found a cookie string but could not parse any name=value pairs")
	}
	for _, name := range requiredCookies {
		if _, ok := cookies[name]; !ok {
			missing = append(missing, name)
		}
	}
	return cookies, missing, nil
}

// cookiesEqual reports whether two cookie maps hold exactly the same name→value
// pairs. Used by ReauthCookies to skip a redundant long-poll reconnect when a
// scheduled scrape re-POSTs unchanged cookies. Nil and empty maps compare equal.
// materialCookies are the identity-bearing cookies. A change in ANY of these means we are
// talking to Google as a different session and the long-poll must be rebuilt.
//
// Everything else Google rotates for its own bookkeeping — notably __Secure-1PSIDTS/3PSIDTS and
// SIDCC, which Firefox re-sets roughly every 10 minutes while a Google tab is open. Those rotate
// far faster than the 15-minute reauth scrape, so comparing the WHOLE jar made "cookies changed"
// true on essentially every scrape, and each one tore down a healthy long-poll. See
// Bridge.ReauthCookies for why that was the dominant source of RCS 502s.
var materialCookies = []string{"SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID"}

// materialCookiesEqual reports whether the identity-bearing cookies are unchanged. A rotation of
// only the short-lived bookkeeping cookies returns true — those take effect on the next request
// without a reconnect, because libgm reads the jar fresh (under CookiesLock) on every request and
// recomputes the SAPISIDHASH from it.
func materialCookiesEqual(a, b map[string]string) bool {
	for _, name := range materialCookies {
		av, aok := a[name]
		bv, bok := b[name]
		if aok != bok || av != bv {
			return false
		}
	}
	return true
}

func cookiesEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for name, val := range a {
		if bv, ok := b[name]; !ok || bv != val {
			return false
		}
	}
	return true
}

// mergeCookies overlays `incoming` onto `base`, returning a new map.
//
// libgm's AuthData.SetCookies REPLACES the whole jar, so handing it a bare scrape would discard
// any cookie libgm picked up from a Set-Cookie response header (UpdateCookiesFromResponse) that
// the Firefox profile hasn't caught up with yet. Overlaying keeps both.
func mergeCookies(base, incoming map[string]string) map[string]string {
	out := make(map[string]string, len(base)+len(incoming))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range incoming {
		out[k] = v
	}
	return out
}

// cloneCookies returns a shallow copy so a stored reference can't be mutated by a
// later caller. Nil in → nil out.
func cloneCookies(in map[string]string) map[string]string {
	if in == nil {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// extractCookieString pulls the raw "name=value; ..." string out of whatever
// the caller supplied (raw header, bare string, or "Copy as cURL" paste).
func extractCookieString(raw string) string {
	raw = strings.TrimSpace(raw)
	lower := strings.ToLower(raw)

	// 1. An explicit "cookie:" header — works for a raw request header line AND
	//    for a cURL "-H 'cookie: ...'" fragment.
	if idx := strings.Index(lower, "cookie:"); idx >= 0 {
		return trimAtDelim(raw[idx+len("cookie:"):])
	}
	// 2. A cURL "-b 'name=value; ...'" cookie flag.
	if m := curlBFlag.FindStringSubmatch(raw); m != nil {
		return m[1]
	}
	// 3. Assume the whole input IS the cookie string.
	return raw
}

// trimAtDelim returns s up to the first newline or quote — cookie values never
// contain those, so this cleanly ends a header extracted from a larger paste.
func trimAtDelim(s string) string {
	s = strings.TrimLeft(s, " ")
	if i := strings.IndexAny(s, "\n\r'\""); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}

// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import "testing"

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

// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"encoding/json"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// TestNormalizeMessageTmpIDAndFailed pins the correlation contract bbd relies on: an outbound
// (from-me) message frame carries the client tmpID we sent, and a Google delivery failure
// collapses to the stable "failed" status. Together these let RcsListener match a failed photo
// back to the app's optimistic bubble (by tempGuid) and raise message-send-error instead of
// silently showing it as still-sending.
func TestNormalizeMessageTmpIDAndFailed(t *testing.T) {
	m := &gmproto.Message{
		MessageID:         "m-123",
		ConversationID:    "c-1",
		TmpID:             "temp-abc",
		SenderParticipant: &gmproto.Participant{IsMe: true},
		MessageStatus:     &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_FAILED_GENERIC},
	}

	got := normalizeMessage(m)

	if got.TmpID != "temp-abc" {
		t.Errorf("TmpID: got %q, want %q", got.TmpID, "temp-abc")
	}
	if !got.SenderIsMe {
		t.Error("SenderIsMe: got false, want true (outbound frame)")
	}
	if got.Status != "failed" {
		t.Errorf("Status: got %q, want %q (OUTGOING_FAILED_GENERIC must collapse to failed)", got.Status, "failed")
	}
}

func TestProviderEpochEvidenceIsExplicitWhenMissing(t *testing.T) {
	for _, value := range []any{NormConversation{}, NormMessage{}} {
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(encoded), `"providerEpoch":""`) {
			t.Fatalf("missing provider epoch was omitted instead of remaining explicit: %s", encoded)
		}
	}
}

// TestNormalizeMessageInboundHasNoTmpID confirms inbound frames leave TmpID empty (the field is
// omitempty JSON), so a received message is never mistaken for a from-me correlation echo.
func TestNormalizeMessageInboundHasNoTmpID(t *testing.T) {
	m := &gmproto.Message{
		MessageID:         "m-in",
		ConversationID:    "c-1",
		SenderParticipant: &gmproto.Participant{IsMe: false},
		MessageStatus:     &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_DELIVERED},
	}

	got := normalizeMessage(m)

	if got.TmpID != "" {
		t.Errorf("TmpID: got %q, want empty for an inbound frame", got.TmpID)
	}
}

// TestAttachmentsCarryTheirPartID pins attachment-by-part: Google can give a message part a new
// MediaID later (most often the phone re-uploading our send), so each attachment also carries the
// part's ActionMessageID, which is expected to stay the same (upstream proves this only for received
// media) and which bbd uses to keep one picture per part. A part without one leaves the field out.
func TestAttachmentsCarryTheirPartID(t *testing.T) {
	partID := "part-1"
	m := &gmproto.Message{
		MessageID:      "m-media",
		ConversationID: "c-1",
		MessageInfo: []*gmproto.MessageInfo{
			{
				ActionMessageID: &partID,
				Data: &gmproto.MessageInfo_MediaContent{
					MediaContent: &gmproto.MediaContent{MediaID: "media-1", MimeType: "image/jpeg"},
				},
			},
			{
				Data: &gmproto.MessageInfo_MediaContent{
					MediaContent: &gmproto.MediaContent{MediaID: "media-2", MimeType: "image/png"},
				},
			},
		},
	}

	got := normalizeMessage(m).Attachments

	if len(got) != 2 {
		t.Fatalf("attachments: got %d, want 2", len(got))
	}
	if got[0].PartID != "part-1" {
		t.Errorf("PartID: got %q, want %q", got[0].PartID, "part-1")
	}
	if got[1].PartID != "" {
		t.Errorf("PartID: got %q, want empty for a part without an ActionMessageID", got[1].PartID)
	}
	// bbd reads the JSON field "partID": a renamed tag would turn the fix off with every other test passing.
	withPart, err := json.Marshal(got[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(withPart), `"partID":"part-1"`) {
		t.Errorf(`an attachment with a part id must carry "partID":"part-1": %s`, withPart)
	}
	encoded, err := json.Marshal(got[1])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "partID") {
		t.Errorf("an attachment without a part id must omit partID: %s", encoded)
	}
}

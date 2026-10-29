// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func heartFrom(ids ...string) *gmproto.ReactionEntry {
	return &gmproto.ReactionEntry{
		Data:           &gmproto.ReactionData{Unicode: "❤️", Type: gmproto.EmojiType_CUSTOM},
		ParticipantIDs: ids,
	}
}

func liveReactionSenders(t *testing.T, b *Bridge, eventCh <-chan []byte, generation uint64, m *gmproto.Message) []string {
	t.Helper()
	b.handleEvent(generation, &libgm.WrappedMessage{Message: m})
	select {
	case line := <-eventCh:
		var event struct {
			Reactions []NormReaction `json:"reactions"`
		}
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatalf("decode message event: %v", err)
		}
		senders := make([]string, 0, len(event.Reactions))
		for _, r := range event.Reactions {
			senders = append(senders, r.Sender)
		}
		return senders
	case <-time.After(time.Second):
		t.Fatal("message event was not broadcast")
		return nil
	}
}

// TestOwnReactorsReachBbdAsMe pins the exact self signal: a reactor whose participant id is the
// IsMe participant, the default outgoing id, or the sender id of one of our own frames is "me",
// and nobody else is. bbd's sender === "me" check depends on it.
func TestOwnReactorsReachBbdAsMe(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.sessionGeneration = 3
	b.providerEpoch = "gpe1_current"
	b.mu.Unlock()
	subID, eventCh := b.Subscribe()
	defer b.Unsubscribe(subID)

	target := &gmproto.Message{MessageID: "m1", ConversationID: "c1", Reactions: []*gmproto.ReactionEntry{heartFrom("1", "2", "3")}}

	// Nothing learned yet: every reactor stays a raw id.
	if got := liveReactionSenders(t, b, eventCh, 3, target); len(got) != 3 || got[0] != "1" || got[1] != "2" || got[2] != "3" {
		t.Fatalf("unlearned reactors changed: %v", got)
	}

	// The conversation names us twice (IsMe participant, default outgoing id); the peer is not us.
	b.handleEvent(3, &events.ClientReady{Conversations: []*gmproto.Conversation{{
		ConversationID:    "c1",
		DefaultOutgoingID: "1",
		Participants: []*gmproto.Participant{
			{ID: &gmproto.SmallInfo{ParticipantID: "1"}, IsMe: true},
			{ID: &gmproto.SmallInfo{ParticipantID: "2"}},
		},
	}}})
	<-eventCh
	if got := liveReactionSenders(t, b, eventCh, 3, target); got[0] != "me" || got[1] != "2" || got[2] != "3" {
		t.Fatalf("conversation self id not applied: %v", got)
	}

	// One of our own frames names another self id (e.g. a second line).
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m2", ConversationID: "c1", ParticipantID: "3", SenderParticipant: &gmproto.Participant{IsMe: true},
	}})
	<-eventCh
	if got := liveReactionSenders(t, b, eventCh, 3, target); got[0] != "me" || got[1] != "2" || got[2] != "me" {
		t.Fatalf("own frame self id not applied: %v", got)
	}

	// A peer's frame never teaches its sender id.
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m3", ConversationID: "c1", ParticipantID: "2", SenderParticipant: &gmproto.Participant{},
	}})
	<-eventCh
	if got := liveReactionSenders(t, b, eventCh, 3, target); got[1] != "2" {
		t.Fatalf("a peer frame taught its sender id: %v", got)
	}

	// A new pairing starts with an empty set.
	b.mu.Lock()
	b.providerEpoch = "gpe1_next"
	b.mu.Unlock()
	if got := liveReactionSenders(t, b, eventCh, 3, target); got[0] != "1" || got[1] != "2" || got[2] != "3" {
		t.Fatalf("self ids crossed a re-pair: %v", got)
	}
}

func TestSelfParticipantsIgnoreEmptyIDsAndOtherEpochs(t *testing.T) {
	var s selfParticipants
	s.add("e1", "")
	s.add("", "1")
	if s.has("e1", "") || s.has("", "1") {
		t.Fatal("empty epoch or id was recorded")
	}
	s.add("e1", "1")
	if !s.has("e1", "1") || s.has("e2", "1") {
		t.Fatal("self id not scoped to its epoch")
	}
	s.add("e2", "9")
	if s.has("e1", "1") || !s.has("e2", "9") {
		t.Fatal("a new epoch kept the old set")
	}
}

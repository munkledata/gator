// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func heartFrom(ids ...string) *gmproto.ReactionEntry {
	return &gmproto.ReactionEntry{
		Data:           &gmproto.ReactionData{Unicode: "❤️", Type: gmproto.EmojiType_CUSTOM},
		ParticipantIDs: ids,
	}
}

func reactionSenders(reactions []NormReaction) []string {
	senders := make([]string, 0, len(reactions))
	for _, r := range reactions {
		senders = append(senders, r.Sender)
	}
	return senders
}

func liveReactionSenders(t *testing.T, b *Bridge, eventCh <-chan []byte, m *gmproto.Message) []string {
	t.Helper()
	b.handleEvent(3, &libgm.WrappedMessage{Message: m})
	select {
	case line := <-eventCh:
		var event struct {
			Reactions []NormReaction `json:"reactions"`
		}
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatalf("decode message event: %v", err)
		}
		return reactionSenders(event.Reactions)
	case <-time.After(time.Second):
		t.Fatal("message event was not broadcast")
		return nil
	}
}

func pairedTestBridge(epoch string) *Bridge {
	b := NewBridge(zerolog.Nop(), "")
	b.mu.Lock()
	b.sessionGeneration = 3
	b.providerEpoch = epoch
	b.self.reset(epoch)
	b.mu.Unlock()
	return b
}

// TestLiveFramesTeachOwnReactors pins the exact self signal on the live event path: the primary id
// "1" always, then the SIM ids from Settings, the IsMe participant and default outgoing id of a
// conversation event, and the sender id of our own frames. A peer's frame teaches nothing, and a
// re-pair starts again from "1" alone.
func TestLiveFramesTeachOwnReactors(t *testing.T) {
	b := pairedTestBridge("gpe1_current")
	subID, eventCh := b.Subscribe()
	defer b.Unsubscribe(subID)
	target := &gmproto.Message{
		MessageID: "m1", ConversationID: "c1",
		Reactions: []*gmproto.ReactionEntry{heartFrom("1", "2", "3", "4", "5", "6")},
	}
	expect := func(step string, want ...string) {
		t.Helper()
		if got := liveReactionSenders(t, b, eventCh, target); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: reactors = %v, want %v", step, got, want)
		}
	}

	expect("start", "me", "2", "3", "4", "5", "6")

	b.handleEvent(3, &gmproto.Settings{SIMCards: []*gmproto.SIMCard{{SIMParticipant: &gmproto.SIMParticipant{ID: "3"}}}})
	expect("settings SIM", "me", "2", "me", "4", "5", "6")

	b.handleEvent(3, &gmproto.Conversation{
		ConversationID: "c1",
		Participants: []*gmproto.Participant{
			{ID: &gmproto.SmallInfo{ParticipantID: "4"}, IsMe: true},
			{ID: &gmproto.SmallInfo{ParticipantID: "2"}},
		},
	})
	<-eventCh
	expect("conversation IsMe", "me", "2", "me", "me", "5", "6")

	b.handleEvent(3, &gmproto.Conversation{ConversationID: "c2", DefaultOutgoingID: "5"})
	<-eventCh
	expect("default outgoing id", "me", "2", "me", "me", "me", "6")

	// A peer's frame teaches nothing, nor does an outgoing status without IsMe; an IsMe frame does.
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m2", ConversationID: "c1", ParticipantID: "2", SenderParticipant: &gmproto.Participant{},
	}})
	<-eventCh
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m3", ConversationID: "c1", ParticipantID: "2",
		MessageStatus: &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_COMPLETE},
	}})
	<-eventCh
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m4", ConversationID: "c1", ParticipantID: "6", SenderParticipant: &gmproto.Participant{IsMe: true},
	}})
	<-eventCh
	expect("own frame", "me", "2", "me", "me", "me", "me")

	b.mu.Lock()
	b.providerEpoch = "gpe1_next"
	b.self.reset(b.providerEpoch)
	b.mu.Unlock()
	expect("re-pair", "me", "2", "3", "4", "5", "6")
}

// TestListedConversationsAndFetchedPagesTeachOwnReactors covers the request paths: a listed
// conversation's IsMe id, and an own frame on the same fetched page, both mark that page's
// reactors.
func TestListedConversationsAndFetchedPagesTeachOwnReactors(t *testing.T) {
	b := pairedTestBridge("gpe1_current")
	b.listConvsFn = func(int, gmproto.ListConversationsRequest_Folder) (*gmproto.ListConversationsResponse, error) {
		return &gmproto.ListConversationsResponse{Conversations: []*gmproto.Conversation{{
			ConversationID: "c1",
			Participants:   []*gmproto.Participant{{ID: &gmproto.SmallInfo{ParticipantID: "7"}, IsMe: true}},
		}}}, nil
	}
	b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		// Newest first, as libgm returns it: our frame naming id 9 comes before the reacted message.
		return &gmproto.ListMessagesResponse{Messages: []*gmproto.Message{
			{MessageID: "m2", ConversationID: "c1", ParticipantID: "9", SenderParticipant: &gmproto.Participant{IsMe: true}},
			{MessageID: "m1", ConversationID: "c1", Reactions: []*gmproto.ReactionEntry{heartFrom("7", "8", "9")}},
		}}, nil
	}
	if _, err := b.ListConversations(10, gmproto.ListConversationsRequest_INBOX); err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	messages, _, _, _, err := b.FetchMessages("c1", 10, "", 0)
	if err != nil {
		t.Fatalf("fetch messages: %v", err)
	}
	if len(messages) != 2 || messages[0].MessageID != "m1" {
		t.Fatalf("unexpected page: %+v", messages)
	}
	if got, want := reactionSenders(messages[0].Reactions), []string{"me", "8", "me"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("fetched reactors = %v, want %v", got, want)
	}
}

// TestPrimarySelfIDNeverSetsMessageDirection: "1" labels reactors only. A peer's incoming,
// failed or tombstone frame tagged "1" stays the peer's, so it can never claim a send record or
// become a send error; only IsMe makes a message ours.
func TestPrimarySelfIDNeverSetsMessageDirection(t *testing.T) {
	for _, status := range []gmproto.MessageStatusType{
		gmproto.MessageStatusType_INCOMING_DISPLAYED,
		gmproto.MessageStatusType_INCOMING_FAILED_TO_DECRYPT,
		gmproto.MessageStatusType_MESSAGE_DELETED,
	} {
		m := &gmproto.Message{
			MessageID: "m1", ConversationID: "c1", ParticipantID: "1",
			SenderParticipant: &gmproto.Participant{FormattedNumber: "peer"},
			MessageStatus:     &gmproto.MessageStatus{Status: status},
			Reactions:         []*gmproto.ReactionEntry{heartFrom("1")},
		}
		got := normalizeMessage(m)
		if got.Sender != "peer" || got.SenderIsMe {
			t.Fatalf("%s frame tagged 1 became ours: sender=%q senderIsMe=%v", status, got.Sender, got.SenderIsMe)
		}
		b := pairedTestBridge("gpe1_current")
		b.self.markReactions("gpe1_current", &got)
		if senders := reactionSenders(got.Reactions); !reflect.DeepEqual(senders, []string{"me"}) {
			t.Fatalf("reactor 1 not labelled me: %v", senders)
		}
	}
}

// TestRealResetSitesClearOwnReactors drives the bridge's own epoch changes: a re-pair and an
// unpair each drop the learned ids.
func TestRealResetSitesClearOwnReactors(t *testing.T) {
	t.Run("unpair", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), filepath.Join(privateBridgeTestDir(t), "missing-session.json"))
		b.mu.Lock()
		b.providerEpoch = "gpe1_current"
		b.self.reset("gpe1_current")
		b.mu.Unlock()
		b.self.add("gpe1_current", "7")
		if err := b.Unpair(); err != nil {
			t.Fatalf("unpair: %v", err)
		}
		if b.self.has("gpe1_current", "7") || b.self.has("", "7") {
			t.Fatal("unpair kept a learned self id")
		}
	})
	t.Run("re-pair", func(t *testing.T) {
		b := NewBridge(zerolog.Nop(), "")
		b.mu.Lock()
		b.providerEpoch = "gpe1_current"
		b.self.reset("gpe1_current")
		b.mu.Unlock()
		b.self.add("gpe1_current", "7")
		b.pairFn = func(ctx context.Context, _ *libgm.Client, _ func(string)) error {
			<-ctx.Done()
			return ctx.Err()
		}
		if err := b.StartPairing(map[string]string{"SID": "not-logged"}); err != nil {
			t.Fatalf("start pairing: %v", err)
		}
		if b.self.has("gpe1_current", "7") || b.self.has("", "7") {
			t.Fatal("re-pair kept a learned self id")
		}
		b.sessionMu.Lock()
		done := b.cancelPairingLocked()
		b.joinPairingLocked(done)
		b.sessionMu.Unlock()
	})
}

func TestSelfParticipantsIgnoreEmptyIDsAndOtherEpochs(t *testing.T) {
	var s selfParticipants
	s.add("e1", "9")
	if s.has("e1", "9") {
		t.Fatal("an id was recorded before the bridge set an epoch")
	}
	s.reset("e1")
	s.add("e1", "")
	s.add("", "9")
	s.add("e1", "9")
	if !s.has("e1", "9") || s.has("e1", "") {
		t.Fatal("empty id recorded or current id lost")
	}
	// A late page from an older pairing neither adds to nor wipes the current set.
	s.add("e0", "8")
	if s.has("e1", "8") || s.has("e0", "8") || !s.has("e1", "9") {
		t.Fatal("an old-epoch id changed the current set")
	}
	s.reset("e2")
	if s.has("e2", "9") || !s.has("e2", "1") {
		t.Fatal("reset kept old ids or lost the primary self id")
	}
	// Ids seen while pairing (epoch "") belong to that pairing once it completes; a completed
	// pairing never inherits another pairing's ids.
	s.reset("")
	s.add("", "4")
	s.adopt("e3")
	if !s.has("e3", "4") {
		t.Fatal("pairing-time id was not adopted")
	}
	s.adopt("e4")
	if s.has("e4", "4") {
		t.Fatal("a completed pairing inherited another pairing's ids")
	}
}

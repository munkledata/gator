// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"encoding/json"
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

	// A peer's frame teaches nothing; one of ours with an outgoing status (IsMe unset) teaches.
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m2", ConversationID: "c1", ParticipantID: "2", SenderParticipant: &gmproto.Participant{},
	}})
	<-eventCh
	b.handleEvent(3, &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID: "m3", ConversationID: "c1", ParticipantID: "6",
		MessageStatus: &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_COMPLETE},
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

// TestPrimarySelfIDSetsMessageDirection keeps message direction and reactor labels on one rule.
func TestPrimarySelfIDSetsMessageDirection(t *testing.T) {
	m := &gmproto.Message{MessageID: "m1", ConversationID: "c1", ParticipantID: "1", SenderParticipant: &gmproto.Participant{}}
	got := normalizeMessage(m)
	if got.Sender != "me" || !got.SenderIsMe || !messageIsOwn(m) {
		t.Fatalf("primary self id not treated as ours: sender=%q senderIsMe=%v own=%v", got.Sender, got.SenderIsMe, messageIsOwn(m))
	}
	peer := &gmproto.Message{MessageID: "m2", ConversationID: "c1", ParticipantID: "2", SenderParticipant: &gmproto.Participant{FormattedNumber: "peer"}}
	if got := normalizeMessage(peer); got.Sender != "peer" || got.SenderIsMe {
		t.Fatalf("peer frame treated as ours: %+v", got)
	}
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
}

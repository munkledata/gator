// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"sync"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// selfParticipants is the set of Google participant ids that are the paired phone itself, as
// mautrix-gmessages keeps it (SelfParticipantIDs). Reactions name every reactor by raw participant
// id, so without it a reaction of ours would reach bbd as the peer's. The ids are learned from
// conversations (the IsMe participant and the default outgoing id) and from our own message frames,
// and belong to one provider epoch: a new pairing starts an empty set.
type selfParticipants struct {
	mu    sync.Mutex
	epoch string
	ids   map[string]struct{}
}

func (s *selfParticipants) add(epoch, id string) {
	if epoch == "" || id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != epoch || s.ids == nil {
		s.epoch = epoch
		s.ids = map[string]struct{}{}
	}
	s.ids[id] = struct{}{}
}

func (s *selfParticipants) has(epoch, id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != epoch {
		return false
	}
	_, ok := s.ids[id]
	return ok
}

// observeConversation records the conversation's own participant ids.
func (s *selfParticipants) observeConversation(epoch string, c *gmproto.Conversation) {
	for _, p := range c.GetParticipants() {
		if p.GetIsMe() {
			s.add(epoch, p.GetID().GetParticipantID())
		}
	}
	s.add(epoch, c.GetDefaultOutgoingID())
}

// observeMessage records the sender id of one of our own messages.
func (s *selfParticipants) observeMessage(epoch string, m *gmproto.Message) {
	if m.GetSenderParticipant().GetIsMe() {
		s.add(epoch, m.GetParticipantID())
		s.add(epoch, m.GetSenderParticipant().GetID().GetParticipantID())
	}
}

// markReactions renames our own reactors "me", as senderOf already does for our messages, so bbd's
// sender === "me" check sees them. Call it after observing the message and its conversation.
func (s *selfParticipants) markReactions(epoch string, nm *NormMessage) {
	for i := range nm.Reactions {
		if s.has(epoch, nm.Reactions[i].Sender) {
			nm.Reactions[i].Sender = "me"
		}
	}
}

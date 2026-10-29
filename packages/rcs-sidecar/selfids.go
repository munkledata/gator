// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"sync"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// primarySelfParticipantID is the participant id Google gives the paired phone's own line;
// mautrix-gmessages treats it as us unconditionally (connector client.go IsThisUser and
// handlegmessages.go makeEventSender).
const primarySelfParticipantID = "1"

// messageFromMe is the one direction rule for a message frame: IsMe, or the primary self id.
// senderOf, SenderIsMe and messageIsOwn all use it, so a message's direction and its reactor
// labels cannot disagree.
func messageFromMe(m *gmproto.Message) bool {
	return m.GetSenderParticipant().GetIsMe() || m.GetParticipantID() == primarySelfParticipantID
}

// selfParticipants is the set of Google participant ids that are the paired phone itself, as
// mautrix-gmessages keeps it (SelfParticipantIDs). Reactions name every reactor by raw participant
// id, so without it a reaction of ours would reach bbd as the peer's. Besides the primary id, it
// learns the SIM participant ids from Settings (which libgm delivers even for old updates), the
// IsMe participant and default outgoing id of each conversation it sees, and the sender id of our
// own message frames. It belongs to one provider epoch: the bridge resets it whenever its epoch
// changes, and ids reported under any other epoch are ignored, so a late page from an old pairing
// can neither add to nor wipe the current set.
type selfParticipants struct {
	mu    sync.Mutex
	epoch string
	ids   map[string]struct{}
}

// reset starts an empty set for the bridge's new provider epoch ("" while unpaired).
func (s *selfParticipants) reset(epoch string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.epoch = epoch
	s.ids = map[string]struct{}{}
}

func (s *selfParticipants) add(epoch, id string) {
	if epoch == "" || id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != epoch || s.ids == nil {
		return
	}
	s.ids[id] = struct{}{}
}

func (s *selfParticipants) has(epoch, id string) bool {
	if id == primarySelfParticipantID {
		return true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != epoch {
		return false
	}
	_, ok := s.ids[id]
	return ok
}

// observeSettings records the participant id of each of the phone's SIMs.
func (s *selfParticipants) observeSettings(epoch string, settings *gmproto.Settings) {
	for _, sim := range settings.GetSIMCards() {
		s.add(epoch, sim.GetSIMParticipant().GetID())
	}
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
	if messageIsOwn(m) {
		s.add(epoch, m.GetParticipantID())
		s.add(epoch, m.GetSenderParticipant().GetID().GetParticipantID())
	}
}

// markReactions renames our own reactors "me", as senderOf does for our messages, so bbd's
// sender === "me" check sees them. Call it after observing the message.
func (s *selfParticipants) markReactions(epoch string, nm *NormMessage) {
	for i := range nm.Reactions {
		if s.has(epoch, nm.Reactions[i].Sender) {
			nm.Reactions[i].Sender = "me"
		}
	}
}

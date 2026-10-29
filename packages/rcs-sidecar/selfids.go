// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"sync"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// primarySelfParticipantID is the participant id Google gives the paired phone's own line;
// mautrix-gmessages treats a reactor with it as us (connector client.go IsThisUser). It labels
// reactors only: message direction stays IsMe (senderOf), because mautrix applies "1" to messages
// only behind status guards, and a peer's incoming or failed frame tagged "1" must never become ours.
const primarySelfParticipantID = "1"

// selfParticipants is the set of Google participant ids that are the paired phone itself, as
// mautrix-gmessages keeps it (SelfParticipantIDs). Reactions name every reactor by raw participant
// id, so without it a reaction of ours would reach bbd as the peer's. Besides the primary id, it
// learns the SIM participant ids from Settings (which libgm delivers even for old updates), the
// IsMe participant and default outgoing id of each conversation it sees, and the sender id of our
// own (IsMe) message frames. It belongs to one provider epoch: the bridge resets it whenever its
// epoch changes, and ids reported under any other epoch are ignored, so a late page from an old
// pairing can neither add to nor wipe the current set. While a pairing is in progress the epoch is
// "": ids seen then are kept and adopted by that pairing when it completes.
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

// adopt gives the ids gathered while pairing (epoch "") to the pairing that just completed. Any
// other prior epoch is a different pairing, so its ids are dropped.
func (s *selfParticipants) adopt(epoch string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.epoch != "" || s.ids == nil {
		s.ids = map[string]struct{}{}
	}
	s.epoch = epoch
}

func (s *selfParticipants) add(epoch, id string) {
	if id == "" {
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

// observeMessage records the sender id of one of our own (IsMe) messages.
func (s *selfParticipants) observeMessage(epoch string, m *gmproto.Message) {
	if m.GetSenderParticipant().GetIsMe() {
		s.add(epoch, m.GetParticipantID())
		s.add(epoch, m.GetSenderParticipant().GetID().GetParticipantID())
	}
}

// markReactions renames our own reactors "me", as senderOf does for IsMe messages, so bbd's
// sender === "me" check sees them. Call it after observing the message.
func (s *selfParticipants) markReactions(epoch string, nm *NormMessage) {
	for i := range nm.Reactions {
		if s.has(epoch, nm.Reactions[i].Sender) {
			nm.Reactions[i].Sender = "me"
		}
	}
}

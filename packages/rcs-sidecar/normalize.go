// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"strings"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// The normalized JSON shapes below are the sidecar's stable contract with the
// Node parent (bbd). They deliberately flatten libgm's protobuf types so that a
// monthly `go get -u` bump only touches the mapping here, never the parent.

// NormConversation is one row of GET /conversations.
type NormConversation struct {
	ConversationID         string   `json:"conversationID"`
	ProviderEpoch          string   `json:"providerEpoch"`
	Type                   string   `json:"type"` // "SMS" | "RCS" | "UNKNOWN"
	Name                   string   `json:"name"`
	Participants           []string `json:"participants"`
	IsGroup                bool     `json:"isGroup"`
	LastMessageSnippet     string   `json:"lastMessageSnippet"`
	LastMessageTimestampMs int64    `json:"lastMessageTimestampMs"`
	Unread                 bool     `json:"unread"`

	// LatestMessageID is the phone's own id for this conversation's newest message.
	//
	// THE WHOLE FORWARD-RECONCILE DESIGN RESTS ON THIS FIELD. It is the only thing that lets
	// the parent ask "has this conversation moved on without me?" without paging every
	// conversation every minute: compare it against the stored high-water mark and sweep only
	// on a mismatch. It has always been on the wire (Conversation.latestMessageID, field 17)
	// and was simply dropped on the floor here.
	//
	// The TIMESTAMP is not a substitute and must never be treated as one — measured on prod's
	// 4,475 cached rows, id order agrees with time order on 499/499 adjacent pairs among the
	// 500 newest but on only 912 of 4,495 pairs overall, with 831 rows carrying ids above
	// 15000 and 1970 timestamps. Empty when the phone did not supply it; the parent then falls
	// back to the timestamp and logs that the degraded branch fired.
	LatestMessageID string `json:"latestMessageID,omitempty"`

	// Status is the conversation-level status enum (ACTIVE / ARCHIVED / SPAM_FOLDER / …), so
	// the parent can tell an archived thread from an inbox one without a second round-trip.
	Status string `json:"status,omitempty"`
}

// NormAttachment describes one media part of a message. mediaID+decryptionKey
// are supplied to POST /media/{mediaID} to fetch and decrypt the bytes.
type NormAttachment struct {
	MediaID string `json:"mediaID"`
	// PartID is Google's ActionMessageID for this part of the message. Unlike MediaID it stays the
	// same when Google later replaces the part's media (the phone re-uploading our send, or a full
	// picture replacing a thumbnail), so bbd keeps one picture per part. Empty when Google sent none.
	PartID        string `json:"partID,omitempty"`
	MimeType      string `json:"mimeType"`
	FileName      string `json:"fileName"`
	SizeBytes     int64  `json:"sizeBytes,omitempty"`
	DecryptionKey string `json:"decryptionKey,omitempty"` // std-base64; required to download+decrypt
}

// NormReaction is one emoji reaction currently on a message, flattened to one
// entry per (emoji, participant).
//
// SNAPSHOT SEMANTICS: libgm carries reactions embedded in the message as a
// FULL current-state list (repeated ReactionEntry, each with a participant
// list) — NOT as add/remove deltas. So there is no per-reaction "action" field:
// a removed reaction simply disappears from the next message update's list. The
// parent should treat this list as the authoritative reaction set for the
// message and diff against its own prior state if it needs add/remove events.
type NormReaction struct {
	Emoji  string `json:"emoji"`
	Sender string `json:"sender"`
}

// NormMessage is one row of GET /conversations/{id}/messages and the payload of
// a "message" event line on GET /events.
type NormMessage struct {
	MessageID      string `json:"messageID"`
	ConversationID string `json:"conversationID"`
	Sender         string `json:"sender"`
	SenderIsMe     bool   `json:"senderIsMe"`
	Text           string `json:"text"`
	TimestampMs    int64  `json:"timestampMs"`
	Type           string `json:"type"`   // "SMS" | "MMS" | "RCS"
	Status         string `json:"status"` // sending|sent|delivered|read|failed|received
	StatusRaw      string `json:"statusRaw"`
	// TmpID is the client-supplied correlation token libgm echoes back on OUTBOUND (from-me)
	// message frames — the same tmpID we passed to /send{,-media}. It lets bbd match an async
	// delivery outcome (esp. a `failed` frame) back to the app's optimistic bubble by tempGuid.
	// Empty on inbound frames, and may be empty on later status-only updates of a message.
	TmpID string `json:"tmpID,omitempty"`
	// PhoneID identifies the physical phone on live events. It is diagnostic/correlation evidence,
	// not an id namespace: the same phone may be re-paired under a new ProviderEpoch.
	PhoneID string `json:"phoneID,omitempty"`
	// ProviderEpoch scopes every Google-owned conversation/message/media id to one durable
	// pairing. REST paths capture it before awaiting libgm; live paths stamp it while holding the
	// matching session-generation lock. Empty means the persisted session lacks safe evidence.
	ProviderEpoch string `json:"providerEpoch"`
	IsOld         bool   `json:"isOld"`
	// ReplyToMessageID is the message this one answers inline; empty when it is not a reply.
	ReplyToMessageID string           `json:"replyToMessageID,omitempty"`
	Attachments      []NormAttachment `json:"attachments"`
	Reactions        []NormReaction   `json:"reactions"`
}

// microToMillis converts libgm's microsecond epoch timestamps to milliseconds.
// (Verified: the connector reads message/conversation timestamps via
// time.UnixMicro — handlegmessages.go.)
func microToMillis(micros int64) int64 {
	if micros == 0 {
		return 0
	}
	return micros / 1000
}

func convTypeLabel(t gmproto.ConversationType) string {
	switch t {
	case gmproto.ConversationType_SMS:
		return "SMS"
	case gmproto.ConversationType_RCS:
		return "RCS"
	default:
		return "UNKNOWN"
	}
}

// msgTypeLabel maps Message.type (1=sms, 2=downloaded mms, 3=undownloaded mms,
// 4=rcs) to a short label.
func msgTypeLabel(t int64) string {
	switch t {
	case 1:
		return "SMS"
	case 2, 3:
		return "MMS"
	case 4:
		return "RCS"
	default:
		return "SMS"
	}
}

// shortStatus collapses the ~60-value MessageStatusType enum into the six stable
// strings the parent switches on. Anything unrecognized falls back by direction.
func shortStatus(s gmproto.MessageStatusType) string {
	switch s {
	case gmproto.MessageStatusType_OUTGOING_YET_TO_SEND,
		gmproto.MessageStatusType_OUTGOING_SENDING,
		gmproto.MessageStatusType_OUTGOING_RESENDING,
		gmproto.MessageStatusType_OUTGOING_SEND_AFTER_PROCESSING,
		gmproto.MessageStatusType_OUTGOING_AWAITING_RETRY,
		gmproto.MessageStatusType_OUTGOING_VALIDATING,
		gmproto.MessageStatusType_OUTGOING_SCHEDULED,
		gmproto.MessageStatusType_OUTGOING_DRAFT:
		return "sending"
	case gmproto.MessageStatusType_OUTGOING_COMPLETE,
		gmproto.MessageStatusType_OUTGOING_NOT_DELIVERED_YET:
		return "sent"
	case gmproto.MessageStatusType_OUTGOING_DELIVERED:
		return "delivered"
	case gmproto.MessageStatusType_OUTGOING_DISPLAYED,
		gmproto.MessageStatusType_INCOMING_DISPLAYED:
		return "read"
	case gmproto.MessageStatusType_OUTGOING_FAILED_GENERIC,
		gmproto.MessageStatusType_OUTGOING_FAILED_EMERGENCY_NUMBER,
		gmproto.MessageStatusType_OUTGOING_CANCELED,
		gmproto.MessageStatusType_OUTGOING_FAILED_TOO_LARGE,
		gmproto.MessageStatusType_OUTGOING_FAILED_RECIPIENT_LOST_RCS,
		gmproto.MessageStatusType_OUTGOING_FAILED_NO_RETRY_NO_FALLBACK,
		gmproto.MessageStatusType_OUTGOING_FAILED_RECIPIENT_DID_NOT_DECRYPT,
		gmproto.MessageStatusType_OUTGOING_FAILED_RECIPIENT_LOST_ENCRYPTION,
		gmproto.MessageStatusType_OUTGOING_FAILED_RECIPIENT_DID_NOT_DECRYPT_NO_MORE_RETRY,
		gmproto.MessageStatusType_INCOMING_DOWNLOAD_FAILED,
		gmproto.MessageStatusType_INCOMING_DOWNLOAD_FAILED_TOO_LARGE,
		gmproto.MessageStatusType_INCOMING_FAILED_TO_DECRYPT:
		return "failed"
	}
	// Everything else: incoming statuses (100-114), tombstones (200+), unknown.
	if s >= 100 {
		return "received"
	}
	return "sent"
}

// conversationParticipants lists the members other than me, by name, else number, else id.
//
// Google adds hidden ("fake") members to some chats; one-to-one business chats can carry a hidden
// copy of the owner, so the owner's own name showed in their titles. mautrix-gmessages leaves hidden
// members out ("Ignoring fake participant", pkg/connector/chatinfo.go). So do we, but only while at
// least one visible member other than me remains: a chat whose other members are all hidden keeps
// them, so its title never goes blank.
func conversationParticipants(c *gmproto.Conversation) []string {
	var others []*gmproto.Participant
	hasVisibleOther := false
	for _, p := range c.GetParticipants() {
		if p.GetIsMe() {
			continue
		}
		others = append(others, p)
		if p.GetIsVisible() {
			hasVisibleOther = true
		}
	}
	participants := []string{}
	for _, p := range others {
		if hasVisibleOther && !p.GetIsVisible() {
			continue
		}
		if name := p.GetFullName(); name != "" {
			participants = append(participants, name)
			continue
		}
		if num := p.GetFormattedNumber(); num != "" {
			participants = append(participants, num)
			continue
		}
		participants = append(participants, p.GetID().GetParticipantID())
	}
	return participants
}

func normalizeConversation(c *gmproto.Conversation) NormConversation {
	participants := conversationParticipants(c)
	return NormConversation{
		ConversationID:         c.GetConversationID(),
		Type:                   convTypeLabel(c.GetType()),
		Name:                   c.GetName(),
		Participants:           participants,
		IsGroup:                c.GetIsGroupChat(),
		LastMessageSnippet:     oneLine(c.GetLatestMessage().GetDisplayContent()),
		LastMessageTimestampMs: microToMillis(c.GetLastMessageTimestamp()),
		Unread:                 c.GetUnread(),
		LatestMessageID:        c.GetLatestMessageID(),
		Status:                 c.GetStatus().String(),
	}
}

// normalizeMessage flattens a *gmproto.Message (from FetchMessages or a wrapped
// event) into the stable NormMessage. Works for both because WrappedMessage
// embeds *gmproto.Message.
func normalizeMessage(m *gmproto.Message) NormMessage {
	return NormMessage{
		MessageID:        m.GetMessageID(),
		ConversationID:   m.GetConversationID(),
		Sender:           senderOf(m),
		SenderIsMe:       m.GetSenderParticipant().GetIsMe(),
		Text:             messageText(m),
		TimestampMs:      microToMillis(m.GetTimestamp()),
		Type:             msgTypeLabel(m.GetType()),
		Status:           shortStatus(m.GetMessageStatus().GetStatus()),
		StatusRaw:        m.GetMessageStatus().GetStatus().String(),
		TmpID:            m.GetTmpID(),
		ReplyToMessageID: m.GetReplyMessage().GetMessageID(),
		Attachments:      attachmentsOf(m),
		Reactions:        reactionsOf(m),
	}
}

// reactionsOf flattens a message's embedded reaction list (a full current-state
// snapshot) into one NormReaction per (emoji, participant). Emoji resolution
// mirrors the connector (handlegmessages.go): CUSTOM keeps the unicode string,
// EMOTIFY is surfaced as ":custom:", and the standard reaction types map through
// the EmojiType.Unicode() table; an empty/unknown mapping is skipped.
func reactionsOf(m *gmproto.Message) []NormReaction {
	out := []NormReaction{}
	for _, re := range m.GetReactions() {
		data := re.GetData()
		var emoji string
		switch data.GetType() {
		case gmproto.EmojiType_EMOTIFY:
			emoji = ":custom:"
		case gmproto.EmojiType_CUSTOM:
			emoji = data.GetUnicode()
		default:
			emoji = data.GetType().Unicode()
		}
		if emoji == "" {
			continue
		}
		for _, participant := range re.GetParticipantIDs() {
			out = append(out, NormReaction{Emoji: emoji, Sender: participant})
		}
	}
	return out
}

// normalizeWrapped is normalizeMessage plus the IsOld flag that only the event
// path carries (inbound events set IsOld for backfilled history).
func normalizeWrapped(w *libgm.WrappedMessage) NormMessage {
	nm := normalizeMessage(w.Message)
	nm.IsOld = w.IsOld
	return nm
}

func attachmentsOf(m *gmproto.Message) []NormAttachment {
	out := []NormAttachment{}
	for _, info := range m.GetMessageInfo() {
		mc := info.GetMediaContent()
		if mc == nil || mc.GetMediaID() == "" {
			continue
		}
		att := NormAttachment{
			MediaID:   mc.GetMediaID(),
			PartID:    info.GetActionMessageID(),
			MimeType:  mc.GetMimeType(),
			FileName:  mc.GetMediaName(),
			SizeBytes: mc.GetSize(),
		}
		if key := mc.GetDecryptionKey(); len(key) > 0 {
			att.DecryptionKey = stdB64(key)
		}
		out = append(out, att)
	}
	return out
}

func messageText(m *gmproto.Message) string {
	var sb strings.Builder
	for _, info := range m.GetMessageInfo() {
		if c := info.GetMessageContent().GetContent(); c != "" {
			if sb.Len() > 0 {
				sb.WriteByte(' ')
			}
			sb.WriteString(c)
		}
	}
	return sb.String()
}

func senderOf(m *gmproto.Message) string {
	if p := m.GetSenderParticipant(); p != nil {
		if p.GetIsMe() {
			return "me"
		}
		if n := p.GetFullName(); n != "" {
			return n
		}
		if num := p.GetFormattedNumber(); num != "" {
			return num
		}
	}
	return m.GetParticipantID()
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

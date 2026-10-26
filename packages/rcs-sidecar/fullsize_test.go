// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func fullPart(partID string) *gmproto.MessageInfo {
	return &gmproto.MessageInfo{ActionMessageID: &partID, Data: &gmproto.MessageInfo_MediaContent{
		MediaContent: &gmproto.MediaContent{MediaID: "media-" + partID, ThumbnailMediaID: "thumb-" + partID, MimeType: "image/jpeg"},
	}}
}

func previewPart(partID string) *gmproto.MessageInfo {
	return &gmproto.MessageInfo{ActionMessageID: &partID, Data: &gmproto.MessageInfo_MediaContent{
		MediaContent: &gmproto.MediaContent{ThumbnailMediaID: "thumb-" + partID, MimeType: "image/png"},
	}}
}

func inlinePart(partID string) *gmproto.MessageInfo {
	return &gmproto.MessageInfo{ActionMessageID: &partID, Data: &gmproto.MessageInfo_MediaContent{
		MediaContent: &gmproto.MediaContent{MediaData: []byte{1, 2, 3}},
	}}
}

func notReadyPart(partID string) *gmproto.MessageInfo {
	return &gmproto.MessageInfo{ActionMessageID: &partID, Data: &gmproto.MessageInfo_MediaContent{
		MediaContent: &gmproto.MediaContent{MimeType: "image/png"},
	}}
}

func pictureMessage(id string, sent time.Time, parts ...*gmproto.MessageInfo) *gmproto.Message {
	return &gmproto.Message{MessageID: id, ConversationID: "conversation-1", Timestamp: sent.UnixMicro(), MessageInfo: parts}
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// recordingRequester returns a requester whose worker sends each request's key to the channel.
func recordingRequester(clock *fakeClock) (*fullSizeRequester, chan fullSizeKey) {
	calls := make(chan fullSizeKey, 128)
	r := newFullSizeRequester(zerolog.Nop(), func(job fullSizeJob) error {
		calls <- job.key
		return nil
	}, clock.Now)
	r.gap = 0 // TestFullSizeRequesterSpacesRequests covers the gap
	return r, calls
}

// withoutWorker keeps observe from starting the worker, so queued jobs stay in the queue.
func withoutWorker(r *fullSizeRequester) *fullSizeRequester {
	r.startOnce.Do(func() {})
	return r
}

func expectCalls(t *testing.T, calls <-chan fullSizeKey, want ...fullSizeKey) {
	t.Helper()
	for _, w := range want {
		select {
		case got := <-calls:
			if got != w {
				t.Fatalf("full-size request for %+v, want %+v", got, w)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("no full-size request for %+v", w)
		}
	}
	select {
	case got := <-calls:
		t.Fatalf("unexpected full-size request for %+v", got)
	case <-time.After(100 * time.Millisecond):
	}
}

// queued counts the requests waiting in both queues.
func queued(r *fullSizeRequester) int {
	return len(r.queue) + len(r.liveQueue)
}

// expectCallSet is expectCalls for requests from both queues, whose order depends on timing.
func expectCallSet(t *testing.T, calls <-chan fullSizeKey, want ...fullSizeKey) {
	t.Helper()
	got := map[fullSizeKey]bool{}
	for range want {
		select {
		case key := <-calls:
			got[key] = true
		case <-time.After(2 * time.Second):
			t.Fatalf("got requests %v, want %v", got, want)
		}
	}
	for _, w := range want {
		if !got[w] {
			t.Fatalf("got requests %v, want %v", got, want)
		}
	}
	expectCalls(t, calls)
}

func (r *fullSizeRequester) snapshot() fullSizeCounts {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counts
}

var testNow = time.Date(2026, 10, 23, 18, 0, 0, 0, time.UTC)

func TestClassifyMediaPartFollowsUpstreamOrder(t *testing.T) {
	cases := []struct {
		name string
		mc   *gmproto.MediaContent
		want mediaPartKind
	}{
		{"full id wins over a preview", fullPart("p").GetMediaContent(), mediaPartFull},
		{"preview only", previewPart("p").GetMediaContent(), mediaPartPreview},
		{"inline data only", inlinePart("p").GetMediaContent(), mediaPartInline},
		{"nothing yet", notReadyPart("p").GetMediaContent(), mediaPartNotReady},
	}
	for _, c := range cases {
		if got := classifyMediaPart(c.mc); got != c.want {
			t.Errorf("%s: kind %d, want %d", c.name, got, c.want)
		}
	}
}

func TestFullSizeRequesterAsksOnceForEachPreviewPart(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	defer r.close()
	m := pictureMessage("message-1", testNow, fullPart("part-1"), previewPart("part-2"), inlinePart("part-3"), notReadyPart("part-4"))

	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls, fullSizeKey{messageID: "message-1", partID: "part-2"})
	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls)

	want := fullSizeCounts{partsFull: 2, partsPreview: 2, partsInline: 2, partsNotReady: 2, requested: 1, deduped: 1}
	waitForCounts(t, r, want)
}

// waitForCounts waits briefly, because the worker counts a request just after it returns.
func waitForCounts(t *testing.T, r *fullSizeRequester, want fullSizeCounts) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for r.snapshot() != want {
		if time.Now().After(deadline) {
			t.Fatalf("counts = %+v, want %+v", r.snapshot(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestFullSizeRequesterHourlyLimitAndReset(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	defer r.close()
	r.perHour = 2

	for _, id := range []string{"message-1", "message-2", "message-3"} {
		r.observe(pictureMessage(id, testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	}
	expectCalls(t, calls, fullSizeKey{"message-1", "part"}, fullSizeKey{"message-2", "part"})
	if c := r.snapshot(); c.limited != 1 {
		t.Fatalf("limited = %d, want 1", c.limited)
	}

	// A limited part is not remembered: seen again in the next hour, it is asked for.
	clock.advance(time.Hour)
	r.observe(pictureMessage("message-3", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	expectCalls(t, calls, fullSizeKey{"message-3", "part"})
}

func TestFullSizeRequesterSweepWindow(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	defer r.close()

	r.observe(pictureMessage("old", testNow.Add(-31*24*time.Hour), previewPart("part")), providerIdentitySnapshot{}, false)
	r.observe(pictureMessage("undated", time.UnixMicro(0), previewPart("part")), providerIdentitySnapshot{}, false)
	r.observe(pictureMessage("recent", testNow.Add(-29*24*time.Hour), previewPart("part")), providerIdentitySnapshot{}, false)
	r.observe(pictureMessage("old-live", testNow.Add(-31*24*time.Hour), previewPart("part")), providerIdentitySnapshot{}, true)
	// A history and a live request: live is served first unless the worker already took the other.
	expectCallSet(t, calls, fullSizeKey{"recent", "part"}, fullSizeKey{"old-live", "part"})
	if c := r.snapshot(); c.tooOld != 2 {
		t.Fatalf("tooOld = %d, want 2", c.tooOld)
	}
}

func TestFullSizeRequesterNeedsBothIDs(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	defer r.close()

	r.observe(pictureMessage("", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	r.observe(pictureMessage("message-1", testNow, previewPart("")), providerIdentitySnapshot{}, true)
	expectCalls(t, calls)
	if c := r.snapshot(); c.partsPreview != 2 {
		t.Fatalf("partsPreview = %d, want 2", c.partsPreview)
	}
}

func TestFullSizeRequesterFullQueueCountsLimited(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, _ := recordingRequester(clock)
	r.liveQueue = make(chan fullSizeJob, 1)
	withoutWorker(r)

	r.observe(pictureMessage("message-1", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	r.observe(pictureMessage("message-2", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	if c := r.snapshot(); c.limited != 1 || len(r.liveQueue) != 1 {
		t.Fatalf("limited = %d, queued = %d; want 1 and 1", c.limited, len(r.liveQueue))
	}
	// The part that did not fit is not remembered, so it can be asked for later.
	if _, ok := r.asked[fullSizeKey{"message-2", "part"}]; ok {
		t.Fatal("a part dropped by the full queue was remembered as asked")
	}
}

func TestFullSizeRequesterForgetsOldestAskedPart(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, _ := recordingRequester(clock)
	withoutWorker(r)
	r.askedLimit = 2

	for _, id := range []string{"message-1", "message-2", "message-3", "message-1"} {
		r.observe(pictureMessage(id, testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	}
	if c := r.snapshot(); c.deduped != 0 || queued(r) != 4 || len(r.asked) != 2 {
		t.Fatalf("deduped = %d, queued = %d, remembered = %d; want 0, 4, 2", c.deduped, queued(r), len(r.asked))
	}
}

func TestFullSizeRequesterCountsFailures(t *testing.T) {
	clock := &fakeClock{now: testNow}
	done := make(chan struct{}, 1)
	r := newFullSizeRequester(zerolog.Nop(), func(fullSizeJob) error {
		defer func() { done <- struct{}{} }()
		return errors.New("phone did not answer")
	}, clock.Now)
	defer r.close()

	r.observe(pictureMessage("message-1", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the request never ran")
	}
	waitForCounts(t, r, fullSizeCounts{partsPreview: 1, failed: 1})
}

func TestFullSizeRequesterStopsAfterClose(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	r.close()

	r.observe(pictureMessage("message-1", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	expectCalls(t, calls)
}

func TestFullSizeRequesterRetriesAFailureOnceAfterAnHour(t *testing.T) {
	clock := &fakeClock{now: testNow}
	calls := make(chan fullSizeKey, 16)
	r := newFullSizeRequester(zerolog.Nop(), func(job fullSizeJob) error {
		calls <- job.key
		return errors.New("phone did not answer")
	}, clock.Now)
	r.gap = 0
	defer r.close()
	m := pictureMessage("message-1", testNow, previewPart("part"))
	key := fullSizeKey{"message-1", "part"}

	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls, key)
	waitForCounts(t, r, fullSizeCounts{partsPreview: 1, failed: 1})

	clock.advance(59 * time.Minute)
	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls)

	clock.advance(time.Minute)
	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls, key)
	waitForCounts(t, r, fullSizeCounts{partsPreview: 3, failed: 2, deduped: 1})

	clock.advance(2 * time.Hour)
	r.observe(m, providerIdentitySnapshot{}, true)
	expectCalls(t, calls)
}

func TestFullSizeRequesterCountsTimeoutsApart(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r := newFullSizeRequester(zerolog.Nop(), func(fullSizeJob) error { return errRPCTimeout }, clock.Now)
	defer r.close()

	r.observe(pictureMessage("message-1", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	waitForCounts(t, r, fullSizeCounts{partsPreview: 1, timedOut: 1})
}

func TestFullSizeRequesterCountsArrivalsByDirection(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, calls := recordingRequester(clock)
	defer r.close()
	// Ours by status alone, as Google sends our messages without IsMe; and someone else's.
	own := func(part *gmproto.MessageInfo) *gmproto.Message {
		m := pictureMessage("own", testNow, part)
		m.MessageStatus = &gmproto.MessageStatus{Status: gmproto.MessageStatusType_OUTGOING_DELIVERED}
		return m
	}
	incoming := func(part *gmproto.MessageInfo) *gmproto.Message {
		m := pictureMessage("incoming", testNow, part)
		m.MessageStatus = &gmproto.MessageStatus{Status: gmproto.MessageStatusType_INCOMING_COMPLETE}
		return m
	}

	r.observe(own(previewPart("part")), providerIdentitySnapshot{}, true)
	r.observe(incoming(previewPart("part")), providerIdentitySnapshot{}, true)
	expectCalls(t, calls, fullSizeKey{"own", "part"}, fullSizeKey{"incoming", "part"})
	for range 2 {
		r.observe(own(fullPart("part")), providerIdentitySnapshot{}, true)
		r.observe(incoming(fullPart("part")), providerIdentitySnapshot{}, true)
	}
	// A full picture nobody asked for is not an arrival.
	r.observe(pictureMessage("never-asked", testNow, fullPart("part")), providerIdentitySnapshot{}, true)
	waitForCounts(t, r, fullSizeCounts{
		partsPreview: 2, partsFull: 5, requested: 2, arrivedOwn: 1, arrivedIncoming: 1,
	})
}

func TestFullSizeRequesterSpacesRequests(t *testing.T) {
	clock := &fakeClock{now: testNow}
	var mu sync.Mutex
	var events []string
	record := func(event string) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, event)
	}
	r := newFullSizeRequester(zerolog.Nop(), func(job fullSizeJob) error {
		record("request " + job.key.messageID)
		return nil
	}, clock.Now)
	r.gap = 30 * time.Second
	r.after = func(d time.Duration) <-chan time.Time {
		record("wait " + d.String())
		ready := make(chan time.Time, 1)
		ready <- time.Time{}
		return ready
	}
	defer r.close()

	r.observe(pictureMessage("message-1", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	r.observe(pictureMessage("message-2", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	deadline := time.Now().Add(2 * time.Second)
	for {
		mu.Lock()
		n := len(events)
		mu.Unlock()
		if n >= 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	// The first request goes at once; the second only after the full gap.
	want := []string{"request message-1", "wait 30s", "request message-2"}
	if len(events) < len(want) || fmt.Sprint(events[:len(want)]) != fmt.Sprint(want) {
		t.Fatalf("events = %v, want them to start %v", events, want)
	}
}

func TestFullSizeRequesterHourIsRolling(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, _ := recordingRequester(clock)
	withoutWorker(r)
	ask := func(id string) {
		r.observe(pictureMessage(id, clock.Now(), previewPart("part")), providerIdentitySnapshot{}, true)
	}

	ask("first")
	clock.advance(59 * time.Minute)
	for i := range 29 {
		ask(fmt.Sprintf("late-%d", i))
	}
	ask("over-the-cap")
	if c := r.snapshot(); c.limited != 1 || queued(r) != 30 {
		t.Fatalf("limited = %d, queued = %d; want 1 and 30", c.limited, queued(r))
	}
	// Two minutes later only the first request has left the hour.
	clock.advance(2 * time.Minute)
	ask("fits")
	ask("still-over")
	if c := r.snapshot(); c.limited != 2 || queued(r) != 31 {
		t.Fatalf("limited = %d, queued = %d; want 2 and 31", c.limited, queued(r))
	}
}

func TestFullSizeRequesterKeepsRoomForLiveFrames(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, _ := recordingRequester(clock)
	withoutWorker(r)
	ask := func(id string, live bool) {
		r.observe(pictureMessage(id, testNow, previewPart("part")), providerIdentitySnapshot{}, live)
	}

	for i := range 21 {
		ask(fmt.Sprintf("history-%d", i), false)
	}
	if c := r.snapshot(); c.limited != 1 || queued(r) != 20 {
		t.Fatalf("history: limited = %d, queued = %d; want 1 and 20", c.limited, queued(r))
	}
	for i := range 11 {
		ask(fmt.Sprintf("live-%d", i), true)
	}
	if c := r.snapshot(); c.limited != 2 || queued(r) != 30 {
		t.Fatalf("live: limited = %d, queued = %d; want 2 and 30", c.limited, queued(r))
	}
}

func TestFullSizeRequesterServesLiveFramesFirst(t *testing.T) {
	clock := &fakeClock{now: testNow}
	calls := make(chan fullSizeKey, 64)
	gate := make(chan struct{})
	first := true
	r := newFullSizeRequester(zerolog.Nop(), func(job fullSizeJob) error {
		calls <- job.key
		if first {
			first = false
			<-gate
		}
		return nil
	}, clock.Now)
	r.gap = 0
	defer r.close()
	history := func(id string) {
		r.observe(pictureMessage(id, testNow, previewPart("part")), providerIdentitySnapshot{}, false)
	}

	// The worker is busy with the first history request while 19 more and ten live requests queue.
	history("history-0")
	expectCalls(t, calls, fullSizeKey{"history-0", "part"})
	for i := 1; i < 20; i++ {
		history(fmt.Sprintf("history-%d", i))
	}
	for i := range 10 {
		r.observe(pictureMessage(fmt.Sprintf("live-%d", i), testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	}
	close(gate)
	// A choice that only favoured live jobs by chance would pass ten draws in a row about once in 1,000.
	for i := range 10 {
		select {
		case got := <-calls:
			if got.messageID != fmt.Sprintf("live-%d", i) {
				t.Fatalf("request %d was %+v, want every live request ahead of history", i+1, got)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("only %d requests after the first one", i)
		}
	}
}

func TestFullSizeRequesterServesALiveJobThatArrivesDuringTheGap(t *testing.T) {
	clock := &fakeClock{now: testNow}
	calls := make(chan fullSizeKey, 16)
	r := newFullSizeRequester(zerolog.Nop(), func(job fullSizeJob) error {
		calls <- job.key
		return nil
	}, clock.Now)
	r.gap = 30 * time.Second
	waiting, release := make(chan struct{}, 4), make(chan time.Time)
	r.after = func(time.Duration) <-chan time.Time {
		waiting <- struct{}{}
		return release
	}
	defer r.close()
	history := func(id string) {
		r.observe(pictureMessage(id, testNow, previewPart("part")), providerIdentitySnapshot{}, false)
	}

	// Every wait is bounded, so a worker that never waits fails the test instead of hanging it.
	awaitGap := func() {
		t.Helper()
		select {
		case <-waiting:
		case <-time.After(2 * time.Second):
			t.Fatal("the worker did not wait out the gap")
		}
	}
	endGap := func() {
		t.Helper()
		select {
		case release <- time.Time{}:
		case <-time.After(2 * time.Second):
			t.Fatal("the worker was not waiting out the gap")
		}
	}

	history("history-1")
	expectCalls(t, calls, fullSizeKey{"history-1", "part"})
	history("history-2")
	awaitGap() // the worker is waiting out the gap after history-1
	r.observe(pictureMessage("live", testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	endGap()
	expectCalls(t, calls, fullSizeKey{"live", "part"})
	awaitGap()
	endGap()
	expectCalls(t, calls, fullSizeKey{"history-2", "part"})
}

func TestFullSizeRequesterCountsOnlyHistoryAgainstItsCap(t *testing.T) {
	clock := &fakeClock{now: testNow}
	r, _ := recordingRequester(clock)
	withoutWorker(r)

	for i := range 15 {
		r.observe(pictureMessage(fmt.Sprintf("live-%d", i), testNow, previewPart("part")), providerIdentitySnapshot{}, true)
	}
	for i := range 16 {
		r.observe(pictureMessage(fmt.Sprintf("history-%d", i), testNow, previewPart("part")), providerIdentitySnapshot{}, false)
	}
	// Live requests do not use up history's 20: the 16th history request meets the cap of 30 in all.
	if c := r.snapshot(); c.limited != 1 || len(r.liveQueue) != 15 || len(r.queue) != 15 {
		t.Fatalf("limited = %d, live queued = %d, history queued = %d; want 1, 15, 15",
			c.limited, len(r.liveQueue), len(r.queue))
	}
}

func TestFullSizeRequesterCloseReportsThePartialHour(t *testing.T) {
	clock := &fakeClock{now: testNow}
	var buf bytes.Buffer
	r := newFullSizeRequester(zerolog.New(&buf), func(fullSizeJob) error { return nil }, clock.Now)
	withoutWorker(r)

	r.observe(pictureMessage("message-1", testNow, fullPart("a")), providerIdentitySnapshot{}, true)
	r.close()
	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil || line["parts_full"] != 1.0 {
		t.Fatalf("close did not report the hour so far: %v (%s)", err, buf.String())
	}
	buf.Reset()
	r.close()
	if buf.Len() != 0 {
		t.Fatalf("a second close reported again: %s", buf.String())
	}
}

// The report line is what bbd forwards: a fixed sentence and these number fields only. bbd's
// FORWARDED_SIDECAR_MESSAGES and FORWARDED_SIDECAR_FIELDS list the same names.
func TestFullSizeReportLine(t *testing.T) {
	clock := &fakeClock{now: testNow}
	var buf bytes.Buffer
	r := newFullSizeRequester(zerolog.New(&buf), func(fullSizeJob) error { return nil }, clock.Now)
	withoutWorker(r)

	r.report()
	if buf.Len() != 0 {
		t.Fatalf("an empty hour was reported: %s", buf.String())
	}
	r.observe(pictureMessage("message-1", testNow, fullPart("a"), previewPart("b"), inlinePart("c"), notReadyPart("d")), providerIdentitySnapshot{}, true)
	r.report()

	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil {
		t.Fatalf("report is not one log line: %v (%s)", err, buf.String())
	}
	want := map[string]any{
		"level": "warn", "message": "RCS picture parts in the last hour",
		"parts_full": 1.0, "parts_preview": 1.0, "parts_inline": 1.0, "parts_not_ready": 1.0,
		"fullsize_requested": 0.0, "fullsize_failed": 0.0, "fullsize_timed_out": 0.0,
		"fullsize_deduped": 0.0, "fullsize_limited": 0.0, "fullsize_too_old": 0.0,
		"fullsize_arrived_own": 0.0, "fullsize_arrived_incoming": 0.0,
	}
	if len(line) != len(want) {
		t.Fatalf("report fields = %v, want exactly %v", line, want)
	}
	for k, v := range want {
		if line[k] != v {
			t.Fatalf("report field %s = %v, want %v (line %v)", k, line[k], v, line)
		}
	}
	buf.Reset()
	r.report()
	if buf.Len() != 0 {
		t.Fatalf("counts were not reset after a report: %s", buf.String())
	}
}

// ---- bridge wiring ----

func bridgeWithFullSizeSeam(t *testing.T, generation uint64) (*Bridge, chan fullSizeKey) {
	t.Helper()
	b := NewBridge(zerolog.Nop(), "")
	b.fullSize.gap = 0 // so a wrong extra request shows at once; TestFullSizeRequesterSpacesRequests covers the gap
	t.Cleanup(b.fullSize.close)
	b.mu.Lock()
	b.sessionGeneration = generation
	b.providerEpoch = "gpe1_current"
	b.mu.Unlock()
	calls := make(chan fullSizeKey, 16)
	b.fullSizeFn = func(messageID, actionMessageID string) (*gmproto.GetFullSizeImageResponse, error) {
		calls <- fullSizeKey{messageID: messageID, partID: actionMessageID}
		return &gmproto.GetFullSizeImageResponse{}, nil
	}
	return b, calls
}

func TestLiveFrameAsksForFullSizeImageOfItsPreviewPart(t *testing.T) {
	b, calls := bridgeWithFullSizeSeam(t, 7)
	subID, events := b.Subscribe()
	defer b.Unsubscribe(subID)

	b.handleEvent(7, &libgm.WrappedMessage{Message: pictureMessage("message-1", time.Now(), previewPart("part-1"))})
	expectCalls(t, calls, fullSizeKey{"message-1", "part-1"})

	// The preview itself is not emitted.
	select {
	case line := <-events:
		var event struct {
			Kind        string           `json:"kind"`
			Attachments []NormAttachment `json:"attachments"`
		}
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatal(err)
		}
		if event.Kind != "message" || len(event.Attachments) != 0 {
			t.Fatalf("event = %+v, want a message with no attachments", event)
		}
	case <-time.After(time.Second):
		t.Fatal("the message was not broadcast")
	}

	// A frame from a replaced session neither broadcasts nor asks.
	b.handleEvent(6, &libgm.WrappedMessage{Message: pictureMessage("message-2", time.Now(), previewPart("part-1"))})
	expectCalls(t, calls)
}

func TestReplayedFrameAsksOnlyWithinTheSweepWindow(t *testing.T) {
	b, calls := bridgeWithFullSizeSeam(t, 7)

	b.handleEvent(7, &libgm.WrappedMessage{IsOld: true, Message: pictureMessage("old", time.Now().Add(-40*24*time.Hour), previewPart("part"))})
	b.handleEvent(7, &libgm.WrappedMessage{IsOld: true, Message: pictureMessage("recent", time.Now().Add(-2*24*time.Hour), previewPart("part"))})
	expectCalls(t, calls, fullSizeKey{"recent", "part"})
}

func TestFetchedPageAsksOnlyForRecentPreviewParts(t *testing.T) {
	b, calls := bridgeWithFullSizeSeam(t, 7)
	b.fetchMsgsFn = func(string, int64, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		return &gmproto.ListMessagesResponse{Messages: []*gmproto.Message{
			pictureMessage("recent", time.Now().Add(-2*24*time.Hour), previewPart("part")),
			pictureMessage("old", time.Now().Add(-40*24*time.Hour), previewPart("part")),
		}}, nil
	}

	messages, _, _, _, err := b.FetchMessages("conversation-1", 2, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	expectCalls(t, calls, fullSizeKey{"recent", "part"})
	for _, m := range messages {
		if len(m.Attachments) != 0 {
			t.Fatalf("a preview was emitted as an attachment: %+v", m)
		}
	}
}

func TestFullSizeRequestIsRefusedAfterThePairingChanged(t *testing.T) {
	b, calls := bridgeWithFullSizeSeam(t, 7)
	stale := b.captureProviderIdentity()
	b.mu.Lock()
	b.sessionGeneration = 8
	b.mu.Unlock()

	err := b.requestFullSizeImage(fullSizeJob{key: fullSizeKey{"message-1", "part"}, identity: stale})
	if !errors.Is(err, errSessionIdentityChanged) {
		t.Fatalf("err = %v, want errSessionIdentityChanged", err)
	}
	expectCalls(t, calls)
}

func TestFullSizeRequestIsOneShortCallWithoutTheAuthLadder(t *testing.T) {
	b, _ := bridgeWithFullSizeSeam(t, 7)
	reconnects := 0
	b.reconnectFn = func() (bool, error) { reconnects++; return true, nil }
	b.settleFn = func() bool { return true }
	calls := 0
	b.fullSizeFn = func(string, string) (*gmproto.GetFullSizeImageResponse, error) {
		calls++
		return nil, events.ErrInvalidCredentials
	}
	job := fullSizeJob{key: fullSizeKey{"message-1", "part"}, identity: b.captureProviderIdentity()}

	if err := b.requestFullSizeImage(job); !errors.Is(err, events.ErrInvalidCredentials) {
		t.Fatalf("err = %v, want the auth error itself", err)
	}
	if calls != 1 || reconnects != 0 {
		t.Fatalf("calls = %d, reconnects = %d; want one call and no token refresh", calls, reconnects)
	}

	release := make(chan struct{})
	defer close(release)
	b.fullSizeTimeoutOverride = 20 * time.Millisecond
	b.fullSizeFn = func(string, string) (*gmproto.GetFullSizeImageResponse, error) {
		<-release
		return nil, nil
	}
	start := time.Now()
	if err := b.requestFullSizeImage(job); !errors.Is(err, errRPCTimeout) {
		t.Fatalf("err = %v, want errRPCTimeout from the request's own deadline", err)
	}
	// The shared RPC deadline would also time out, but only after 30 s.
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("the request took %v: it did not use its own deadline", elapsed)
	}
}

// bbd gives the child 12 s after SIGTERM before SIGKILL; a full-size request must end well inside it.
func TestFullSizeRequestDeadlineFitsBbdStopGrace(t *testing.T) {
	b := NewBridge(zerolog.Nop(), "")
	if got := b.fullSizeDeadline(); got != 5*time.Second || got >= 12*time.Second {
		t.Fatalf("full-size deadline = %v, want 5s, inside bbd's 12s stop grace", got)
	}
}

func TestShutdownDoesNotWaitForAFullSizeRequest(t *testing.T) {
	b, _ := bridgeWithFullSizeSeam(t, 7)
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	b.fullSizeFn = func(string, string) (*gmproto.GetFullSizeImageResponse, error) {
		close(entered)
		<-release
		return nil, nil
	}
	job := fullSizeJob{key: fullSizeKey{"message-1", "part"}, identity: b.captureProviderIdentity()}
	go func() { _ = b.requestFullSizeImage(job) }()
	<-entered

	done := make(chan struct{})
	go func() {
		b.Shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown waited for a full-size request still in flight")
	}
	if err := b.requestFullSizeImage(job); !errors.Is(err, errMutationAdmissionClosed) {
		t.Fatalf("after shutdown err = %v, want errMutationAdmissionClosed", err)
	}
}

func TestShutdownStopsFullSizeRequests(t *testing.T) {
	b, calls := bridgeWithFullSizeSeam(t, 7)
	b.Shutdown()
	select {
	case <-b.fullSize.stop:
	default:
		t.Fatal("Shutdown did not stop the full-size requester")
	}

	b.fullSize.observe(pictureMessage("message-1", time.Now(), previewPart("part")), b.captureProviderIdentity(), true)
	expectCalls(t, calls)
}

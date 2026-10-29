// SPDX-License-Identifier: AGPL-3.0-or-later
package main

import (
	"errors"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Google sends a large picture as a preview first: its MediaContent carries a ThumbnailMediaID and
// no MediaID. The full picture comes only after a client asks for it with GetFullSizeImage, and then
// arrives as an update of the same message, under the same part (ActionMessageID), with a MediaID.
// Upstream mautrix-gmessages does the same for incoming and phone-sent messages
// (pkg/connector/handlegmessages.go, convertGoogleMedia and requestFullMedia). attachmentsOf keeps
// only parts with a MediaID, so without asking, a large picture is never stored. The preview itself
// is never emitted: bbd lists a part only once its full picture arrives.

const (
	// Each request makes the phone upload one full picture, so requests are capped in any rolling
	// hour. History (sweeps, backfill and replays) may use only part of the cap, so that after a
	// deploy a new picture is still asked for while history is being re-read.
	fullSizeRequestsPerHour = 30
	fullSizeHistoryPerHour  = 20
	// The request's answer carries nothing we use, so it gets a short deadline of its own: a call
	// still running at shutdown must not outlast the grace bbd gives the child (12 s).
	fullSizeRequestDeadline = 5 * time.Second
	// Requests run one at a time, at least this far apart, so the phone is never asked for a burst
	// of uploads while it also has to answer the long-poll's pings.
	fullSizeRequestGap = 30 * time.Second
	// A request that failed or timed out is asked again once: the next time a frame, sweep or
	// backfill shows the part, at least this long after the failure. There is no timer.
	fullSizeRetryAfter = time.Hour
	// Sweeps and backfill ask only for messages this recent. New live frames always ask.
	fullSizeSweepWindow = 30 * 24 * time.Hour
	// The parts remembered as asked in one helper run; the oldest is forgotten first.
	fullSizeAskedLimit = 4096
	// Requests waiting for the single worker, per queue (live and history).
	fullSizeQueueLimit = 64
	// The counts line is logged this often, and only when something was counted.
	fullSizeReportInterval = time.Hour
)

type mediaPartKind int

const (
	mediaPartFull     mediaPartKind = iota // has a MediaID; attachmentsOf emits it
	mediaPartPreview                       // only a ThumbnailMediaID; the full picture is asked for
	mediaPartInline                        // only inline MediaData; not supported
	mediaPartNotReady                      // neither; Google has not finished the media yet
)

// classifyMediaPart sorts one media part the way upstream's convertGoogleMedia does.
func classifyMediaPart(mc *gmproto.MediaContent) mediaPartKind {
	switch {
	case mc.GetMediaID() != "":
		return mediaPartFull
	case mc.GetThumbnailMediaID() != "":
		return mediaPartPreview
	case len(mc.GetMediaData()) > 0:
		return mediaPartInline
	default:
		return mediaPartNotReady
	}
}

// messageIsOwn decides direction as bbd does: messageFromMe (IsMe or the primary self id), or an
// outgoing status (codes 1 to 99), which Google uses for our own messages even when it leaves IsMe
// unset.
func messageIsOwn(m *gmproto.Message) bool {
	if messageFromMe(m) {
		return true
	}
	status := int32(m.GetMessageStatus().GetStatus())
	return status >= 1 && status <= 99
}

type fullSizeKey struct {
	messageID string
	partID    string
}

type fullSizeJob struct {
	key fullSizeKey
	// The pairing that saw the part. The request is refused if it is no longer current.
	identity providerIdentitySnapshot
}

// askedPart is what one run remembers about a part it asked for.
type askedPart struct {
	failedAt time.Time // when its last request failed or timed out; zero otherwise
	retried  bool      // a failed request was asked again
	arrived  bool      // its full picture has been seen since asking
}

// retryDue reports whether a failed request may be asked again now that the part is seen again:
// once, and not within the hour.
func (p *askedPart) retryDue(now time.Time) bool {
	return !p.failedAt.IsZero() && !p.retried && !p.arrived && now.Sub(p.failedAt) >= fullSizeRetryAfter
}

// fullSizeCounts is what one report line says. Parts are counted per frame, so a message seen in
// three frames counts three times.
type fullSizeCounts struct {
	partsFull       int
	partsPreview    int
	partsInline     int
	partsNotReady   int
	requested       int // GetFullSizeImage answered
	failed          int // GetFullSizeImage returned an error
	timedOut        int // GetFullSizeImage did not answer within the RPC deadline
	deduped         int // already asked in this run
	limited         int // over the hourly cap, or the queue was full; asked again when seen later
	tooOld          int // a swept or replayed message older than the sweep window
	arrivedOwn      int // a full picture arrived for one of our own messages after asking
	arrivedIncoming int // a full picture arrived for someone else's message after asking
}

// enqueueStamp records when a request was queued and whether a new live frame asked for it.
type enqueueStamp struct {
	at   time.Time
	live bool
}

// fullSizeRequester asks Google for the full picture of each preview-only part it is shown, once
// per (message, part) per helper run plus one retry after a failure, through one background worker.
// observe never calls Google itself, so it is safe under Bridge.mu (lock order: Bridge.mu, then
// r.mu); the worker calls request without holding r.mu.
type fullSizeRequester struct {
	log     zerolog.Logger
	now     func() time.Time
	after   func(time.Duration) <-chan time.Time
	request func(fullSizeJob) error

	// Limits; tests lower them.
	perHour        int
	historyPerHour int
	gap            time.Duration
	window         time.Duration
	askedLimit     int

	mu         sync.Mutex
	asked      map[fullSizeKey]*askedPart
	askedOrder []fullSizeKey
	lastHour   []enqueueStamp // requests queued in the last hour, oldest first
	counts     fullSizeCounts

	liveQueue chan fullSizeJob // new live frames, served first
	queue     chan fullSizeJob // swept, backfilled and replayed messages
	stop      chan struct{}
	startOnce sync.Once
	stopOnce  sync.Once
}

func newFullSizeRequester(log zerolog.Logger, request func(fullSizeJob) error, now func() time.Time) *fullSizeRequester {
	return &fullSizeRequester{
		log:            log,
		now:            now,
		after:          time.After,
		request:        request,
		perHour:        fullSizeRequestsPerHour,
		historyPerHour: fullSizeHistoryPerHour,
		gap:            fullSizeRequestGap,
		window:         fullSizeSweepWindow,
		askedLimit:     fullSizeAskedLimit,
		asked:          make(map[fullSizeKey]*askedPart),
		liveQueue:      make(chan fullSizeJob, fullSizeQueueLimit),
		queue:          make(chan fullSizeJob, fullSizeQueueLimit),
		stop:           make(chan struct{}),
	}
}

// observe counts the media parts of one message and queues a full-size request for each
// preview-only part. live is true for a new live frame, which always asks; a swept, backfilled or
// replayed message asks only when it is no older than the sweep window. It never blocks.
func (r *fullSizeRequester) observe(m *gmproto.Message, identity providerIdentitySnapshot, live bool) {
	r.startOnce.Do(func() {
		go r.work()
		go r.reportEvery(fullSizeReportInterval)
	})
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, info := range m.GetMessageInfo() {
		mc := info.GetMediaContent()
		if mc == nil {
			continue
		}
		switch classifyMediaPart(mc) {
		case mediaPartFull:
			r.counts.partsFull++
			r.noteArrivedLocked(m, info.GetActionMessageID())
		case mediaPartPreview:
			r.counts.partsPreview++
			r.enqueueLocked(m, info.GetActionMessageID(), identity, live)
		case mediaPartInline:
			r.counts.partsInline++
		case mediaPartNotReady:
			r.counts.partsNotReady++
		}
	}
}

// noteArrivedLocked counts, once, a full picture for a part this run asked about.
func (r *fullSizeRequester) noteArrivedLocked(m *gmproto.Message, partID string) {
	state, ok := r.asked[fullSizeKey{messageID: m.GetMessageID(), partID: partID}]
	if !ok || state.arrived {
		return
	}
	state.arrived = true
	if messageIsOwn(m) {
		r.counts.arrivedOwn++
	} else {
		r.counts.arrivedIncoming++
	}
}

func (r *fullSizeRequester) enqueueLocked(m *gmproto.Message, partID string, identity providerIdentitySnapshot, live bool) {
	// Google needs both ids; upstream skips a part without one too.
	if m.GetMessageID() == "" || partID == "" {
		return
	}
	now := r.now()
	if !live {
		sent := time.UnixMicro(m.GetTimestamp())
		if m.GetTimestamp() <= 0 || now.Sub(sent) > r.window {
			r.counts.tooOld++
			return
		}
	}
	key := fullSizeKey{messageID: m.GetMessageID(), partID: partID}
	state, known := r.asked[key]
	if known && !state.retryDue(now) {
		r.counts.deduped++
		return
	}
	if !r.roomInHourLocked(now, live) {
		r.counts.limited++
		return
	}
	queue := r.queue
	if live {
		queue = r.liveQueue
	}
	select {
	case queue <- fullSizeJob{key: key, identity: identity}:
	default:
		r.counts.limited++
		return
	}
	r.lastHour = append(r.lastHour, enqueueStamp{at: now, live: live})
	if known {
		state.retried = true
		state.failedAt = time.Time{}
		return
	}
	r.asked[key] = &askedPart{}
	r.askedOrder = append(r.askedOrder, key)
	if len(r.askedOrder) > r.askedLimit {
		delete(r.asked, r.askedOrder[0])
		r.askedOrder = r.askedOrder[1:]
	}
}

// roomInHourLocked reports whether another request fits in the rolling hour: at most perHour in
// all, of which at most historyPerHour for history, so new live frames always keep some room.
func (r *fullSizeRequester) roomInHourLocked(now time.Time, live bool) bool {
	for len(r.lastHour) > 0 && now.Sub(r.lastHour[0].at) >= time.Hour {
		r.lastHour = r.lastHour[1:]
	}
	if len(r.lastHour) >= r.perHour {
		return false
	}
	if live {
		return true
	}
	history := 0
	for _, stamp := range r.lastHour {
		if !stamp.live {
			history++
		}
	}
	return history < r.historyPerHour
}

// nextJob takes a waiting live job first, so a new picture never queues behind history, for
// example while backfill is re-read after a deploy. It reports false once the requester stops.
func (r *fullSizeRequester) nextJob() (fullSizeJob, bool) {
	select {
	case job := <-r.liveQueue:
		return job, true
	default:
	}
	select {
	case <-r.stop:
		return fullSizeJob{}, false
	case job := <-r.liveQueue:
		return job, true
	case job := <-r.queue:
		return job, true
	}
}

func (r *fullSizeRequester) work() {
	var last time.Time
	for {
		// A select picks at random among ready cases, so stop is checked first: a closed requester
		// does not keep working through its queues.
		select {
		case <-r.stop:
			return
		default:
		}
		// The gap is waited out before the next job is chosen, so a live job that arrives meanwhile
		// still goes ahead of history.
		if !last.IsZero() {
			if wait := r.gap - r.now().Sub(last); wait > 0 {
				select {
				case <-r.stop:
					return
				case <-r.after(wait):
				}
			}
		}
		job, ok := r.nextJob()
		if !ok {
			return
		}
		last = r.now()
		err := r.request(job)
		r.mu.Lock()
		switch {
		case err == nil:
			r.counts.requested++
		case errors.Is(err, errRPCTimeout):
			r.counts.timedOut++
		default:
			r.counts.failed++
		}
		if state, ok := r.asked[job.key]; ok && err != nil {
			state.failedAt = r.now()
		}
		r.mu.Unlock()
	}
}

func (r *fullSizeRequester) reportEvery(interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stop:
			return
		case <-ticker.C:
			r.report()
		}
	}
}

// report logs the counts since the last report, numbers only, and starts counting again. Nothing
// is logged when nothing was counted. bbd copies this fixed sentence and these fields to its log
// (FORWARDED_SIDECAR_MESSAGES and FORWARDED_SIDECAR_FIELDS). It is a warning so that it reaches
// bbd.log, which keeps lines below warning level only when persistLogs is on, as bbd's own hourly
// own-frame summary does.
func (r *fullSizeRequester) report() {
	r.mu.Lock()
	c := r.counts
	r.counts = fullSizeCounts{}
	r.mu.Unlock()
	if c == (fullSizeCounts{}) {
		return
	}
	r.log.Warn().
		Int("parts_full", c.partsFull).
		Int("parts_preview", c.partsPreview).
		Int("parts_inline", c.partsInline).
		Int("parts_not_ready", c.partsNotReady).
		Int("fullsize_requested", c.requested).
		Int("fullsize_failed", c.failed).
		Int("fullsize_timed_out", c.timedOut).
		Int("fullsize_deduped", c.deduped).
		Int("fullsize_limited", c.limited).
		Int("fullsize_too_old", c.tooOld).
		Int("fullsize_arrived_own", c.arrivedOwn).
		Int("fullsize_arrived_incoming", c.arrivedIncoming).
		Msg("RCS picture parts in the last hour")
}

// close logs the counts of the hour so far, then stops the worker and the reports. Queued requests
// are dropped; Shutdown has already fenced new Google calls.
func (r *fullSizeRequester) close() {
	r.stopOnce.Do(func() {
		r.report()
		close(r.stop)
	})
}

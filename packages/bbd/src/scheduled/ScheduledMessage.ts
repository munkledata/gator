import { randomUUID } from "node:crypto";

/**
 * `sending` is the in-flight claim (audit F11): the scheduler atomically moves a `pending`
 * row to `sending` before it awaits the send, so an overlapping tick can't pick the same
 * row up again. A crash mid-send leaves an orphaned `sending` row, recovered by the startup
 * `resetStuck()` (sending -> pending).
 */
export type ScheduledMessageStatus = "pending" | "sending" | "sent" | "failed";

export type IntervalType = "hourly" | "daily" | "weekly" | "monthly" | "yearly";
export type ScheduledMessageMethod = "private-api" | "apple-script" | "narrow-attachment";
export const SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE =
    "Scheduled message delivery could not be confirmed. Check the conversation before trying again.";

/**
 * An in-flight send cannot be edited or cancelled truthfully: the helper may already have accepted
 * it. Stores throw this conflict atomically instead of reporting a successful mutation that cannot
 * recall the message.
 */
export class ScheduledMessageInFlightError extends Error {
    readonly status = 409;
    readonly type = "scheduled_message_in_flight";

    constructor(message = "scheduled message dispatch is already in progress") {
        super(message);
        this.name = "ScheduledMessageInFlightError";
    }
}

/** Terminal or in-flight rows are history, not new schedules; editing them would not re-arm them. */
export class ScheduledMessageNotEditableError extends Error {
    readonly status = 409;
    readonly type = "scheduled_message_not_editable";

    constructor(message = "only pending scheduled messages can be edited") {
        super(message);
        this.name = "ScheduledMessageNotEditableError";
    }
}

export interface Schedule {
    type: "once" | "recurring";
    interval?: number;
    intervalType?: IntervalType;
}

/** Send fidelity carried through to the actual send (mirrors SendTextInput's optional fields). */
export interface ScheduledFidelity {
    subject?: string;
    method?: ScheduledMessageMethod;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
    /**
     * File name for an attached file (#557). Safe to expose on the wire so clients can show "📎
     * photo.jpg". The bytes themselves are NOT part of the domain object — they're stored separately
     * and captured only by {@link ScheduledMessageStore.claim} at send time so a big base64 blob
     * never rides a list/create response.
     */
    attachmentName?: string;
}

export interface ScheduledMessage extends ScheduledFidelity {
    id: string;
    chatGuid: string;
    text: string;
    /** When to send (the NEXT occurrence for a recurring message), Unix ms. */
    scheduledFor: number;
    status: ScheduledMessageStatus;
    createdAt: number;
    /** Recurrence; a one-time send has `{ type: "once" }` (or omits it). */
    schedule?: Schedule;
    /** When it was last sent, Unix ms; unset until the first successful send. */
    sentAt?: number;
    error?: string;
}

/** The current row and its private attachment bytes captured by one successful dispatch claim. */
export interface ScheduledMessageClaim {
    message: ScheduledMessage;
    attachmentData?: string;
}

/** AppleScript can send plain text only; never silently drop the listed fidelity fields. */
export function appleScriptCannotHonor(message: Readonly<ScheduledFidelity>): boolean {
    return Boolean(
        message.attachmentName ||
        message.subject ||
        message.effectId ||
        message.selectedMessageGuid ||
        message.partIndex !== undefined
    );
}

export interface CreateScheduledMessage extends ScheduledFidelity {
    chatGuid: string;
    text: string;
    scheduledFor: number;
    schedule?: Schedule;
    /** Base64-encoded attachment bytes (#557). Stored, but never returned in the domain object. */
    attachmentData?: string;
}

/** Fields an edit may change. Omitted fields are left as-is. */
export interface UpdateScheduledMessage extends Omit<ScheduledFidelity, "attachmentName"> {
    chatGuid?: string;
    text?: string;
    scheduledFor?: number;
    schedule?: Schedule;
    /**
     * Attachment edits are an explicit pair: omit both to preserve, provide two strings to replace,
     * or provide two nulls to remove. The API boundary rejects every mixed/one-sided state.
     */
    attachmentName?: string | null;
    attachmentData?: string | null;
}

export type ScheduledAttachmentUpdate =
    { kind: "preserve" } | { kind: "replace"; name: string; data: string } | { kind: "remove" };

/** Classify and defensively validate the attachment pair for direct store callers too. */
export function scheduledAttachmentUpdate(
    patch: Pick<UpdateScheduledMessage, "attachmentName" | "attachmentData">
): ScheduledAttachmentUpdate {
    const name = patch.attachmentName;
    const data = patch.attachmentData;
    if (name === undefined && data === undefined) return { kind: "preserve" };
    if (name === null && data === null) return { kind: "remove" };
    if (typeof name === "string" && typeof data === "string") return { kind: "replace", name, data };
    throw new TypeError("attachmentName and attachmentData must both be omitted, both be strings, or both be null");
}

const HOUR_MS = 3_600_000;

function isValidDateMs(value: number): boolean {
    return Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
}

function advancingDateMs(from: number, date: Date): number | null {
    const next = date.getTime();
    return isValidDateMs(next) && next > from ? next : null;
}

function daysInLocalMonth(year: number, month: number): number | null {
    // Start from a year outside Date's special 0..99 constructor handling, then use setFullYear so
    // ancient (but otherwise valid) timestamps are handled consistently too.
    const probe = new Date(2000, 0, 1, 12);
    probe.setFullYear(year, month + 1, 0);
    return Number.isFinite(probe.getTime()) ? probe.getDate() : null;
}

/**
 * The next fire time for a recurring schedule, computed from `from` (Unix ms). Hourly recurrence
 * is elapsed time; day/week/month/year recurrence uses the server's local calendar and preserves
 * the local wall-clock time. JavaScript Date's local-time rules choose the earlier occurrence when
 * clocks repeat, and shift a nonexistent time forward by the DST gap. Month/year dates that do not
 * exist are clamped to the target month's final day. Because storage retains only the next fire
 * time, a DST-shifted or clamped result becomes the anchor for the following occurrence.
 * Non-recurring, non-advancing, or malformed schedules return null.
 */
export function nextScheduledFor(from: number, schedule: Schedule | undefined): number | null {
    if (!schedule || schedule.type !== "recurring" || !isValidDateMs(from)) return null;
    const rawInterval = schedule.interval ?? 1;
    if (!Number.isFinite(rawInterval)) return null;
    const n = Math.max(1, Math.floor(rawInterval));
    switch (schedule.intervalType) {
        case "hourly": {
            const next = from + n * HOUR_MS;
            return isValidDateMs(next) && next > from ? next : null;
        }
        case "daily": {
            const date = new Date(from);
            date.setDate(date.getDate() + n);
            return advancingDateMs(from, date);
        }
        case "weekly": {
            const date = new Date(from);
            date.setDate(date.getDate() + n * 7);
            return advancingDateMs(from, date);
        }
        case "monthly": {
            const date = new Date(from);
            const requestedDay = date.getDate();
            const targetMonthIndex = date.getMonth() + n;
            const targetYear = date.getFullYear() + Math.floor(targetMonthIndex / 12);
            const targetMonth = targetMonthIndex % 12;
            const lastDay = daysInLocalMonth(targetYear, targetMonth);
            if (lastDay == null) return null;
            // One setter avoids an intermediate day-of-month crossing a DST gap and changing the
            // wall-clock time before we reach the real target date.
            date.setFullYear(targetYear, targetMonth, Math.min(requestedDay, lastDay));
            return advancingDateMs(from, date);
        }
        case "yearly": {
            const date = new Date(from);
            const requestedDay = date.getDate();
            const month = date.getMonth();
            const year = date.getFullYear() + n;
            const lastDay = daysInLocalMonth(year, month);
            if (lastDay == null) return null;
            date.setFullYear(year, month, Math.min(requestedDay, lastDay));
            return advancingDateMs(from, date);
        }
        default:
            return null;
    }
}

/** Copy only common defined fidelity/schedule fields; attachment transitions are handled as a pair. */
function pickOptional<T extends Omit<ScheduledFidelity, "attachmentName"> & { schedule?: Schedule }>(
    src: T
): Partial<ScheduledMessage> {
    const out: Partial<ScheduledMessage> = {};
    for (const k of ["subject", "method", "effectId", "selectedMessageGuid", "partIndex", "schedule"] as const) {
        if (src[k] !== undefined) (out as Record<string, unknown>)[k] = src[k];
    }
    return out;
}

/** Merge one patch with the current row without changing either input. */
export function prepareScheduledMessageUpdate(
    existing: ScheduledMessage,
    patch: UpdateScheduledMessage
): { updated: ScheduledMessage; attachment: ScheduledAttachmentUpdate } {
    const attachment = scheduledAttachmentUpdate(patch);
    const updated: ScheduledMessage = {
        ...existing,
        ...(patch.chatGuid != null ? { chatGuid: patch.chatGuid } : {}),
        ...(patch.text != null ? { text: patch.text } : {}),
        ...(patch.scheduledFor != null ? { scheduledFor: patch.scheduledFor } : {}),
        ...pickOptional(patch)
    };
    if (attachment.kind === "remove") delete updated.attachmentName;
    if (attachment.kind === "replace") updated.attachmentName = attachment.name;
    return { updated, attachment };
}

/** Synchronous business assertion evaluated at the update's atomic write point. */
export type ScheduledMessageFinalStateAssertion = (updated: Readonly<ScheduledMessage>) => void;

/**
 * Persistence for scheduled messages. The {@link Scheduler} polls `due()` and sends;
 * implementations: in-memory (tests) and Drizzle (production). Scheduled messages
 * MUST survive a restart, so production uses the DB-backed store.
 */
export interface ScheduledMessageStore {
    create(input: CreateScheduledMessage): Promise<ScheduledMessage>;
    /**
     * Patch an existing scheduled message in place (keeps id + createdAt). Null if the id is
     * unknown; throws {@link ScheduledMessageNotEditableError} unless the row is still pending.
     * When supplied, `assertFinalState` runs synchronously against the merged current row at the
     * same atomic write point; if it throws, the row and attachment remain unchanged.
     */
    update(
        id: string,
        patch: UpdateScheduledMessage,
        assertFinalState?: ScheduledMessageFinalStateAssertion
    ): Promise<ScheduledMessage | null>;
    list(): Promise<ScheduledMessage[]>;
    get(id: string): Promise<ScheduledMessage | undefined>;
    /** Delete a row, or throw {@link ScheduledMessageInFlightError} if its dispatch has begun. */
    delete(id: string): Promise<boolean>;
    /**
     * Delete the complete collection atomically and return the number removed. If any row is
     * sending, throw {@link ScheduledMessageInFlightError} and leave the whole collection intact.
     */
    deleteAll(): Promise<number>;
    /**
     * After a recurring message sends, move only the exact claimed occurrence back to `pending`
     * at its NEXT fire time. Returns the committed snapshot, or null when the row is missing or
     * no longer `sending` at `claimedScheduledFor`.
     */
    reschedule(
        id: string,
        claimedScheduledFor: number,
        nextScheduledFor: number,
        sentAt: number
    ): Promise<ScheduledMessage | null>;
    /** Pending messages whose time has come (scheduledFor <= nowMs). Candidate ids for claiming. */
    due(nowMs: number): Promise<ScheduledMessage[]>;
    /**
     * Atomically claim the CURRENT row only when it is still pending and due at `nowMs`.
     * Returns that current row with status `sending` plus any private attachment bytes required for
     * dispatch, or null when another tick won, an edit moved it into the future, or it no longer
     * exists. Returning one claim snapshot ensures the scheduler never dispatches stale content or
     * bytes read before/after the authoritative claim.
     */
    claim(id: string, nowMs: number): Promise<ScheduledMessageClaim | null>;
    /**
     * Recover crash-orphaned in-flight rows on startup: move every `sending` row back to
     * `pending` so it's re-claimed on the next tick. Returns the number reset.
     */
    resetStuck(): Promise<number>;
    /** Finalize only the exact claimed occurrence; null means this caller no longer owns it. */
    markSent(id: string, claimedScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null>;
    /** Fail only the exact claimed occurrence; null means this caller no longer owns it. */
    markFailed(id: string, claimedScheduledFor: number, error: string): Promise<ScheduledMessage | null>;
    /**
     * Put the exact claimed occurrence back from sending to pending so a later tick retries it. Used
     * only when nothing was sent. False when it is no longer this caller's sending occurrence.
     */
    releaseClaim(id: string, claimedScheduledFor: number): Promise<boolean>;
}

export class InMemoryScheduledMessageStore implements ScheduledMessageStore {
    readonly #items = new Map<string, ScheduledMessage>();
    /** Base64 attachment bytes, kept out of the domain object (parallels the Drizzle store's column). */
    readonly #attachmentData = new Map<string, string>();
    readonly #now: () => number;
    readonly #genId: () => string;

    constructor(opts: { now?: () => number; genId?: () => string } = {}) {
        this.#now = opts.now ?? (() => Date.now());
        this.#genId = opts.genId ?? randomUUID;
    }

    async create(input: CreateScheduledMessage): Promise<ScheduledMessage> {
        const msg: ScheduledMessage = {
            id: this.#genId(),
            chatGuid: input.chatGuid,
            text: input.text,
            scheduledFor: input.scheduledFor,
            status: "pending",
            createdAt: this.#now(),
            ...pickOptional(input),
            ...(input.attachmentName !== undefined ? { attachmentName: input.attachmentName } : {})
        };
        this.#items.set(msg.id, msg);
        if (input.attachmentData !== undefined) this.#attachmentData.set(msg.id, input.attachmentData);
        return msg;
    }

    async update(
        id: string,
        patch: UpdateScheduledMessage,
        assertFinalState?: ScheduledMessageFinalStateAssertion
    ): Promise<ScheduledMessage | null> {
        const existing = this.#items.get(id);
        if (!existing) return null;
        if (existing.status !== "pending") throw new ScheduledMessageNotEditableError();
        const { updated, attachment } = prepareScheduledMessageUpdate(existing, patch);
        assertFinalState?.(updated);

        // Both maps are changed synchronously with no observer or await between them: readers can
        // see either the complete old attachment state or the complete new one, never a half-pair.
        this.#items.set(id, updated);
        if (attachment.kind === "remove") this.#attachmentData.delete(id);
        if (attachment.kind === "replace") this.#attachmentData.set(id, attachment.data);
        return updated;
    }

    async reschedule(
        id: string,
        claimedScheduledFor: number,
        nextScheduledFor: number,
        sentAt: number
    ): Promise<ScheduledMessage | null> {
        const m = this.#items.get(id);
        if (!m || m.status !== "sending" || m.scheduledFor !== claimedScheduledFor) return null;
        m.scheduledFor = nextScheduledFor;
        m.status = "pending";
        m.sentAt = sentAt;
        delete m.error;
        return { ...m };
    }

    async list(): Promise<ScheduledMessage[]> {
        return [...this.#items.values()];
    }

    async get(id: string): Promise<ScheduledMessage | undefined> {
        return this.#items.get(id);
    }

    async delete(id: string): Promise<boolean> {
        if (this.#items.get(id)?.status === "sending") throw new ScheduledMessageInFlightError();
        this.#attachmentData.delete(id);
        return this.#items.delete(id);
    }

    async deleteAll(): Promise<number> {
        if ([...this.#items.values()].some(message => message.status === "sending")) {
            throw new ScheduledMessageInFlightError("cannot delete scheduled messages while a dispatch is in progress");
        }
        const removed = this.#items.size;
        // Both maps are cleared synchronously with no await between them, which is the in-memory
        // equivalent of the production store's single DELETE statement.
        this.#items.clear();
        this.#attachmentData.clear();
        return removed;
    }

    async due(nowMs: number): Promise<ScheduledMessage[]> {
        return [...this.#items.values()].filter(m => m.status === "pending" && m.scheduledFor <= nowMs);
    }

    async claim(id: string, nowMs: number): Promise<ScheduledMessageClaim | null> {
        const m = this.#items.get(id);
        // Single-threaded JS: the get/check/set runs atomically with no await between, so
        // exactly one caller sees a due `pending` row and wins. (The Drizzle store uses a
        // conditional UPDATE plus read inside one transaction for the same guarantee.)
        if (!m || m.status !== "pending" || m.scheduledFor > nowMs) return null;
        m.status = "sending";
        const message = { ...m };
        const attachmentData =
            message.attachmentName && message.method === "narrow-attachment" ? this.#attachmentData.get(id) : undefined;
        return {
            message,
            ...(attachmentData !== undefined ? { attachmentData } : {})
        };
    }

    async resetStuck(): Promise<number> {
        let n = 0;
        for (const m of this.#items.values()) {
            if (m.status === "sending") {
                m.status = "pending";
                n++;
            }
        }
        return n;
    }

    async markSent(id: string, claimedScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null> {
        const m = this.#items.get(id);
        if (!m || m.status !== "sending" || m.scheduledFor !== claimedScheduledFor) return null;
        m.status = "sent";
        m.sentAt = sentAt;
        return { ...m };
    }

    async markFailed(id: string, claimedScheduledFor: number, error: string): Promise<ScheduledMessage | null> {
        const m = this.#items.get(id);
        if (!m || m.status !== "sending" || m.scheduledFor !== claimedScheduledFor) return null;
        m.status = "failed";
        m.error = error;
        return { ...m };
    }

    async releaseClaim(id: string, claimedScheduledFor: number): Promise<boolean> {
        const m = this.#items.get(id);
        if (!m || m.status !== "sending" || m.scheduledFor !== claimedScheduledFor) return false;
        m.status = "pending";
        return true;
    }
}

import { randomUUID } from "node:crypto";

/**
 * `sending` is the in-flight claim (audit F11): the scheduler atomically moves a `pending`
 * row to `sending` before it awaits the send, so an overlapping tick can't pick the same
 * row up again. A crash mid-send leaves an orphaned `sending` row, recovered by the startup
 * `resetStuck()` (sending -> pending).
 */
export type ScheduledMessageStatus = "pending" | "sending" | "sent" | "failed";

export type IntervalType = "hourly" | "daily" | "weekly" | "monthly" | "yearly";

export interface Schedule {
    type: "once" | "recurring";
    interval?: number;
    intervalType?: IntervalType;
}

/** Send fidelity carried through to the actual send (mirrors SendTextInput's optional fields). */
export interface ScheduledFidelity {
    subject?: string;
    method?: string;
    effectId?: string;
    selectedMessageGuid?: string;
    partIndex?: number;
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

export interface CreateScheduledMessage extends ScheduledFidelity {
    chatGuid: string;
    text: string;
    scheduledFor: number;
    schedule?: Schedule;
}

/** Fields an edit may change. Omitted fields are left as-is. */
export interface UpdateScheduledMessage extends ScheduledFidelity {
    chatGuid?: string;
    text?: string;
    scheduledFor?: number;
    schedule?: Schedule;
}

const MS = { hourly: 3_600_000, daily: 86_400_000, weekly: 604_800_000 } as const;

/**
 * The next fire time for a recurring schedule, computed from `from` (Unix ms). Hour/day/week are
 * fixed spans; month/year use calendar arithmetic (so "monthly" lands on the same day-of-month).
 * Non-recurring or malformed schedules return null.
 */
export function nextScheduledFor(from: number, schedule: Schedule | undefined): number | null {
    if (!schedule || schedule.type !== "recurring") return null;
    const n = Math.max(1, Math.floor(schedule.interval ?? 1));
    switch (schedule.intervalType) {
        case "hourly": return from + n * MS.hourly;
        case "daily": return from + n * MS.daily;
        case "weekly": return from + n * MS.weekly;
        case "monthly": { const d = new Date(from); d.setMonth(d.getMonth() + n); return d.getTime(); }
        case "yearly": { const d = new Date(from); d.setFullYear(d.getFullYear() + n); return d.getTime(); }
        default: return null;
    }
}

/** Copy only the defined fidelity/schedule fields from `src` onto a create/update payload. */
function pickOptional<T extends ScheduledFidelity & { schedule?: Schedule }>(src: T): Partial<ScheduledMessage> {
    const out: Partial<ScheduledMessage> = {};
    for (const k of ["subject", "method", "effectId", "selectedMessageGuid", "partIndex", "schedule"] as const) {
        if (src[k] !== undefined) (out as Record<string, unknown>)[k] = src[k];
    }
    return out;
}

/**
 * Persistence for scheduled messages. The {@link Scheduler} polls `due()` and sends;
 * implementations: in-memory (tests) and Drizzle (production). Scheduled messages
 * MUST survive a restart, so production uses the DB-backed store.
 */
export interface ScheduledMessageStore {
    create(input: CreateScheduledMessage): Promise<ScheduledMessage>;
    /** Patch an existing scheduled message in place (keeps id + createdAt). Null if the id is unknown. */
    update(id: string, patch: UpdateScheduledMessage): Promise<ScheduledMessage | null>;
    list(): Promise<ScheduledMessage[]>;
    get(id: string): Promise<ScheduledMessage | undefined>;
    delete(id: string): Promise<boolean>;
    /**
     * After a recurring message sends, move it back to `pending` at its NEXT fire time (records
     * the just-sent time in `sentAt`), so it repeats. Returns the updated row (null if unknown).
     */
    reschedule(id: string, nextScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null>;
    /** Pending messages whose time has come (scheduledFor <= nowMs). */
    due(nowMs: number): Promise<ScheduledMessage[]>;
    /**
     * Atomically transition `pending` -> `sending` for this id, returning true iff THIS call
     * won the claim (the row was still `pending`). The scheduler calls it before sending so
     * two overlapping ticks can't both send the same message (audit F11). A second caller —
     * or a row already `sending`/`sent`/`failed` — gets false and skips.
     */
    claim(id: string): Promise<boolean>;
    /**
     * Recover crash-orphaned in-flight rows on startup: move every `sending` row back to
     * `pending` so it's re-claimed on the next tick. Returns the number reset.
     */
    resetStuck(): Promise<number>;
    markSent(id: string): Promise<void>;
    markFailed(id: string, error: string): Promise<void>;
}

export class InMemoryScheduledMessageStore implements ScheduledMessageStore {
    readonly #items = new Map<string, ScheduledMessage>();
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
            ...pickOptional(input)
        };
        this.#items.set(msg.id, msg);
        return msg;
    }

    async update(id: string, patch: UpdateScheduledMessage): Promise<ScheduledMessage | null> {
        const existing = this.#items.get(id);
        if (!existing) return null;
        const updated: ScheduledMessage = {
            ...existing,
            ...(patch.chatGuid != null ? { chatGuid: patch.chatGuid } : {}),
            ...(patch.text != null ? { text: patch.text } : {}),
            ...(patch.scheduledFor != null ? { scheduledFor: patch.scheduledFor } : {}),
            ...pickOptional(patch)
        };
        this.#items.set(id, updated);
        return updated;
    }

    async reschedule(id: string, nextScheduledFor: number, sentAt: number): Promise<ScheduledMessage | null> {
        const m = this.#items.get(id);
        if (!m) return null;
        m.scheduledFor = nextScheduledFor;
        m.status = "pending";
        m.sentAt = sentAt;
        delete m.error;
        return m;
    }

    async list(): Promise<ScheduledMessage[]> {
        return [...this.#items.values()];
    }

    async get(id: string): Promise<ScheduledMessage | undefined> {
        return this.#items.get(id);
    }

    async delete(id: string): Promise<boolean> {
        return this.#items.delete(id);
    }

    async due(nowMs: number): Promise<ScheduledMessage[]> {
        return [...this.#items.values()].filter(m => m.status === "pending" && m.scheduledFor <= nowMs);
    }

    async claim(id: string): Promise<boolean> {
        const m = this.#items.get(id);
        // Single-threaded JS: the get/check/set runs atomically with no await between, so
        // exactly one caller sees `pending` and wins. (The Drizzle store uses a conditional
        // UPDATE ... RETURNING for the same guarantee against concurrent processes.)
        if (!m || m.status !== "pending") return false;
        m.status = "sending";
        return true;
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

    async markSent(id: string): Promise<void> {
        const m = this.#items.get(id);
        if (m) {
            m.status = "sent";
            m.sentAt = this.#now();
        }
    }

    async markFailed(id: string, error: string): Promise<void> {
        const m = this.#items.get(id);
        if (m) {
            m.status = "failed";
            m.error = error;
        }
    }
}

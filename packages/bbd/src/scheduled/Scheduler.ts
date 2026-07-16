import type { Logger } from "../core/logger";
import type { MessageSender } from "../messaging/MessageSender";
import { nextScheduledFor, type ScheduledMessageStore } from "./ScheduledMessage";

export interface SchedulerOptions {
    /** How often to check for due messages. */
    intervalMs?: number;
    now?: () => number;
}

/**
 * Sends scheduled messages when their time comes. A supervised service: `start()`
 * runs a periodic `tick()` that pulls due messages from the store and sends each via
 * the {@link MessageSender}, marking it sent or failed. Because due-ness is computed
 * from a persisted `scheduledFor`, a restart resumes correctly (the legacy
 * ScheduledMessagesService used calendar-naive math; due-by-timestamp avoids that).
 */
export class Scheduler {
    readonly #store: ScheduledMessageStore;
    readonly #sender: MessageSender;
    readonly #logger: Logger;
    readonly #intervalMs: number;
    readonly #now: () => number;
    #timer: NodeJS.Timeout | undefined;

    constructor(store: ScheduledMessageStore, sender: MessageSender, logger: Logger, opts: SchedulerOptions = {}) {
        this.#store = store;
        this.#sender = sender;
        this.#logger = logger.child({ component: "Scheduler" });
        this.#intervalMs = opts.intervalMs ?? 15_000;
        this.#now = opts.now ?? (() => Date.now());
    }

    async start(): Promise<void> {
        // Recover any rows orphaned mid-send by a previous crash (sending -> pending) BEFORE
        // the first tick, so they're eligible to be re-claimed (audit F11).
        try {
            const recovered = await this.#store.resetStuck();
            if (recovered > 0) this.#logger.info(`reset ${recovered} crash-orphaned scheduled message(s) to pending`);
        } catch (e) {
            this.#logger.error("failed to reset stuck scheduled messages on startup", e);
        }
        this.#timer = setInterval(() => void this.tick(), this.#intervalMs);
        this.#timer.unref?.();
    }

    stop(): void {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = undefined;
    }

    /**
     * The next occurrence strictly in the future for a recurring schedule, or null if not recurring.
     * If the server was off and several occurrences are past-due, skip forward to the next FUTURE
     * one (bounded) so we don't fire a backlog burst.
     */
    #nextFuture(from: number, schedule: Parameters<typeof nextScheduledFor>[1]): number | null {
        const now = this.#now();
        let at = nextScheduledFor(from, schedule);
        for (let i = 0; at != null && at <= now && i < 10_000; i++) {
            const advanced = nextScheduledFor(at, schedule);
            if (advanced == null || advanced <= at) break; // guard against a non-advancing schedule
            at = advanced;
        }
        return at;
    }

    /** Send every currently-due message; returns the count sent. */
    async tick(): Promise<number> {
        const due = await this.#store.due(this.#now());
        let sent = 0;
        for (const msg of due) {
            // Atomically claim the row (pending -> sending) before sending. If a concurrent
            // tick already claimed it (claim() === false), skip — this is the lock that
            // prevents the double-send the bare `due()` loop allowed (audit F11). The row is
            // not `pending` for the await window, so an overlapping tick's `due()` won't even
            // return it; claim() closes the residual race between due() and claim().
            if (!(await this.#store.claim(msg.id))) continue;
            try {
                // Carry the stored send fidelity (subject/effect/reply/partIndex) AND the chosen
                // transport (the dialog's Private API toggle) into the send. `method` is a free-form
                // string in storage, so narrow it to the two the sender honors — any other value
                // falls back to the default prefer-PA behavior.
                const method =
                    msg.method === "private-api" || msg.method === "apple-script" ? msg.method : undefined;
                if (msg.attachmentName) {
                    // Attachment (#557): fetch the base64 bytes now (they're kept out of the row's
                    // domain object) and send the file. subject/effect/reply ride WITH the attachment;
                    // a non-empty `text` follows as a plain caption bubble. sendAttachment is Private
                    // API-only, so an attachment send ignores an "apple-script" method (which then
                    // only applies to the caption).
                    const data = await this.#store.getAttachmentData(msg.id);
                    if (data) {
                        await this.#sender.sendAttachment({
                            chatGuid: msg.chatGuid,
                            name: msg.attachmentName,
                            dataBase64: data,
                            subject: msg.subject,
                            effectId: msg.effectId,
                            selectedMessageGuid: msg.selectedMessageGuid,
                            partIndex: msg.partIndex
                        });
                    }
                    if (msg.text.length > 0) {
                        await this.#sender.sendText({ chatGuid: msg.chatGuid, text: msg.text, method });
                    }
                } else {
                    await this.#sender.sendText({
                        chatGuid: msg.chatGuid,
                        text: msg.text,
                        subject: msg.subject,
                        effectId: msg.effectId,
                        selectedMessageGuid: msg.selectedMessageGuid,
                        partIndex: msg.partIndex,
                        method
                    });
                }
                // Recurring: advance to the NEXT occurrence and re-arm as pending (past-due catch-up
                // is bounded so a server that was off doesn't fire a burst). One-time: mark sent.
                const next = this.#nextFuture(msg.scheduledFor, msg.schedule);
                if (next != null) await this.#store.reschedule(msg.id, next, this.#now());
                else await this.#store.markSent(msg.id);
                sent++;
            } catch (e) {
                this.#logger.error(`scheduled message ${msg.id} failed`, e);
                await this.#store.markFailed(msg.id, e instanceof Error ? e.message : String(e));
            }
        }
        return sent;
    }
}

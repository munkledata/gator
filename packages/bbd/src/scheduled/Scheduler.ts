import { UploadStagingError } from "../api/attachmentUploadRoutes";
import type { Logger } from "../core/logger";
import type { HealthStatus } from "../core/lifecycle";
import { formatSafeErrorMetadata } from "../core/safeError";
import { messageDispatchMayHaveOccurred, type AttachmentStager, type MessageSender } from "../messaging/MessageSender";
import { IdempotencyCacheError, type IdempotencyCache, type IdempotencyLease } from "../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../messaging/idempotencyFingerprint";
import {
    appleScriptCannotHonor,
    nextScheduledFor,
    SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE,
    type ScheduledMessage,
    type ScheduledMessageStore
} from "./ScheduledMessage";
import { validateNarrowScheduledAttachment } from "./NarrowScheduledAttachment";

export interface SchedulerOptions {
    /** How often to check for due messages. */
    intervalMs?: number;
    now?: () => number;
    /** Monotonic clock used only for retained active-tick health. */
    healthNow?: () => number;
    /** Production's durable send ledger; optional only for isolated/unit compositions. */
    idempotency?: IdempotencyCache<unknown>;
    /** Notify live clients after (and only after) a scheduler lifecycle write succeeds. */
    onChange?: () => void | Promise<void>;
    /** Maximum time to await the best-effort post-persistence live-client notification. */
    changeNotificationTimeoutMs?: number;
    /** Bounded staging and admission for the fixed scheduled attachment command. */
    attachmentStager?: AttachmentStager;
    isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    supportsNarrowPdf?: () => boolean;
    supportsNarrowCaption?: () => boolean;
}

const DEFAULT_CHANGE_NOTIFICATION_TIMEOUT_MS = 5_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const SCHEDULER_TICK_OVERDUE_MS = 60_000;
/** How long after its time a message whose send found everything busy is still retried. */
const SCHEDULED_BUSY_RETRY_MS = 15 * 60_000;

/**
 * True only for errors thrown before anything is handed to Messages that usually clear within
 * minutes: every attachment upload slot is taken (or staging is briefly unavailable), or the send
 * history is full or briefly cannot be used. A retry goes through the same ledger key, so it can
 * never send twice.
 */
function isBusyBeforeSending(error: unknown): boolean {
    return (
        (error instanceof UploadStagingError && error.retryable) ||
        (error instanceof IdempotencyCacheError &&
            (error.type === "idempotency_capacity_exhausted" || error.type === "idempotency_persistence_unavailable"))
    );
}

interface CompletedScheduledPart {
    key: string;
    fingerprint: string;
}

interface ActiveTickTiming {
    startedAt: number | null;
    lastObservedAt: number | null;
    clockUnreliable: boolean;
}

interface SchedulerStartCommand {
    readonly kind: "start";
    readonly lease: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (reason: unknown) => void;
    cancelled: boolean;
}

interface SchedulerStopCommand {
    readonly kind: "stop";
    readonly lease: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (reason: unknown) => void;
}

type SchedulerLifecycleCommand = SchedulerStartCommand | SchedulerStopCommand;

type TerminalIntent =
    | { kind: "sent"; sentAt: number }
    | { kind: "rescheduled"; nextScheduledFor: number; sentAt: number }
    | { kind: "failed"; error: string };

type TerminalPersistenceOutcome = "committed" | "reconciled" | "not-current" | "unresolved";

/**
 * Sends scheduled messages when their time comes. A supervised service: `start()`
 * runs a periodic `tick()` that pulls due messages from the store and sends each via
 * the {@link MessageSender}, marking it sent or failed. Because due-ness is computed
 * from a persisted `scheduledFor`, a restart resumes correctly (the legacy
 * ScheduledMessagesService used calendar-naive math; due-by-timestamp avoids that).
 *
 * A send that provably sent nothing because attachment uploads or the send history were busy goes
 * back to pending and is retried on later ticks for up to 15 minutes after its time; every other
 * failure is marked failed as before. While the scheduled send history
 * (scheduled-send-idempotency.db) could not be opened, ticks send nothing and due messages stay
 * pending, because Gator cannot prove they were not already sent.
 */
export class Scheduler {
    readonly #store: ScheduledMessageStore;
    readonly #sender: MessageSender;
    readonly #logger: Logger;
    readonly #intervalMs: number;
    readonly #now: () => number;
    readonly #healthNow: () => number;
    readonly #idempotency?: IdempotencyCache<unknown>;
    readonly #onChange?: () => void | Promise<void>;
    readonly #changeNotificationTimeoutMs: number;
    readonly #attachmentStager?: AttachmentStager;
    readonly #isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    readonly #supportsNarrowPdf?: () => boolean;
    readonly #supportsNarrowCaption?: () => boolean;
    #timer: { handle: NodeJS.Timeout; owner: SchedulerStartCommand } | undefined;
    #stopping = false;
    #lifecycleTail: Promise<void> = Promise.resolve();
    #latestLifecycle: SchedulerLifecycleCommand | null = null;
    #activeGeneration: SchedulerStartCommand | null = null;
    #readyGeneration: SchedulerStartCommand | null = null;
    readonly #activeWork = new Set<Promise<unknown>>();
    readonly #activeTickTimings = new Map<Promise<unknown>, ActiveTickTiming>();
    #nextTimerTickRevision = 0;
    #timerTickFailureRevision: number | null = null;
    #terminalWriteUnconfirmed = false;
    /** Set once ticks found the scheduled send history unavailable, so the pause is logged once. */
    #pausedForSendHistory = false;
    /**
     * Occurrences (`id:scheduledFor`) that waited during the last tick, used only to warn once per
     * occurrence. Kept in memory and never logged.
     */
    #postponed = new Set<string>();

    constructor(store: ScheduledMessageStore, sender: MessageSender, logger: Logger, opts: SchedulerOptions = {}) {
        this.#store = store;
        this.#sender = sender;
        this.#logger = logger.child({ component: "Scheduler" });
        this.#intervalMs = opts.intervalMs ?? 15_000;
        this.#now = opts.now ?? (() => Date.now());
        this.#healthNow = opts.healthNow ?? (() => performance.now());
        this.#idempotency = opts.idempotency;
        this.#onChange = opts.onChange;
        this.#changeNotificationTimeoutMs = opts.changeNotificationTimeoutMs ?? DEFAULT_CHANGE_NOTIFICATION_TIMEOUT_MS;
        this.#attachmentStager = opts.attachmentStager;
        this.#isExistingOneToOneIMessageChat = opts.isExistingOneToOneIMessageChat;
        this.#supportsNarrowPdf = opts.supportsNarrowPdf;
        this.#supportsNarrowCaption = opts.supportsNarrowCaption;
        if (
            !Number.isSafeInteger(this.#changeNotificationTimeoutMs) ||
            this.#changeNotificationTimeoutMs <= 0 ||
            this.#changeNotificationTimeoutMs > MAX_TIMER_DELAY_MS
        ) {
            throw new RangeError(
                `scheduler change-notification timeout must be an integer between 1 and ${MAX_TIMER_DELAY_MS}`
            );
        }
    }

    start(): Promise<void> {
        if (this.#latestLifecycle?.kind === "start") return this.#latestLifecycle.lease;

        let resolveStart!: () => void;
        let rejectStart!: (reason: unknown) => void;
        const lease = new Promise<void>((resolve, reject) => {
            resolveStart = resolve;
            rejectStart = reject;
        });
        const command: SchedulerStartCommand = {
            kind: "start",
            lease,
            resolve: resolveStart,
            reject: rejectStart,
            cancelled: false
        };
        this.#latestLifecycle = command;
        this.#enqueueLifecycle(command, () => this.#start(command));
        return lease;
    }

    #enqueueLifecycle(command: SchedulerLifecycleCommand, action: () => Promise<void>): void {
        const previous = this.#lifecycleTail;
        this.#lifecycleTail = command.lease.then(
            () => undefined,
            () => undefined
        );
        void previous.then(action).then(
            () => command.resolve(),
            error => {
                if (command.kind === "start") this.#releaseFailedStart(command);
                if (this.#latestLifecycle === command) this.#latestLifecycle = null;
                command.reject(error);
            }
        );
        void command.lease.catch(() => undefined);
    }

    #releaseFailedStart(command: SchedulerStartCommand): void {
        if (this.#activeGeneration === command) this.#activeGeneration = null;
        if (this.#readyGeneration === command) this.#readyGeneration = null;
        if (this.#timer?.owner === command) {
            const timer = this.#timer.handle;
            this.#timer = undefined;
            clearInterval(timer);
        }
    }

    #ownsGeneration(command: SchedulerStartCommand): boolean {
        return !command.cancelled && !this.#stopping && this.#activeGeneration === command;
    }

    async #start(command: SchedulerStartCommand): Promise<void> {
        if (command.cancelled) return;
        this.#activeGeneration = command;
        this.#readyGeneration = null;
        this.#stopping = false;
        // Recover any rows orphaned mid-send by a previous crash (sending -> pending) BEFORE
        // the first tick, so they're eligible to be re-claimed (audit F11).
        try {
            const recovered = await this.#store.resetStuck();
            if (recovered > 0) {
                this.#logSafely("info", () => `scheduler: startup recovery complete; recoveredCount=${recovered}`);
            }
        } catch (e) {
            this.#logSafely("error", () => `scheduler: startup recovery failed; ${formatSafeErrorMetadata(e)}`);
            // The public error stays fixed; the database cause may contain private paths or SQL.
            // eslint-disable-next-line preserve-caught-error
            throw new Error("Scheduler startup recovery failed.");
        }
        // Successful recovery is the only authority that proves a previously uncertain terminal
        // write can no longer leave an occurrence stranded in `sending`.
        this.#terminalWriteUnconfirmed = false;
        this.#timerTickFailureRevision = null;
        if (!this.#ownsGeneration(command)) return;
        const timer = setInterval(() => {
            if (this.#timer?.owner !== command || !this.#ownsGeneration(command)) return;
            // Timer callbacks cannot return their Promise to an owner. Report a failed tick here
            // instead of leaving #trackWork's rejection cleanup as the only observer.
            const revision = ++this.#nextTimerTickRevision;
            void this.tick().then(
                () => this.#recordTimerTickSettlement(command, revision, false),
                error => {
                    this.#recordTimerTickSettlement(command, revision, true);
                    this.#logTimerTickFailure(error);
                }
            );
        }, this.#intervalMs);
        if (!this.#ownsGeneration(command)) {
            clearInterval(timer);
            return;
        }
        this.#timer = { handle: timer, owner: command };
        this.#readyGeneration = command;
        timer.unref?.();
    }

    #logSafely(level: "info" | "warn" | "error", buildMessage: () => string): void {
        try {
            const message = buildMessage();
            if (level === "info") this.#logger.info(message);
            else if (level === "warn") this.#logger.warn(message);
            else this.#logger.error(message);
        } catch {
            // Diagnostics are best-effort: a synchronous formatter or sink failure must not
            // control Scheduler readiness or scheduled-message lifecycle persistence.
        }
    }

    #logTimerTickFailure(error: unknown): void {
        this.#logSafely("error", () => `scheduler: timer tick failed; ${formatSafeErrorMetadata(error)}`);
    }

    #recordTimerTickSettlement(owner: SchedulerStartCommand, revision: number, failed: boolean): void {
        if (!this.#ownsGeneration(owner) || this.#timer?.owner !== owner) return;
        if (failed) {
            this.#timerTickFailureRevision = Math.max(this.#timerTickFailureRevision ?? revision, revision);
            return;
        }
        if (this.#timerTickFailureRevision !== null && revision > this.#timerTickFailureRevision) {
            this.#timerTickFailureRevision = null;
        }
    }

    health(): HealthStatus {
        const generation = this.#activeGeneration;
        const running =
            !this.#stopping &&
            generation !== null &&
            this.#readyGeneration === generation &&
            this.#timer?.owner === generation;
        if (running) {
            if (this.#terminalWriteUnconfirmed) {
                return {
                    ok: false,
                    detail: "scheduled-message scheduler has an unconfirmed terminal write",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (this.#hasOverdueActiveTick()) {
                return {
                    ok: false,
                    detail: "scheduled-message scheduler tick has not settled within its health window",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (this.#timerTickFailureRevision !== null) {
                return {
                    ok: false,
                    detail: "scheduled-message scheduler tick failed; automatic retry is active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            return {
                ok: true,
                detail: "scheduled-message scheduler is running",
                classification: { state: "healthy", requirement: "required" }
            };
        }
        if (
            !this.#stopping &&
            this.#latestLifecycle?.kind === "start" &&
            this.#readyGeneration !== this.#latestLifecycle
        ) {
            return {
                ok: false,
                detail: "scheduled-message scheduler is starting",
                classification: { state: "degraded", requirement: "required" }
            };
        }
        return {
            ok: false,
            detail: "scheduled-message scheduler is not running",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }

    stop(): Promise<void> {
        if (this.#latestLifecycle?.kind === "stop") return this.#latestLifecycle.lease;
        if (this.#latestLifecycle?.kind === "start") this.#latestLifecycle.cancelled = true;

        let resolveStop!: () => void;
        let rejectStop!: (reason: unknown) => void;
        const lease = new Promise<void>((resolve, reject) => {
            resolveStop = resolve;
            rejectStop = reject;
        });
        const command: SchedulerStopCommand = {
            kind: "stop",
            lease,
            resolve: resolveStop,
            reject: rejectStop
        };
        this.#latestLifecycle = command;
        this.#enqueueLifecycle(command, () => this.#drainActiveWork());

        this.#stopping = true;
        this.#activeGeneration = null;
        this.#readyGeneration = null;
        const timer = this.#timer?.handle;
        this.#timer = undefined;
        if (timer) clearInterval(timer);
        return lease;
    }

    #trackWork<T>(work: Promise<T>): Promise<T> {
        this.#activeWork.add(work);
        // Publish fail-closed health state before consulting an injected clock. If that dependency
        // re-enters health or stop synchronously, the exact accepted work is already observable and
        // owned by the existing shutdown drain.
        const timing: ActiveTickTiming = {
            startedAt: null,
            lastObservedAt: null,
            clockUnreliable: true
        };
        this.#activeTickTimings.set(work, timing);
        const startedAt = this.#readHealthClock();
        timing.startedAt = startedAt;
        timing.lastObservedAt = startedAt;
        timing.clockUnreliable = startedAt === null;

        const release = (): void => {
            this.#activeWork.delete(work);
            this.#activeTickTimings.delete(work);
        };
        void work.then(release, release);
        return work;
    }

    #readHealthClock(): number | null {
        try {
            const now = this.#healthNow();
            return Number.isFinite(now) ? now : null;
        } catch {
            return null;
        }
    }

    #hasOverdueActiveTick(): boolean {
        if (this.#activeTickTimings.size === 0) return false;
        const now = this.#readHealthClock();
        let overdue = false;
        for (const timing of this.#activeTickTimings.values()) {
            if (
                timing.clockUnreliable ||
                timing.startedAt === null ||
                timing.lastObservedAt === null ||
                now === null ||
                now < timing.lastObservedAt
            ) {
                timing.clockUnreliable = true;
                overdue = true;
                continue;
            }
            timing.lastObservedAt = now;
            if (now - timing.startedAt >= SCHEDULER_TICK_OVERDUE_MS) overdue = true;
        }
        return overdue;
    }

    async #drainActiveWork(): Promise<void> {
        // Accepted work can register more accepted work before it settles. Re-snapshot until the
        // set is empty so stop() is a real persistence boundary rather than a best-effort timer stop.
        while (this.#activeWork.size > 0) {
            await Promise.allSettled([...this.#activeWork]);
        }
    }

    /**
     * The next occurrence strictly in the future for a recurring schedule, or null if not recurring.
     * If the server was off and several occurrences are past-due, skip forward to the next FUTURE
     * one (bounded) so we don't fire a backlog burst.
     */
    #nextFuture(from: number, schedule: Parameters<typeof nextScheduledFor>[1], now: number): number | null {
        if (!schedule || schedule.type !== "recurring") return null;
        let at = nextScheduledFor(from, schedule);
        if (at == null) {
            this.#logSafely("error", () => "scheduler: recurrence invalid; terminal=true");
            return null;
        }
        for (let advances = 0; at <= now; advances++) {
            if (advances >= 10_000) {
                // Returning an overdue time here would make every later tick dispatch this row
                // again. The occurrence was already delivered, so stop recurrence fail-closed.
                this.#logSafely(
                    "error",
                    () => "scheduler: recurrence catch-up cap reached; advances=10000; terminal=true"
                );
                return null;
            }
            const advanced = nextScheduledFor(at, schedule);
            if (advanced == null || advanced <= at) {
                this.#logSafely("error", () => "scheduler: recurrence non-advancing; terminal=true");
                return null;
            }
            at = advanced;
        }
        return at;
    }

    async #sendPart(
        key: string,
        operation: string,
        payload: unknown,
        send: (tempGuid: string) => Promise<unknown>
    ): Promise<CompletedScheduledPart | undefined> {
        const fingerprint = idempotencyFingerprint(operation, payload);
        if (!this.#idempotency) {
            await send(key);
            return undefined;
        }
        const work = async (lease: IdempotencyLease): Promise<{ accepted: true }> => {
            try {
                await send(key);
                // Do not age this success out until the scheduled row is durably terminal. A crash
                // between helper acknowledgement and markSent()/reschedule() can then replay this
                // provisional result without dispatching the same occurrence again.
                lease.deferSettlement();
                return { accepted: true };
            } catch (error) {
                if (messageDispatchMayHaveOccurred(error)) lease.retainRejection();
                throw error;
            }
        };
        await this.#idempotency.run(key, fingerprint, work);
        return { key, fingerprint };
    }

    async #sendNarrowScheduledAttachment(msg: ScheduledMessage, attachmentData: string): Promise<void> {
        if (!msg.attachmentName || msg.method !== "narrow-attachment" || !this.#attachmentStager) {
            throw new Error("scheduled narrow attachment admission is unavailable");
        }
        if (!this.#isExistingOneToOneIMessageChat?.(msg.chatGuid)) {
            throw new Error("scheduled attachment target is no longer an existing one-to-one iMessage chat");
        }
        if (
            !this.#sender.canSendNarrowAttachment() ||
            (msg.attachmentName.toLowerCase().endsWith(".pdf") && this.#supportsNarrowPdf?.() !== true) ||
            (msg.text.length > 0 && this.#supportsNarrowCaption?.() !== true)
        ) {
            throw new Error("scheduled iMessage attachment capability is unavailable");
        }
        const bytes = validateNarrowScheduledAttachment({
            chatGuid: msg.chatGuid,
            text: msg.text,
            attachmentName: msg.attachmentName,
            attachmentData,
            schedule: msg.schedule,
            subject: msg.subject,
            effectId: msg.effectId,
            selectedMessageGuid: msg.selectedMessageGuid,
            partIndex: msg.partIndex
        });
        const staged = await this.#attachmentStager.stage(msg.attachmentName, bytes);
        let preserve = false;
        try {
            await staged.prepareForHandoff();
            try {
                // Staging awaits disk/capacity work; target and helper admission can change meanwhile.
                if (
                    !this.#isExistingOneToOneIMessageChat?.(msg.chatGuid) ||
                    !this.#sender.canSendNarrowAttachment() ||
                    (msg.attachmentName.toLowerCase().endsWith(".pdf") && this.#supportsNarrowPdf?.() !== true) ||
                    (msg.text.length > 0 && this.#supportsNarrowCaption?.() !== true)
                ) {
                    throw new Error("scheduled iMessage attachment admission changed before dispatch");
                }
                await this.#sender.sendNarrowAttachmentFile({
                    chatGuid: msg.chatGuid,
                    filePath: staged.filePath,
                    ...(msg.text.length > 0 ? { message: msg.text } : {})
                });
                preserve = true;
                await staged
                    .preserve()
                    .catch(error =>
                        this.#logSafely(
                            "error",
                            () =>
                                `scheduler: acknowledged attachment staging retention failed; ${formatSafeErrorMetadata(error)}`
                        )
                    );
            } catch (error) {
                if (messageDispatchMayHaveOccurred(error)) {
                    preserve = true;
                    await staged
                        .preserve()
                        .catch(cleanupError =>
                            this.#logSafely(
                                "error",
                                () =>
                                    `scheduler: uncertain attachment staging retention failed; ${formatSafeErrorMetadata(cleanupError)}`
                            )
                        );
                }
                throw error;
            }
        } finally {
            if (!preserve) {
                await staged
                    .discard()
                    .catch(error =>
                        this.#logSafely(
                            "error",
                            () =>
                                `scheduler: unsent attachment staging discard failed; ${formatSafeErrorMetadata(error)}`
                        )
                    );
            }
        }
    }

    #confirmCompleted(parts: CompletedScheduledPart[]): void {
        for (const part of parts) {
            try {
                this.#idempotency?.confirmProvisionalSuccess(part.key, part.fingerprint);
            } catch (error) {
                // The scheduled row is already terminal. Leaving a provisional record in place is
                // a conservative capacity leak, never permission to redispatch the message.
                this.#logSafely(
                    "error",
                    () => `scheduler: ledger finalization failed; provisional=true; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
    }

    /** Notification is best-effort because the lifecycle write has already committed. */
    async #notifyChange(): Promise<void> {
        if (!this.#onChange) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            // Invoke on the current stack, preserving the existing callback timing. The race keeps
            // observing a late rejection even after the deadline wins.
            const notification = Promise.resolve(this.#onChange());
            const deadline = new Promise<true>(resolve => {
                timer = setTimeout(() => resolve(true), this.#changeNotificationTimeoutMs);
                timer.unref?.();
            });
            const deadlineExpired = await Promise.race([notification.then(() => false), deadline]);
            if (deadlineExpired) {
                this.#logSafely("error", () => "scheduler: change notification deadline expired; persisted=true");
            }
        } catch (error) {
            this.#logSafely(
                "error",
                () => `scheduler: change notification failed; persisted=true; ${formatSafeErrorMetadata(error)}`
            );
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    #matchesTerminalIntent(
        current: ScheduledMessage | undefined,
        claimed: ScheduledMessage,
        intent: TerminalIntent
    ): boolean {
        if (!current || current.id !== claimed.id) return false;
        if (intent.kind === "sent") {
            return (
                current.status === "sent" &&
                current.scheduledFor === claimed.scheduledFor &&
                current.sentAt === intent.sentAt
            );
        }
        if (intent.kind === "rescheduled") {
            return (
                current.status === "pending" &&
                current.scheduledFor === intent.nextScheduledFor &&
                current.sentAt === intent.sentAt &&
                current.error === undefined
            );
        }
        return (
            current.status === "failed" &&
            current.scheduledFor === claimed.scheduledFor &&
            current.error === intent.error
        );
    }

    async #persistTerminal(claimed: ScheduledMessage, intent: TerminalIntent): Promise<TerminalPersistenceOutcome> {
        let applied: ScheduledMessage | null;
        try {
            if (intent.kind === "sent") {
                applied = await this.#store.markSent(claimed.id, claimed.scheduledFor, intent.sentAt);
            } else if (intent.kind === "rescheduled") {
                applied = await this.#store.reschedule(
                    claimed.id,
                    claimed.scheduledFor,
                    intent.nextScheduledFor,
                    intent.sentAt
                );
            } else {
                applied = await this.#store.markFailed(claimed.id, claimed.scheduledFor, intent.error);
            }
        } catch (error) {
            // A synchronous SQLite commit can succeed even when its surrounding adapter later
            // rejects. Read once and accept only the exact intended durable state. A read-back
            // `sending` row is deliberately not rewritten: without a durable claim token, it may
            // belong to a reset-and-reclaimed generation rather than this tick.
            this.#logSafely(
                "error",
                () =>
                    `scheduler: terminal persistence response uncertain; intent=${intent.kind}; ` +
                    formatSafeErrorMetadata(error)
            );
            try {
                const current = await this.#store.get(claimed.id);
                return this.#matchesTerminalIntent(current, claimed, intent) ? "reconciled" : "unresolved";
            } catch (readError) {
                this.#logSafely(
                    "error",
                    () =>
                        `scheduler: terminal persistence reconciliation failed; intent=${intent.kind}; ` +
                        formatSafeErrorMetadata(readError)
                );
                return "unresolved";
            }
        }

        if (applied === null) return "not-current";
        if (this.#matchesTerminalIntent(applied, claimed, intent)) return "committed";
        this.#logSafely(
            "error",
            () => `scheduler: terminal persistence returned unexpected state; intent=${intent.kind}`
        );
        return "unresolved";
    }

    async #recordFailure(
        claimed: ScheduledMessage,
        completedParts: CompletedScheduledPart[],
        cause: unknown
    ): Promise<void> {
        this.#logSafely(
            "error",
            () =>
                `scheduler: send failed; terminalIntent=failed; completedParts=${completedParts.length}; ` +
                formatSafeErrorMetadata(cause)
        );
        const outcome = await this.#persistTerminal(claimed, {
            kind: "failed",
            error: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
        });
        if (outcome !== "committed" && outcome !== "reconciled") {
            this.#terminalWriteUnconfirmed = true;
            throw new Error(SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        }
        await this.#notifyChange();
        this.#confirmCompleted(completedParts);
    }

    /**
     * Put a claimed message back to pending after a send that provably sent nothing because
     * attachment uploads or the send history were busy. Later ticks retry it with the same ledger
     * key. Edits and deletes refuse rows in `sending`, so a failed release is not a normal race: it is
     * handled like an unconfirmed terminal write, and startup recovery returns the row to pending.
     */
    async #postpone(claimed: ScheduledMessage, cause: unknown, stillPostponed: Set<string>): Promise<void> {
        const occurrence = `${claimed.id}:${claimed.scheduledFor}`;
        if (!this.#postponed.has(occurrence)) {
            this.#logSafely(
                "warn",
                () =>
                    "scheduler: a due message waits because attachment uploads or the send history are busy; " +
                    "retrying on later ticks for up to 15 minutes; " +
                    formatSafeErrorMetadata(cause)
            );
        }
        stillPostponed.add(occurrence);
        let released = false;
        let releaseError: unknown;
        try {
            released = await this.#store.releaseClaim(claimed.id, claimed.scheduledFor);
        } catch (error) {
            releaseError = error;
        }
        if (!released) {
            this.#logSafely(
                "error",
                () =>
                    "scheduler: a waiting message could not be put back in the queue; it is retried after Gator restarts; " +
                    (releaseError === undefined ? "reason=not-current" : formatSafeErrorMetadata(releaseError))
            );
            this.#terminalWriteUnconfirmed = true;
            throw new Error(SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        }
    }

    /** Send every currently-due message; returns the count sent. */
    tick(): Promise<number> {
        if (this.#stopping) return Promise.resolve(0);
        // Publish the complete tick lease before the clock or store can run. An injected dependency
        // may re-enter stop() synchronously; the shutdown drain must already own this accepted work.
        return this.#trackWork(Promise.resolve().then(() => this.#tick()));
    }

    async #tick(): Promise<number> {
        // Without its send history, Gator cannot prove a scheduled message was not already sent, so it
        // waits instead of sending or marking anything failed. There is no resume line: the file can
        // only come back after a restart.
        if (this.#idempotency && !this.#idempotency.isPersistenceAvailable()) {
            if (!this.#pausedForSendHistory) {
                this.#pausedForSendHistory = true;
                this.#logSafely(
                    "warn",
                    () =>
                        "scheduler: paused because scheduled-send-idempotency.db could not be opened; due messages stay pending"
                );
            }
            return 0;
        }
        const dueAt = this.#now();
        const due = await this.#store.due(dueAt);
        let sent = 0;
        // Rebuilt every tick, so an occurrence that no longer waits is forgotten.
        const stillPostponed = new Set<string>();
        try {
            for (const candidate of due) {
                // Claim returns the CURRENT due row, not the earlier due() snapshot. If an edit changed
                // its content, this send uses the edit; if it moved scheduledFor past the cutoff, claim
                // returns null. A concurrent tick also gets null after the first pending->sending win.
                const claim = await this.#store.claim(candidate.id, dueAt);
                if (!claim) continue;
                const { message: msg, attachmentData } = claim;
                const completedParts: CompletedScheduledPart[] = [];
                let terminalIntent: TerminalIntent;
                try {
                    // New API writes reject this combination. Keep the dispatch boundary defensive for
                    // legacy/corrupt rows too: silently switching an AppleScript request to Private API,
                    // or dropping subject/effect/reply fidelity, would send something the user did not
                    // authorize.
                    if (msg.method === "apple-script" && appleScriptCannotHonor(msg)) {
                        throw new Error(
                            "scheduled apple-script message contains unsupported attachment or subject/effect/reply fidelity"
                        );
                    }
                    const occurrence = {
                        id: msg.id,
                        chatGuid: msg.chatGuid,
                        text: msg.text,
                        scheduledFor: msg.scheduledFor,
                        schedule: msg.schedule,
                        subject: msg.subject,
                        method: msg.method,
                        effectId: msg.effectId,
                        selectedMessageGuid: msg.selectedMessageGuid,
                        partIndex: msg.partIndex,
                        attachmentName: msg.attachmentName
                    };
                    // Carry the stored send fidelity (subject/effect/reply/partIndex) and chosen
                    // transport into the send. The store rejects unknown persisted method values before
                    // dispatch; a genuinely absent method keeps the sender's normal Private-API-first behavior.
                    const method = msg.method === "narrow-attachment" ? undefined : msg.method;
                    if (msg.attachmentName) {
                        // Only the separately admitted narrow mode may dispatch a stored attachment.
                        // Legacy private-api rows remain inert; captions go in the SAME message.
                        if (msg.method !== "narrow-attachment") {
                            throw new Error("legacy scheduled attachment transport is retired");
                        }
                        const data = attachmentData;
                        if (!data) throw new Error("scheduled attachment data is missing or empty");
                        const key = `scheduled:${msg.id}:${msg.scheduledFor}:attachment`;
                        const completed = await this.#sendPart(
                            key,
                            "scheduled-attachment",
                            { ...occurrence, data },
                            () => this.#sendNarrowScheduledAttachment(msg, data)
                        );
                        if (completed) completedParts.push(completed);
                    } else {
                        if (msg.method === "narrow-attachment") {
                            throw new Error("scheduled narrow attachment data is missing");
                        }
                        const key = `scheduled:${msg.id}:${msg.scheduledFor}:text`;
                        const completed = await this.#sendPart(key, "scheduled-text", occurrence, tempGuid =>
                            this.#sender.sendText({
                                chatGuid: msg.chatGuid,
                                text: msg.text,
                                subject: msg.subject,
                                effectId: msg.effectId,
                                selectedMessageGuid: msg.selectedMessageGuid,
                                partIndex: msg.partIndex,
                                method,
                                tempGuid
                            })
                        );
                        if (completed) completedParts.push(completed);
                    }
                    // Capture one completion time and reuse it in the conditional write and any
                    // read-after-error proof. Recurrence catch-up uses that same instant.
                    const sentAt = this.#now();
                    const next = this.#nextFuture(msg.scheduledFor, msg.schedule, sentAt);
                    terminalIntent =
                        next == null
                            ? { kind: "sent", sentAt }
                            : { kind: "rescheduled", nextScheduledFor: next, sentAt };
                } catch (e) {
                    // Nothing was sent, and uploads or the send history were only busy: wait for a
                    // later tick instead of failing the message for good, for up to 15 minutes.
                    if (
                        completedParts.length === 0 &&
                        isBusyBeforeSending(e) &&
                        dueAt - msg.scheduledFor < SCHEDULED_BUSY_RETRY_MS
                    ) {
                        await this.#postpone(msg, e, stillPostponed);
                        continue;
                    }
                    await this.#recordFailure(msg, completedParts, e);
                    continue;
                }

                // Terminal persistence is outside the delivery catch. A lost markSent/reschedule
                // response can be reconciled, but an unproved outcome must never be overwritten by a
                // broad id-only markFailed fallback.
                const outcome = await this.#persistTerminal(msg, terminalIntent);
                if (outcome !== "committed" && outcome !== "reconciled") {
                    this.#terminalWriteUnconfirmed = true;
                    throw new Error(SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
                }
                await this.#notifyChange();
                this.#confirmCompleted(completedParts);
                sent++;
            }
        } finally {
            this.#postponed = stillPostponed;
        }
        return sent;
    }
}

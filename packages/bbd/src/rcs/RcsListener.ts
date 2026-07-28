import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { RcsCacheStore } from "./RcsCacheStore";
import type { RcsSidecarConversation, RcsSidecarMessage, RcsSidecarReaction } from "./rcsTypes";
import type { RcsMessagesPage } from "./rcsTypes";
import type { ChatV1 } from "@bluebubbles/protocol";
import {
    mapRcsConversationToChat,
    mapRcsMessageToMessageV1,
    rcsChatGuid,
    rcsMessageGuid,
    rcsHandle
} from "./rcsMapping";
import { diffReactions, emojiToAssociatedType, emojiToTapback } from "./rcsReactions";

/** The subset of {@link RcsSidecarService} the listener needs (narrow, so it's fakeable in tests). */
export interface RcsEventSource {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
}

/** The domain event name RCS bridge-health alerts are relayed under (Prompt 4 behavior). */
export const RCS_ALERT_EVENT = "rcs-alert";

/**
 * Sidecar `alertType`s that mean the bridge is DOWN / needs attention — the ones that fire the
 * one-shot "bridge down" push (Prompt 10). `GAIA_LOGGED_OUT` is the auth-expired reauth trigger;
 * the rest are phone-offline / browser-inactive / fatal-listen. Everything else (recovery, unknown)
 * does not push.
 */
const DOWN_ALERTS: ReadonlySet<string> = new Set<string>([
    "GAIA_LOGGED_OUT",
    "PHONE_NOT_RESPONDING",
    "BROWSER_INACTIVE",
    "BROWSER_INACTIVE_FROM_TIMEOUT",
    "BROWSER_INACTIVE_FROM_INACTIVITY",
    "LISTEN_FATAL_ERROR"
]);

/** Recovery `alertType`s — seeing one clears the down-alert dedup so a later drop re-notifies. */
const RECOVERY_ALERTS: ReadonlySet<string> = new Set<string>(["PHONE_RESPONDING_AGAIN", "BROWSER_ACTIVE"]);

/** Human-readable push copy per down-alert (data-only push; the app renders title/body). */
function describeBridgeDown(alertType: string): { title: string; body: string } {
    if (alertType === "PHONE_NOT_RESPONDING") {
        return { title: "RCS bridge: phone offline", body: "Your phone stopped responding — check its connection and charge." };
    }
    // GAIA_LOGGED_OUT / BROWSER_INACTIVE* / LISTEN_FATAL_ERROR all need a cookie refresh on the dashboard.
    return { title: "RCS bridge disconnected", body: "Re-authenticate on the server dashboard to keep receiving RCS messages." };
}

/** How many most-recent messages we backfill per conversation on connect (bounded; see #backfill). */
const BACKFILL_MSGS_PER_CONV = 200;
/** Page size for the backfill's `GET /conversations/:id/messages?count=` paging. */
const BACKFILL_PAGE_SIZE = 50;

/**
 * Hard cap on ONE backfill page request. Just past the sidecar's own 30s `rpcTimeout`, so
 * in the normal case Go times the libgm call out first and answers with the real, specific
 * error ("timed out waiting for Google Messages") instead of us aborting a request that was
 * about to explain itself.
 *
 * This exists because `fetch` without a signal waits FOREVER. `#backfillOne` is awaited
 * inside the `#backfilling` guard below, whose `finally` cannot run if the await never
 * returns — so a single wedged page permanently disabled ALL history backfill for the life
 * of the process, with no error, no log, and no crash. This is the belt to the sidecar's
 * braces: it also covers the sidecar being killed mid-request or the socket going silent,
 * neither of which any Go-side timeout can help with.
 */
const BACKFILL_PAGE_TIMEOUT_MS = 35_000;

/**
 * Alerts that mean "the phone/browser just resynced, so now is a good moment to look for
 * conversations that moved while we were not watching". Only a HINT — the reconciler discovers
 * on its own cadence regardless; this just lets it react sooner than the next scheduled pass.
 */
const SWEEP_HINT_ALERTS = new Set(["BROWSER_ACTIVE", "MOBILE_DATABASE_SYNC_COMPLETE"]);

/**
 * Error code carried on a `message-send-error` for a Google-side RCS delivery failure (an outbound
 * `failed` frame — too-large, recipient-lost-RCS, generic). Non-zero so the app renders a failed
 * bubble + retry; it is not an HTTP status (there is no request behind a delivery-phase failure).
 */
const RCS_DELIVERY_FAILED_CODE = 1;

/** The serialize-once → three-sinks fanout, reusing the backend's real sink handles. */
export interface RcsFanoutSinks {
    /** Push to authenticated socket clients (backend's `emitToAuthed`). Also carries `rcs-alert`. */
    emit: (event: string, data: unknown) => void;
    /** Hand a serialized message DTO to the webhook subscriber. */
    webhook: (type: "new-message" | "updated-message", dto: unknown) => void | Promise<void>;
    /** Deliver a push (FCM `AEAD_GCM_V1` etc.) for new messages. Optional. */
    notify?: (type: "new-message" | "updated-message", dto: unknown) => void | Promise<void>;
    /**
     * Relay a NON-message live event (typing indicators) to socket + webhook clients — the exact
     * iMessage helper-event path (`forwardHelperEvent`: emitToAuthed + webhookSubscriber.onEvent).
     * Optional: when absent, {@link emit} (socket only) is used as the fallback.
     */
    relayEvent?: (event: string, data: Record<string, unknown>) => void;
    /**
     * Report a FAILED outbound (from-me) send to the app as `message-send-error`, keyed by the guid
     * its optimistic bubble is stored under — the app's `tempGuid` when libgm echoed it, else the
     * real `rcs-<id>` guid. Lets a Google delivery failure flip the bubble to failed/retry instead
     * of leaving it looking un-sent. Optional: when absent, a `failed` frame falls through to the
     * ordinary message fanout (legacy behavior, no regression).
     */
    sendError?: (bubbleGuid: string, chatGuid: string, errorCode: number) => void;
}

export interface RcsListenerDeps {
    source: RcsEventSource;
    /** Live config gate (`rcsEnabled`) — no connection is opened while disabled. */
    enabled: () => boolean;
    cache: RcsCacheStore;
    fanout: RcsFanoutSinks;
    logger: Logger;
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
    /** Reconnect backoff (ms) between stream drops. Default 5s; injectable for tests. */
    reconnectDelayMs?: number;
    /** Most-recent messages to backfill per conversation. Default {@link BACKFILL_MSGS_PER_CONV}. */
    backfillPerConversation?: number;
    /** Per-page hard timeout. Default {@link BACKFILL_PAGE_TIMEOUT_MS}; tests shorten it. */
    backfillPageTimeoutMs?: number;
    /**
     * Fire ONE push when the bridge transitions to a down/auth-expired state (Prompt 10). The
     * listener de-dupes by alert type (a repeated same-type alert doesn't re-push; a recovery
     * clears the latch), so this is invoked only on the down-transition. The payload carries NO
     * message content (a fixed status string), so there is nothing to redact for hide-preview.
     * Optional: when absent, down-alerts still relay to the socket via {@link RcsFanoutSinks.emit}.
     */
    notifyBridgeDown?: (info: { alertType: string; title: string; body: string }) => void | Promise<void>;
    /**
     * Eager media prefetch: called with each arriving attachment's mediaID so the server captures
     * the DECRYPTED bytes into its on-disk cache the moment the media (and its key) arrive — while
     * they're still fetchable from Google — rather than only when the chat is opened. Optional;
     * when absent, media is fetched lazily on first view (no regression). Fire-and-forget.
     */
    prefetchMedia?: (mediaID: string) => void;
}

/**
 * The reconciler's hooks into the alert stream. The listener owns the ONE `/events` connection,
 * so it is the only component that ever sees a sidecar alert — the reconciler cannot subscribe
 * itself without opening a second stream, which the sidecar's per-subscriber buffer makes a bad
 * idea. Injected rather than imported so the listener keeps no dependency on the reconciler.
 */
export interface RcsReconcilerHooks {
    /** A browser/phone sync event says now is a good moment to look for new conversations. */
    hintDiscovery(): void;
    /** Google is rate-limiting us (PUSH_THROTTLE_STARTED / _ENDED). A hard stop, not a backoff. */
    setThrottled(on: boolean): void;
}

/**
 * The SINGLE consumer of the sidecar's long-lived `GET /events` NDJSON stream — the merge of
 * the Prompt-4 alert relay and the Prompt-5 message/conversation ingestion, so only ONE
 * `/events` connection is ever open (two subscribers would each get their own stream). Per line:
 *
 *  - `message`      → upsert into the cache, then fan out as `new-message` (first sight of the id)
 *                     or `updated-message` (a status/text advance on a known id) to socket + webhook
 *                     + push, reusing the same sinks as the iMessage fanout.
 *  - `ready`        → upsert the conversation snapshot + kick a bounded backfill of recent history.
 *  - `conversation` → upsert the conversation.
 *  - `alert`        → forward to socket clients as `rcs-alert` (unchanged Prompt-4 behavior).
 *  - `typing`       → relay as the SAME `typing-indicator` event iMessage emits (Prompt 9).
 *  - `heartbeat`/unknown → ignored.
 *
 * A `message` line's embedded `reactions[]` (a full current-state snapshot) is diffed against the
 * cached snapshot; each added/removed reaction is fanned out as a reaction `MessageV1` in the
 * IDENTICAL shape iMessage uses (associated message: `associatedMessageGuid` = the target's guid,
 * `associatedMessageType` = a classic tapback name / its "-" removal), so the app's existing
 * reaction UI renders it with no client changes (Prompt 9).
 *
 * Modeled as a {@link Service} like the other supervised pieces; `start()` returns immediately and
 * the read loop runs detached, reconnecting with a fixed backoff whenever the stream drops. A
 * disabled bridge opens no connection. Ingests ALL conversation types (SMS + RCS) — no filtering.
 */
export class RcsListener implements Service {
    readonly name = "rcs-listener";

    readonly #deps: RcsListenerDeps;
    readonly #fetch: typeof fetch;
    readonly #reconnectMs: number;
    readonly #backfillPerConv: number;
    readonly #pageTimeoutMs: number;
    #reconciler: RcsReconcilerHooks | null = null;
    #stopped = false;
    #abort: AbortController | null = null;
    #connected = false;
    #loop: Promise<void> | null = null;
    #backfilling = false;
    /** The most recent `alertType` seen on the stream — surfaced in the server-health `rcs` block. */
    #lastAlert: string | null = null;
    /** The down-alert type we last pushed for, so we don't re-notify until a recovery clears it. */
    #pushedDownAlert: string | null = null;
    /**
     * messageID → the app's tmpID, remembered from earlier OUTBOUND frames so a later status-only
     * `failed` update (which libgm may send without the tmpID) can still be matched to the right
     * optimistic bubble. Entries are dropped when the message reaches a terminal status; capped so a
     * never-terminal send can't leak (a dropped entry just falls back to the real `rcs-<id>` guid).
     */
    readonly #tmpIdByMessageId = new Map<string, string>();
    static readonly #MAX_TMPID_TRACKED = 2000;

    constructor(deps: RcsListenerDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
        this.#reconnectMs = deps.reconnectDelayMs ?? 5000;
        this.#backfillPerConv = deps.backfillPerConversation ?? BACKFILL_MSGS_PER_CONV;
        this.#pageTimeoutMs = deps.backfillPageTimeoutMs ?? BACKFILL_PAGE_TIMEOUT_MS;
    }

    /** Wire the reconciler's alert hooks. Optional — without it the listener behaves as before. */
    setReconcilerHooks(hooks: RcsReconcilerHooks): void {
        this.#reconciler = hooks;
    }

    start(): void {
        if (this.#loop) return;
        this.#stopped = false;
        // One-shot repair for threads that only ever existed as an in-memory DTO (see
        // #syntheticConv). Cheap — a single grouped anti-join — and a no-op once clean. Guarded
        // so a cache problem can never stop the listener from starting.
        try {
            const repaired = this.#deps.cache.repairOrphanedConversations();
            if (repaired.length > 0) {
                this.#deps.logger.warn(
                    `rcs listener: rebuilt ${repaired.length} message-first conversation(s) missing a chat row: ${repaired.join(", ")}`
                );
            }
        } catch (e) {
            this.#deps.logger.error("rcs listener: orphaned-conversation repair failed", e);
        }
        // Detached: never block the daemon's ordered startup on a long-lived stream.
        this.#loop = this.#runForever().catch(e =>
            this.#deps.logger.warn(`rcs listener loop crashed: ${(e as Error)?.message ?? e}`)
        );
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        this.#abort?.abort();
        this.#abort = null;
        this.#connected = false;
        await this.#loop?.catch(() => undefined);
        this.#loop = null;
    }

    health(): HealthStatus {
        if (!this.#deps.enabled()) return { ok: true, detail: "rcs listener disabled" };
        return { ok: true, detail: this.#connected ? "rcs listener connected" : "rcs listener reconnecting" };
    }

    /** The most recent bridge alert type seen (e.g. `GAIA_LOGGED_OUT`), or null. For server-health. */
    lastAlert(): string | null {
        return this.#lastAlert;
    }

    /**
     * Handle a sidecar `alert` line: relay it to socket clients (unchanged Prompt-4 behavior),
     * record it for the server-health block, and — on a DOWN transition — fire ONE de-duplicated
     * push. A recovery alert clears the latch so a later drop re-notifies.
     */
    #handleAlert(evt: Record<string, unknown>): void {
        const alertType = typeof evt.alertType === "string" ? evt.alertType : "";
        // Relay every alert to socket clients exactly as before (the pairing page listens on this).
        this.#deps.fanout.emit(RCS_ALERT_EVENT, evt);
        if (!alertType) return;
        this.#lastAlert = alertType;

        // Forward the two alerts the reconciler acts on. Deliberately BEFORE the recovery/down
        // classification below, because a throttle alert is neither and would otherwise fall
        // through the `if (!DOWN_ALERTS.has(...)) return` and never be seen.
        if (alertType === "PUSH_THROTTLE_STARTED") this.#reconciler?.setThrottled(true);
        else if (alertType === "PUSH_THROTTLE_ENDED") this.#reconciler?.setThrottled(false);
        else if (SWEEP_HINT_ALERTS.has(alertType)) this.#reconciler?.hintDiscovery();

        if (RECOVERY_ALERTS.has(alertType)) {
            // Bridge came back — arm the notifier so the next real down-transition pushes again.
            this.#pushedDownAlert = null;
            return;
        }
        if (!DOWN_ALERTS.has(alertType)) return;
        // Dedup: only push on the transition INTO this down-alert, not on every repeat/heartbeat.
        if (this.#pushedDownAlert === alertType) return;
        this.#pushedDownAlert = alertType;
        if (!this.#deps.notifyBridgeDown) return;
        const { title, body } = describeBridgeDown(alertType);
        Promise.resolve(this.#deps.notifyBridgeDown({ alertType, title, body })).catch(e =>
            this.#deps.logger.error("rcs bridge-down push failed", e)
        );
    }

    /** Reconnect loop: (re)open `/events` while enabled + running; back off between attempts. */
    async #runForever(): Promise<void> {
        while (!this.#stopped) {
            if (this.#deps.enabled() && this.#deps.source.isRunning()) {
                try {
                    await this.#consume();
                } catch (e) {
                    if (!this.#stopped) {
                        this.#deps.logger.debug(`rcs listener stream ended: ${(e as Error)?.message ?? e}`);
                    }
                }
            }
            this.#connected = false;
            if (this.#stopped) return;
            await this.#sleep(this.#reconnectMs);
        }
    }

    /** Open one `/events` stream and process lines until it ends or is aborted. */
    async #consume(): Promise<void> {
        const abort = new AbortController();
        this.#abort = abort;
        const res = await this.#fetch(`${this.#deps.source.baseUrl()}/events`, {
            headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
            signal: abort.signal
        });
        if (!res.ok || !res.body) throw new Error(`/events responded ${res.status}`);
        this.#connected = true;
        this.#deps.logger.debug("rcs listener: /events stream open");

        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl = buffer.indexOf("\n");
            while (nl !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (line) this.#handleLine(line);
                nl = buffer.indexOf("\n");
            }
        }
    }

    /** Parse + dispatch one NDJSON line by its `kind`. */
    #handleLine(line: string): void {
        let evt: Record<string, unknown> | null = null;
        try {
            evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
            this.#deps.logger.debug("rcs listener: skipped a non-JSON /events line");
            return;
        }
        if (!evt || typeof evt.kind !== "string") return;
        switch (evt.kind) {
            case "message":
                this.#ingestMessage(evt as unknown as RcsSidecarMessage);
                return;
            case "conversation":
                this.#deps.cache.upsertConversation(evt as unknown as RcsSidecarConversation);
                return;
            case "ready": {
                const convs = Array.isArray(evt.conversations)
                    ? (evt.conversations as RcsSidecarConversation[])
                    : [];
                this.#deps.cache.upsertConversations(convs);
                // Backfill recent history for the snapshot's conversations (detached, bounded).
                void this.#backfill(convs);
                return;
            }
            case "alert":
                this.#handleAlert(evt);
                return;
            case "typing":
                this.#relayTyping(evt);
                return;
            default:
                // heartbeat and anything unknown are ignored here.
                return;
        }
    }

    /** Remember messageID→tmpID for an in-flight outbound send, evicting the oldest past the cap. */
    #rememberTmpId(messageID: string, tmpID: string): void {
        if (this.#tmpIdByMessageId.size >= RcsListener.#MAX_TMPID_TRACKED) {
            const oldest = this.#tmpIdByMessageId.keys().next().value;
            if (oldest !== undefined) this.#tmpIdByMessageId.delete(oldest);
        }
        this.#tmpIdByMessageId.set(messageID, tmpID);
    }

    /** Upsert a live message into the cache, then fan it out (new vs updated by first-sight). */
    #ingestMessage(msg: RcsSidecarMessage): void {
        if (!msg.messageID || !msg.conversationID) return;
        let isNew = true;
        let changed = false;
        try {
            ({ isNew, changed } = this.#deps.cache.upsertMessage(msg));
        } catch (e) {
            this.#deps.logger.error("rcs listener: cache upsert failed", e);
            return;
        }

        // FORWARD-CURRENCY BOOKKEEPING (Phase 2 — recorded now, acted on by the Phase 3 sweep).
        //
        // Two separate facts, deliberately not one:
        //   - the watermark says "this is the newest id we hold for this conversation", which is
        //     what lets a later sweep decide whether the phone has moved on without us;
        //   - the journal says "we learned this, at this position", which is what lets a client
        //     ask for everything since N instead of having to have been connected at the instant.
        //
        // Gated on `isNew || changed` so the common re-delivery — socket and FCM both carrying the
        // same message — neither churns the journal nor drags an old row back to the head. Wrapped
        // because bookkeeping must never be able to break message fanout: a message that arrives
        // and is not journalled is recoverable by the sweep, but a throw here would drop it
        // entirely, which is the failure mode this whole plan exists to remove.
        if (isNew || changed) {
            try {
                this.#deps.cache.advanceWatermark(msg.conversationID, msg.messageID, msg.timestampMs ?? 0);
                this.#deps.cache.bumpIngestSeq(msg.messageID);
            } catch (e) {
                this.#deps.logger.warn(`rcs listener: forward-currency bookkeeping failed: ${(e as Error)?.message ?? e}`);
            }
        }
        // TEMP diagnostic (reaction-on-media investigation): log every incoming frame's shape. A
        // reaction that surfaces as a NEW message-with-attachment (spurious file push + attachment
        // bubble) will show here as `isNew=true atts>0`; a native reaction shows as a reaction diff.
        this.#deps.logger.info(
            `rcs frame: id=${msg.messageID} isNew=${isNew} type=${msg.type} fromMe=${msg.senderIsMe ? 1 : 0} ` +
                `atts=${msg.attachments?.length ?? 0} reactions=${msg.reactions?.length ?? 0} textLen=${(msg.text ?? "").length}`
        );

        // Track the app's tmpID for this OUTBOUND message so a later status-only `failed` update
        // (which libgm may send without the tmpID) can still be matched to the bubble.
        if (msg.senderIsMe && msg.tmpID) this.#rememberTmpId(msg.messageID, msg.tmpID);

        // A FAILED outbound send → surface it as `message-send-error` (matched to the optimistic
        // bubble by tempGuid) instead of an ordinary update that would still read as "sending".
        // Inbound download/decrypt failures (senderIsMe=false) are NOT send errors — they fall
        // through to the normal fanout below.
        if (msg.senderIsMe && msg.status === "failed" && this.#deps.fanout.sendError) {
            const tmpId = msg.tmpID || this.#tmpIdByMessageId.get(msg.messageID);
            this.#tmpIdByMessageId.delete(msg.messageID); // terminal — stop tracking
            const failConv = this.#deps.cache.getConversation(msg.conversationID) ?? this.#syntheticConv(msg);
            const failChat = mapRcsConversationToChat(failConv);
            this.#deps.fanout.sendError(tmpId ?? rcsMessageGuid(msg.messageID), failChat.guid, RCS_DELIVERY_FAILED_CODE);
            return; // failure surfaced; do NOT also fan it out as a normal (looks-sent) message
        }
        // A terminal success ends tracking too (keeps the tmpID map bounded to in-flight sends).
        if (msg.senderIsMe && (msg.status === "delivered" || msg.status === "read")) {
            this.#tmpIdByMessageId.delete(msg.messageID);
        }

        const type = isNew ? "new-message" : "updated-message";
        const conv = this.#deps.cache.getConversation(msg.conversationID) ?? this.#syntheticConv(msg);
        const chat = mapRcsConversationToChat(conv);
        const dto = { ...mapRcsMessageToMessageV1(msg, chat), chatGuid: chat.guid };

        // Push a fresh insert (wakes + notifies) AND any real status/text advance (delivered/read/
        // edit), but as a SILENT status sync — the app writes delivered/read/edited to its DB with
        // NO notification (see pushMessageSink; buildMessageIntents yields nothing for
        // updated-message), so a backgrounded RCS chat stops stalling at "Sent" until reopened.
        // `changed` gates OUT a re-delivery whose only difference is the reaction snapshot (relayed
        // separately below) — otherwise every reaction would wake the device for nothing. Backfill
        // fans out with push:false, so this only pushes LIVE first-hand frames.
        this.#fanoutMessage(type, dto, { push: isNew || changed });

        // Reactions ride ON the message frame as a full snapshot — diff + relay any change (Prompt 9).
        this.#relayReactions(msg, chat);

        // Eagerly cache each attachment's bytes NOW (the cache upsert above merged in any key), while
        // the media is still fetchable from Google — so a picture survives even if it's viewed days
        // later or never (a keyless attachment is skipped and re-tried on the frame that carries its key).
        if (this.#deps.prefetchMedia) {
            for (const att of msg.attachments ?? []) {
                if (att.mediaID) this.#deps.prefetchMedia(att.mediaID);
            }
        }
    }

    /**
     * Fan a RECOVERED (swept) message out to socket + webhook, never push.
     *
     * Exposed for the reconciler, which has no chat context of its own — building the DTO needs
     * the conversation lookup + `mapRcsConversationToChat`, and duplicating that in backend.ts
     * would be a second copy of the mapping to keep in step.
     *
     * NO PUSH, deliberately: a four-day recovery must not fire four days of notifications. The
     * message still reaches a connected client immediately, and the app's own cursor pull
     * (Phase 4) is what surfaces it after the fact. This is already strictly more than the
     * backward backfill does today, which fans out nothing at all.
     */
    fanoutRecovered(msg: RcsSidecarMessage, isNew: boolean): void {
        try {
            const conv = this.#deps.cache.getConversation(msg.conversationID) ?? this.#syntheticConv(msg);
            const chat = mapRcsConversationToChat(conv);
            const dto = { ...mapRcsMessageToMessageV1(msg, chat), chatGuid: chat.guid };
            this.#fanoutMessage(isNew ? "new-message" : "updated-message", dto, { push: false });
        } catch (e) {
            this.#deps.logger.debug(`rcs recovered-fanout failed for ${msg.messageID}: ${(e as Error)?.message ?? e}`);
        }
    }

    /** Serialize-once → socket + webhook (+ optional push) for one message-shaped DTO. */
    #fanoutMessage(
        type: "new-message" | "updated-message",
        dto: Record<string, unknown>,
        opts: { push: boolean }
    ): void {
        this.#deps.fanout.emit(type, dto);
        Promise.resolve(this.#deps.fanout.webhook(type, dto)).catch(e =>
            this.#deps.logger.error(`rcs webhook fanout (${type}) failed`, e)
        );
        if (opts.push && this.#deps.fanout.notify) {
            Promise.resolve(this.#deps.fanout.notify(type, dto)).catch(e =>
                this.#deps.logger.error(`rcs push fanout (${type}) failed`, e)
            );
        }
    }

    /**
     * Diff the message's reaction snapshot against the cached one; emit each added/removed reaction
     * as a reaction `MessageV1` (the app's associated-message shape), then persist the new snapshot.
     * Reactions fan out over socket + webhook but NEVER push (avoids "reacted with" notification
     * spam; iMessage tapbacks are low-signal). No emit on the backfill path — see {@link #backfillOne}.
     */
    #relayReactions(msg: RcsSidecarMessage, chat: ChatV1): void {
        const next = msg.reactions ?? [];
        let prev: RcsSidecarReaction[] = [];
        try {
            prev = this.#deps.cache.getReactions(msg.messageID);
        } catch (e) {
            this.#deps.logger.error("rcs listener: reaction snapshot read failed", e);
            return;
        }
        const { added, removed } = diffReactions(prev, next);
        // TEMP diagnostic (reaction-on-media investigation): confirms native reactions arrive as a
        // snapshot diff (vs. a degraded reaction that would instead show up as a new message above).
        if (added.length || removed.length) {
            this.#deps.logger.info(
                `rcs reactions on ${msg.messageID}: +${added.length} -${removed.length} ` +
                    `emojis=[${[...added, ...removed].map(r => r.emoji).join(",")}]`
            );
        }
        for (const r of added) this.#emitReaction(msg, chat, r, false);
        for (const r of removed) this.#emitReaction(msg, chat, r, true);
        if (added.length > 0 || removed.length > 0) {
            try {
                this.#deps.cache.replaceReactions(msg.messageID, next);
            } catch (e) {
                this.#deps.logger.error("rcs listener: reaction snapshot write failed", e);
            }
        }
    }

    /**
     * Emit ONE reaction as a `new-message` carrying the iMessage associated-message fields. The
     * synthetic guid is STABLE per (target, reactor, tapback) — so an add then a later removal
     * reuse the SAME guid and the app's upsert flips `associatedMessageType` from "love" → "-love"
     * (its collapse-by-(target,sender,baseType) reducer then drops the badge). Self-detection is
     * best-effort: the sidecar carries a raw participant id for the reactor, so isFromMe is true only
     * when it resolves to "me" — reactions I make on OTHER Google surfaces relay as from the peer.
     */
    #emitReaction(msg: RcsSidecarMessage, chat: ChatV1, reaction: RcsSidecarReaction, isRemoval: boolean): void {
        const isFromMe = reaction.sender === "me";
        const baseType = emojiToTapback(reaction.emoji);
        const senderKey = isFromMe ? "me" : reaction.sender.replace(/[^A-Za-z0-9]/g, "") || "peer";
        const reactionId = `reaction-${msg.messageID}-${senderKey}-${baseType}`;
        const base = mapRcsMessageToMessageV1(
            {
                messageID: reactionId,
                conversationID: msg.conversationID,
                sender: reaction.sender,
                senderIsMe: isFromMe,
                text: "",
                timestampMs: Date.now(),
                type: msg.type,
                status: isFromMe ? "sent" : "received",
                statusRaw: "",
                isOld: false,
                attachments: []
            },
            chat
        );
        const dto: Record<string, unknown> = {
            ...base,
            associatedMessageGuid: rcsMessageGuid(msg.messageID),
            associatedMessageType: emojiToAssociatedType(reaction.emoji, isRemoval),
            handle: isFromMe ? null : rcsHandle(reaction.sender),
            chatGuid: chat.guid
        };
        this.#fanoutMessage("new-message", dto, { push: false });
    }

    /** Relay a sidecar `typing` line as the SAME `typing-indicator` event iMessage emits. */
    #relayTyping(evt: Record<string, unknown>): void {
        const convId = typeof evt.conversationID === "string" ? evt.conversationID : "";
        if (!convId) return;
        const display = evt.isTyping === true;
        // The app reads `{ guid, display }` (src/core/realtime/events.ts TypingIndicatorPayload);
        // guid is the minted RCS chat guid so it routes to the right conversation.
        const data: Record<string, unknown> = { guid: rcsChatGuid(convId), display };
        if (this.#deps.fanout.relayEvent) this.#deps.fanout.relayEvent("typing-indicator", data);
        else this.#deps.fanout.emit("typing-indicator", data);
    }

    /**
     * A minimal conversation stand-in when a message arrives before its conversation is cached —
     * AND, critically, one that is PERSISTED.
     *
     * It used to be built and thrown away, which made a "message-first" thread permanently
     * invisible: `get-chats` serves from `listConversations()`, so a conversation that only ever
     * existed as an in-memory DTO is never listed however many messages arrive. That is how a
     * first-ever text from a new number lands in `rcs_messages` and still cannot be found in the
     * app — confirmed in production 2026-07-27 for conversations 221, 822 and 94.
     *
     * Safe to write: we only get here when `getConversation()` returned undefined, so this can
     * never clobber a real snapshot, and the next real `ready` snapshot upserts over it.
     */
    #syntheticConv(msg: RcsSidecarMessage): RcsSidecarConversation {
        const conv: RcsSidecarConversation = {
            conversationID: msg.conversationID,
            type: msg.type,
            name: "",
            participants: msg.senderIsMe ? [] : [msg.sender],
            isGroup: false,
            // Seed the snippet so the thread has a usable inbox preview immediately.
            lastMessageSnippet: msg.text ?? "",
            lastMessageTimestampMs: msg.timestampMs,
            unread: false
        };
        try {
            this.#deps.cache.upsertConversation(conv);
        } catch (e) {
            // Never let a cache write break message fanout — the DTO above still serves this frame.
            this.#deps.logger.error("rcs listener: failed to persist a message-first conversation", e);
        }
        return conv;
    }

    /**
     * Bounded backfill: for each conversation not already fully backfilled, page
     * `GET /conversations/:id/messages` (via the stored cursor) into the cache until we've
     * stored {@link RcsListenerDeps.backfillPerConversation} recent messages or the phone's
     * local history runs out. Historical rows are cached only — NOT fanned out (no push spam).
     * The cap is logged per the plan's no-silent-caps rule.
     */
    async #backfill(convs: readonly RcsSidecarConversation[]): Promise<void> {
        if (this.#backfilling) return; // one backfill sweep at a time
        this.#backfilling = true;
        try {
            for (const conv of convs) {
                if (this.#stopped) return;
                const state = this.#deps.cache.getCursor(conv.conversationID);
                if (state?.backfilledComplete) continue;
                await this.#backfillOne(conv.conversationID, state?.cursor ?? undefined);
            }
        } finally {
            this.#backfilling = false;
        }
    }

    async #backfillOne(convId: string, startCursor?: string): Promise<void> {
        let cursor = startCursor;
        let stored = 0;
        try {
            while (stored < this.#backfillPerConv) {
                if (this.#stopped) return;
                const page = await this.#fetchPage(convId, cursor);
                for (const m of page.messages) {
                    try {
                        this.#deps.cache.upsertMessage(m);
                        // Seed the reaction diff baseline for history WITHOUT emitting (no reaction
                        // spam for old messages). Only when non-empty, so a backfill sweep can't wipe
                        // a snapshot a live frame already recorded for the same message.
                        if (m.reactions && m.reactions.length > 0) {
                            this.#deps.cache.replaceReactions(m.messageID, m.reactions);
                        }
                        stored += 1;
                    } catch (e) {
                        this.#deps.logger.debug(`rcs backfill upsert failed: ${(e as Error)?.message ?? e}`);
                    }
                }
                cursor = page.cursor;
                if (!cursor || page.messages.length === 0) {
                    // Reached the end of the phone's local history for this conversation.
                    this.#deps.cache.setCursor(convId, null, true);
                    return;
                }
            }
            // Hit the per-conversation cap — persist the cursor so a later sweep can resume,
            // and log that we stopped short (more history remains on the phone).
            this.#deps.cache.setCursor(convId, cursor ?? null, false);
            this.#deps.logger.info(
                `rcs backfill: capped conversation ${convId} at ${this.#backfillPerConv} most-recent messages; more history remains on the phone (resume cursor stored)`
            );
        } catch (e) {
            this.#deps.logger.warn(`rcs backfill for ${convId} failed: ${(e as Error)?.message ?? e}`);
        }
    }

    /** One backfill page, bounded by {@link BACKFILL_PAGE_TIMEOUT_MS} — never an unbounded await. */
    async #fetchPage(convId: string, cursor?: string): Promise<RcsMessagesPage> {
        const base = this.#deps.source.baseUrl();
        const qs = new URLSearchParams({ count: String(BACKFILL_PAGE_SIZE) });
        if (cursor) qs.set("cursor", cursor);
        // The body read is INSIDE the try on purpose: the signal aborts the response stream
        // too, so a page that stalls halfway rejects out of json(), not fetch().
        try {
            const res = await this.#fetch(`${base}/conversations/${encodeURIComponent(convId)}/messages?${qs.toString()}`, {
                headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
                signal: AbortSignal.timeout(this.#pageTimeoutMs)
            });
            if (!res.ok) throw new Error(`messages page responded ${res.status}`);
            const body = (await res.json()) as RcsMessagesPage;
            return { messages: Array.isArray(body.messages) ? body.messages : [], cursor: body.cursor };
        } catch (e) {
            // Re-tag our own abort so the caller's log says "wedged", not a bare "fetch failed".
            const name = (e as { name?: unknown } | null)?.name;
            if (name === "TimeoutError" || name === "AbortError") {
                throw new Error(`messages page timed out after ${this.#pageTimeoutMs}ms — sidecar or phone wedged`);
            }
            throw e;
        }
    }

    #sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const t = setTimeout(resolve, ms);
            (t as { unref?: () => void }).unref?.();
        });
    }
}

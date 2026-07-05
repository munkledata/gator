import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { RcsCacheStore } from "./RcsCacheStore";
import type { RcsSidecarConversation, RcsSidecarMessage, RcsMessagesPage } from "./rcsTypes";
import { mapRcsConversationToChat, mapRcsMessageToMessageV1 } from "./rcsMapping";

/** The subset of {@link RcsSidecarService} the listener needs (narrow, so it's fakeable in tests). */
export interface RcsEventSource {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
}

/** The domain event name RCS bridge-health alerts are relayed under (Prompt 4 behavior). */
export const RCS_ALERT_EVENT = "rcs-alert";

/** How many most-recent messages we backfill per conversation on connect (bounded; see #backfill). */
const BACKFILL_MSGS_PER_CONV = 200;
/** Page size for the backfill's `GET /conversations/:id/messages?count=` paging. */
const BACKFILL_PAGE_SIZE = 50;

/** The serialize-once → three-sinks fanout, reusing the backend's real sink handles. */
export interface RcsFanoutSinks {
    /** Push to authenticated socket clients (backend's `emitToAuthed`). Also carries `rcs-alert`. */
    emit: (event: string, data: unknown) => void;
    /** Hand a serialized message DTO to the webhook subscriber. */
    webhook: (type: "new-message" | "updated-message", dto: unknown) => void | Promise<void>;
    /** Deliver a push (FCM `AEAD_GCM_V1` etc.) for new messages. Optional. */
    notify?: (type: "new-message" | "updated-message", dto: unknown) => void | Promise<void>;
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
 *  - `typing`/`heartbeat`/unknown → ignored here (typing is Prompt 9).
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
    #stopped = false;
    #abort: AbortController | null = null;
    #connected = false;
    #loop: Promise<void> | null = null;
    #backfilling = false;

    constructor(deps: RcsListenerDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
        this.#reconnectMs = deps.reconnectDelayMs ?? 5000;
        this.#backfillPerConv = deps.backfillPerConversation ?? BACKFILL_MSGS_PER_CONV;
    }

    start(): void {
        if (this.#loop) return;
        this.#stopped = false;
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
                this.#deps.fanout.emit(RCS_ALERT_EVENT, evt);
                return;
            default:
                // typing (Prompt 9), heartbeat, and anything unknown are ignored here.
                return;
        }
    }

    /** Upsert a live message into the cache, then fan it out (new vs updated by first-sight). */
    #ingestMessage(msg: RcsSidecarMessage): void {
        if (!msg.messageID || !msg.conversationID) return;
        let isNew = true;
        try {
            ({ isNew } = this.#deps.cache.upsertMessage(msg));
        } catch (e) {
            this.#deps.logger.error("rcs listener: cache upsert failed", e);
            return;
        }
        const type = isNew ? "new-message" : "updated-message";
        const conv = this.#deps.cache.getConversation(msg.conversationID) ?? this.#syntheticConv(msg);
        const chat = mapRcsConversationToChat(conv);
        const dto = { ...mapRcsMessageToMessageV1(msg, chat), chatGuid: chat.guid };

        this.#deps.fanout.emit(type, dto);
        Promise.resolve(this.#deps.fanout.webhook(type, dto)).catch(e =>
            this.#deps.logger.error(`rcs webhook fanout (${type}) failed`, e)
        );
        // Only fresh inserts get a push; a status/text update rides socket+webhook but must not re-alert.
        if (type === "new-message" && this.#deps.fanout.notify) {
            Promise.resolve(this.#deps.fanout.notify(type, dto)).catch(e =>
                this.#deps.logger.error(`rcs push fanout (${type}) failed`, e)
            );
        }
    }

    /** A minimal conversation stand-in when a message arrives before its conversation is cached. */
    #syntheticConv(msg: RcsSidecarMessage): RcsSidecarConversation {
        return {
            conversationID: msg.conversationID,
            type: msg.type,
            name: "",
            participants: msg.senderIsMe ? [] : [msg.sender],
            isGroup: false,
            lastMessageSnippet: "",
            lastMessageTimestampMs: msg.timestampMs,
            unread: false
        };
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

    async #fetchPage(convId: string, cursor?: string): Promise<RcsMessagesPage> {
        const base = this.#deps.source.baseUrl();
        const qs = new URLSearchParams({ count: String(BACKFILL_PAGE_SIZE) });
        if (cursor) qs.set("cursor", cursor);
        const res = await this.#fetch(
            `${base}/conversations/${encodeURIComponent(convId)}/messages?${qs.toString()}`,
            { headers: { Authorization: `Bearer ${this.#deps.source.secret}` } }
        );
        if (!res.ok) throw new Error(`messages page responded ${res.status}`);
        const body = (await res.json()) as RcsMessagesPage;
        return { messages: Array.isArray(body.messages) ? body.messages : [], cursor: body.cursor };
    }

    #sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const t = setTimeout(resolve, ms);
            (t as { unref?: () => void }).unref?.();
        });
    }
}

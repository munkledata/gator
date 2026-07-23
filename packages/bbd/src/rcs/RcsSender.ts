import type { Logger } from "../core/logger";
import type { RcsSidecarConversation } from "./rcsTypes";

/**
 * The narrow slice of {@link RcsSidecarService} the sender needs — just the loopback base URL
 * and the per-boot bearer. Supplied as a getter so `backend.ts` can hand it the sidecar
 * instance that is constructed AFTER the operation registry is built (the closure is only
 * dereferenced at request time, never during wiring). `RcsSidecarService` satisfies it.
 */
export interface RcsSidecarSource {
    baseUrl(): string;
    readonly secret: string;
}

/** The `POST /send` JSON body the sidecar answers with (status enum only — NO synchronous messageID). */
export interface RcsSendOutcome {
    /** libgm `SendMessageResponse.Status`: "SUCCESS" | "UNKNOWN" | "FAILURE_2|3|4". */
    status: string;
    /** The tmpID the sidecar used (the one we passed, or a sidecar-minted uuid) — the correlation key. */
    tmpID: string;
    /** The conversation type label ("SMS" | "MMS" | "RCS"). */
    type: string;
}

/** The `POST /send-reaction` JSON body the sidecar answers with. */
export interface RcsReactionOutcome {
    ok: boolean;
    success: boolean;
}

/** The sidecar's `POST /send-reaction` action verb. */
export type RcsReactionAction = "add" | "remove" | "switch";

/** The one send status the sidecar treats as accepted; anything else is a failure. */
const SEND_STATUS_SUCCESS = "SUCCESS";

/**
 * Timeout budgets for the sidecar calls. They must be GENEROUS — comfortably above the
 * sidecar's own internal retry ladder (pre-flight reconnect + reauth settle waits + 30s RPC
 * caps ≈ worst-case minutes for a text; media adds multi-minute upload legs) — because
 * aborting a still-succeeding send manufactures exactly the orphaned-success duplicate the
 * timeout exists to prevent. These fire only when the sidecar is genuinely wedged (its own
 * bounded budgets normally surface a clean error far earlier); without them a hung child
 * held the app→bbd request open until some upstream proxy gave up with an opaque 502.
 */
const SEND_TIMEOUT_MS = 5 * 60_000;
const MEDIA_TIMEOUT_MS = 12 * 60_000;
const AUX_TIMEOUT_MS = 60_000;

/**
 * A typed send failure the `send-message` op lets bubble up. `executeOperation` maps any
 * thrown Error to the standard 500 failure envelope (identical to the iMessage path, which
 * also throws `new Error(res.error)`), so the RN app's retry UI fires unchanged. The raw
 * status is carried for diagnostics: `http_<N>` (a sidecar HTTP failure), a libgm send
 * status ("FAILURE_3", "reaction_failed", …), or the transport classes minted here —
 * `timeout` (our AbortSignal fired) and `sidecar_unreachable` (fetch itself rejected, e.g.
 * ECONNREFUSED while the supervisor restarts the child).
 */
export class RcsSendError extends Error {
    readonly status: string;
    constructor(status: string, message: string) {
        super(message);
        this.name = "RcsSendError";
        this.status = status;
    }
}

/**
 * Derive a numeric error code for the app's `message-send-error` from a failed RCS send. An
 * HTTP-status failure (e.g. the sidecar's 502 on an ack-timeout) maps to that status so the app
 * can label it (502→"Bad Gateway", 504→"Gateway Timeout"); the transport classes map to their
 * conventional statuses (timeout→504, unreachable→503); any other failure → a generic non-zero
 * code so the bubble still shows failed + retry. Kept beside {@link RcsSendError} so the immediate-
 * ack media path and the `failed`-frame path in RcsListener classify failures identically.
 */
export function rcsSendErrorCode(err: unknown): number {
    if (err instanceof RcsSendError) {
        const m = /^http_(\d+)$/.exec(err.status);
        if (m) return Number(m[1]);
        if (err.status === "timeout") return 504;
        if (err.status === "sidecar_unreachable") return 503;
    }
    return 1;
}

/**
 * Whether a FAILED send-phase dispatch is worth an automatic client retry. True for the
 * transport classes (bridge restarting / unreachable / timed out) and sidecar 5xx (a
 * bridge-side hiccup — reauth race, dead long-poll — that the sidecar's own healing plus
 * time usually fixes). False for Google's own rejections and 4xx (bad request / media the
 * platform refuses): re-sending the identical payload cannot succeed, so an auto-retry
 * would only burn the client's attempt budget. Send-phase failures mean NOTHING reached
 * the recipient, so a retry can never duplicate — this flag is purely "can it help?".
 */
export function isRetryableRcsSendError(err: unknown): boolean {
    if (!(err instanceof RcsSendError)) return false;
    if (err.status === "timeout" || err.status === "sidecar_unreachable") return true;
    const m = /^http_(\d+)$/.exec(err.status);
    return m != null && Number(m[1]) >= 500;
}

export interface RcsSenderDeps {
    /** Getter for the sidecar's loopback base URL + bearer (see {@link RcsSidecarSource}). */
    source: () => RcsSidecarSource;
    logger: Logger;
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
}

/**
 * The outbound RCS action router's sidecar client — the counterpart to {@link MessageSender}
 * for `RCS;-;` chats. `actionOperations` branches on the chat-guid prefix and calls this
 * instead of the iMessage `MessageSender` (whose behavior is untouched). Every call is a thin,
 * bearer-authenticated POST onto the loopback sidecar, bounded by a per-class timeout and with
 * transport failures wrapped into typed {@link RcsSendError}s (see `#post`).
 *
 * Send correlation: libgm's `SendMessageResponse` carries ONLY a status enum — the real
 * server-assigned messageID is NOT returned synchronously; it arrives later on the sidecar's
 * `/events` stream as a `message` line (correlated by the tmpID we pass here). So `sendText`
 * returns the tmpID, and the op returns it as the ack guid; the eventual `new-message` fanout
 * (via {@link RcsListener}) reconciles the app's optimistic bubble — mirroring how the iMessage
 * AppleScript fallback path also returns no real guid and relies on the socket echo.
 *
 * Prompt 9 adds media send (`/send-media`), reactions (`/send-reaction`), and REAL mark-read
 * (`/mark-read`) + typing (`/typing`) — the sidecar's start-only typing means `setTyping(false)`
 * still POSTs but the sidecar treats it as a no-op (libgm has no stop-typing wire message).
 */
export class RcsSender {
    readonly #deps: RcsSenderDeps;
    readonly #fetch: typeof fetch;
    readonly #logger: Logger;

    constructor(deps: RcsSenderDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
        this.#logger = deps.logger.child({ component: "RcsSender" });
    }

    /**
     * One bearer-authenticated POST to the sidecar, bounded by `timeoutMs`. `fetch` REJECTS
     * (never resolves) on transport failures — ECONNREFUSED while the supervisor restarts the
     * child, a severed socket, or our abort firing — and untyped those surfaced as a bare
     * "fetch failed" TypeError, which `rcsSendErrorCode` could only map to the generic `1`.
     * Wrapping them as typed `RcsSendError`s ("timeout" / "sidecar_unreachable") lets every
     * consumer (op error envelope, async `message-send-error` code, the retryable classifier)
     * tell a bridge-side transport failure from a Google rejection.
     */
    async #post(path: string, body: unknown, timeoutMs: number, opLabel: string): Promise<Response> {
        const src = this.#deps.source();
        try {
            return await this.#fetch(`${src.baseUrl()}${path}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${src.secret}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs)
            });
        } catch (e) {
            if (e instanceof RcsSendError) throw e;
            const name = (e as { name?: unknown } | null)?.name;
            if (name === "TimeoutError" || name === "AbortError") {
                this.#logger.warn(`rcs ${opLabel} timed out after ${timeoutMs}ms — sidecar wedged?`);
                throw new RcsSendError("timeout", `RCS ${opLabel} timed out waiting for the bridge`);
            }
            const detail = e instanceof Error ? e.message : String(e);
            this.#logger.warn(`rcs ${opLabel} could not reach the sidecar (restarting?): ${detail}`);
            throw new RcsSendError("sidecar_unreachable", `RCS bridge is unreachable (restarting?): ${detail}`);
        }
    }

    /**
     * Send a plain text to an RCS/SMS conversation via the sidecar's `POST /send`. The
     * `tmpID` (the app's `tempGuid`) is passed through so the async `message` event can be
     * correlated back. libgm auto-handles the RCS→SMS fallback transparently and still reports
     * `SUCCESS`, so we do NOT force-fail on the send-mode — only a non-SUCCESS status (or an
     * HTTP/transport error) throws.
     */
    async sendText(conversationID: string, text: string, tmpID?: string): Promise<RcsSendOutcome> {
        // Never log message text at info (debug only) or the bearer.
        this.#logger.debug(`rcs send → conversation ${conversationID} (${text.length} chars)`);
        const res = await this.#post("/send", { conversationID, text, tmpID }, SEND_TIMEOUT_MS, "send");
        if (!res.ok) {
            const detail = await safeErrText(res);
            this.#logger.warn(`rcs send failed (HTTP ${res.status}) on conversation ${conversationID}${detail}`);
            throw new RcsSendError("http_" + String(res.status), `RCS send failed (HTTP ${res.status})${detail}`);
        }
        const body = (await res.json()) as Partial<RcsSendOutcome>;
        const status = typeof body.status === "string" ? body.status : "UNKNOWN";
        if (status !== SEND_STATUS_SUCCESS) {
            this.#logger.warn(`rcs send rejected by Google Messages (status ${status}) on conversation ${conversationID}`);
            throw new RcsSendError(status, `RCS send was not accepted by Google Messages (status: ${status})`);
        }
        return {
            status,
            tmpID: typeof body.tmpID === "string" && body.tmpID.length > 0 ? body.tmpID : tmpID ?? "",
            type: typeof body.type === "string" ? body.type : ""
        };
    }

    /**
     * Find (or create) the 1:1 conversation for an address via the sidecar's
     * `POST /conversations`. Used by `new-chat` so the app can START an RCS conversation, not
     * just reply. Returns the normalized conversation (the caller caches it + mints the guid).
     */
    async getOrCreateConversation(address: string): Promise<RcsSidecarConversation> {
        const res = await this.#post("/conversations", { address }, SEND_TIMEOUT_MS, "create-conversation");
        if (!res.ok) {
            const detail = await safeErrText(res);
            this.#logger.warn(`rcs create-conversation failed (HTTP ${res.status})${detail}`);
            throw new RcsSendError("http_" + String(res.status), `RCS create-conversation failed (HTTP ${res.status})${detail}`);
        }
        return (await res.json()) as RcsSidecarConversation;
    }

    /**
     * Send a media attachment (optionally with a caption) via the sidecar's `POST /send-media`.
     * The sidecar uploads the bytes (client-side AES-GCM) then sends them. Same async-correlation
     * contract as {@link sendText}: no synchronous messageID — the real id lands later on `/events`.
     */
    async sendMedia(
        conversationID: string,
        text: string,
        fileName: string,
        mimeType: string,
        dataBase64: string,
        tmpID?: string
    ): Promise<RcsSendOutcome> {
        // Never log the bytes/caption at info; debug only, and only sizes/names.
        this.#logger.debug(`rcs send-media → conversation ${conversationID} (${mimeType}, ${dataBase64.length}b64 chars)`);
        const res = await this.#post(
            "/send-media",
            { conversationID, text, fileName, mimeType, dataBase64, tmpID },
            MEDIA_TIMEOUT_MS,
            "send-media"
        );
        if (!res.ok) {
            const detail = await safeErrText(res);
            this.#logger.warn(`rcs send-media failed (HTTP ${res.status}) on conversation ${conversationID}${detail}`);
            throw new RcsSendError("http_" + String(res.status), `RCS send-media failed (HTTP ${res.status})${detail}`);
        }
        const body = (await res.json()) as Partial<RcsSendOutcome>;
        const status = typeof body.status === "string" ? body.status : "UNKNOWN";
        if (status !== SEND_STATUS_SUCCESS) {
            this.#logger.warn(`rcs send-media rejected by Google Messages (status ${status}) on conversation ${conversationID}`);
            throw new RcsSendError(status, `RCS send-media was not accepted by Google Messages (status: ${status})`);
        }
        return {
            status,
            tmpID: typeof body.tmpID === "string" && body.tmpID.length > 0 ? body.tmpID : tmpID ?? "",
            type: typeof body.type === "string" ? body.type : ""
        };
    }

    /**
     * Add/remove/switch an emoji reaction on a message via the sidecar's `POST /send-reaction`.
     * `messageID` is the sidecar message id (the caller strips the `rcs-` guid prefix); `emoji`
     * is the already-mapped glyph (see {@link resolveOutboundReaction}). A non-`success` result or
     * an HTTP/transport error throws so the op maps it to the standard failure envelope.
     */
    async sendReaction(
        conversationID: string,
        messageID: string,
        emoji: string,
        action: RcsReactionAction
    ): Promise<RcsReactionOutcome> {
        this.#logger.debug(`rcs send-reaction (${action}) → conversation ${conversationID}, message ${messageID}`);
        const res = await this.#post(
            "/send-reaction",
            { conversationID, messageID, emoji, action },
            SEND_TIMEOUT_MS,
            "send-reaction"
        );
        if (!res.ok) {
            const detail = await safeErrText(res);
            this.#logger.warn(`rcs send-reaction failed (HTTP ${res.status}) on conversation ${conversationID}, message ${messageID}${detail}`);
            throw new RcsSendError("http_" + String(res.status), `RCS send-reaction failed (HTTP ${res.status})${detail}`);
        }
        const body = (await res.json()) as Partial<RcsReactionOutcome>;
        const success = body.success === true;
        if (!success) {
            this.#logger.warn(`rcs reaction rejected by Google Messages on conversation ${conversationID}, message ${messageID}`);
            throw new RcsSendError("reaction_failed", "RCS reaction was not accepted by Google Messages");
        }
        return { ok: body.ok === true, success };
    }

    /**
     * Mark a conversation read via the sidecar's `POST /mark-read`. `messageID` is optional — the
     * sidecar defaults to the conversation's latest message when omitted (which is what the app's
     * `mark-chat-read` op wants). A non-2xx response throws (mapped to the failure envelope).
     */
    async markRead(conversationID: string, messageID?: string): Promise<void> {
        this.#logger.debug(`rcs mark-read → conversation ${conversationID}`);
        const res = await this.#post(
            "/mark-read",
            messageID ? { conversationID, messageID } : { conversationID },
            AUX_TIMEOUT_MS,
            "mark-read"
        );
        if (!res.ok) {
            const detail = await safeErrText(res);
            this.#logger.warn(`rcs mark-read failed (HTTP ${res.status}) on conversation ${conversationID}${detail}`);
            throw new RcsSendError("http_" + String(res.status), `RCS mark-read failed (HTTP ${res.status})${detail}`);
        }
    }

    /**
     * Start/stop the typing indicator via the sidecar's `POST /typing`. NOTE: the sidecar is
     * START-ONLY — `typing:false` is accepted but a no-op there (libgm has no stop-typing wire
     * message; the recipient's indicator simply times out). We still POST `false` so the op stays
     * a single uniform path; the sidecar drops it. A non-2xx response throws.
     */
    async setTyping(conversationID: string, on: boolean): Promise<void> {
        this.#logger.debug(`rcs set-typing (${on ? "start" : "stop (sidecar no-op)"}) → conversation ${conversationID}`);
        const res = await this.#post("/typing", { conversationID, typing: on }, AUX_TIMEOUT_MS, "typing");
        if (!res.ok) {
            const detail = await safeErrText(res);
            throw new RcsSendError("http_" + String(res.status), `RCS typing failed (HTTP ${res.status})${detail}`);
        }
    }
}

/** Best-effort read of the sidecar's `{ "error": "..." }` body for a failure message; never throws. */
async function safeErrText(res: Response): Promise<string> {
    try {
        const body = (await res.json()) as { error?: unknown };
        return typeof body.error === "string" && body.error.length > 0 ? `: ${body.error}` : "";
    } catch {
        return "";
    }
}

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

/** The one send status the sidecar treats as accepted; anything else is a failure. */
const SEND_STATUS_SUCCESS = "SUCCESS";

/**
 * A typed send failure the `send-message` op lets bubble up. `executeOperation` maps any
 * thrown Error to the standard 500 failure envelope (identical to the iMessage path, which
 * also throws `new Error(res.error)`), so the RN app's retry UI fires unchanged. The raw
 * status is carried for diagnostics.
 */
export class RcsSendError extends Error {
    readonly status: string;
    constructor(status: string, message: string) {
        super(message);
        this.name = "RcsSendError";
        this.status = status;
    }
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
 * bearer-authenticated POST onto the loopback sidecar.
 *
 * Send correlation: libgm's `SendMessageResponse` carries ONLY a status enum — the real
 * server-assigned messageID is NOT returned synchronously; it arrives later on the sidecar's
 * `/events` stream as a `message` line (correlated by the tmpID we pass here). So `sendText`
 * returns the tmpID, and the op returns it as the ack guid; the eventual `new-message` fanout
 * (via {@link RcsListener}) reconciles the app's optimistic bubble — mirroring how the iMessage
 * AppleScript fallback path also returns no real guid and relies on the socket echo.
 *
 * mark-read and typing are NOT yet implemented: the committed sidecar exposes no route for
 * either (only `/send`, `/send-media`, `/conversations`, `/media`, `/events`, pairing, status).
 * Those methods no-op with a TODO log so the RCS branch of `mark-chat-read`/`start|stop-typing`
 * never falls through to the iMessage Private API (which would error on an RCS guid). They land
 * when the sidecar grows `MarkRead`/`SetTyping` routes (Prompt 9).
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
     * Send a plain text to an RCS/SMS conversation via the sidecar's `POST /send`. The
     * `tmpID` (the app's `tempGuid`) is passed through so the async `message` event can be
     * correlated back. libgm auto-handles the RCS→SMS fallback transparently and still reports
     * `SUCCESS`, so we do NOT force-fail on the send-mode — only a non-SUCCESS status (or an
     * HTTP/transport error) throws.
     */
    async sendText(conversationID: string, text: string, tmpID?: string): Promise<RcsSendOutcome> {
        const src = this.#deps.source();
        // Never log message text at info (debug only) or the bearer.
        this.#logger.debug(`rcs send → conversation ${conversationID} (${text.length} chars)`);
        const res = await this.#fetch(`${src.baseUrl()}/send`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${src.secret}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ conversationID, text, tmpID })
        });
        if (!res.ok) {
            const detail = await safeErrText(res);
            throw new RcsSendError("http_" + String(res.status), `RCS send failed (HTTP ${res.status})${detail}`);
        }
        const body = (await res.json()) as Partial<RcsSendOutcome>;
        const status = typeof body.status === "string" ? body.status : "UNKNOWN";
        if (status !== SEND_STATUS_SUCCESS) {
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
        const src = this.#deps.source();
        const res = await this.#fetch(`${src.baseUrl()}/conversations`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${src.secret}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ address })
        });
        if (!res.ok) {
            const detail = await safeErrText(res);
            throw new RcsSendError("http_" + String(res.status), `RCS create-conversation failed (HTTP ${res.status})${detail}`);
        }
        return (await res.json()) as RcsSidecarConversation;
    }

    /**
     * TODO (Prompt 9): the committed sidecar exposes no mark-read route. No-op so the RCS
     * branch of `mark-chat-read` succeeds locally without touching the iMessage Private API.
     */
    async markRead(conversationID: string): Promise<void> {
        this.#logger.debug(`rcs mark-read skipped (no sidecar route yet) for conversation ${conversationID}`);
    }

    /**
     * TODO (Prompt 9): the committed sidecar exposes no typing route. No-op so the RCS branch
     * of `start-typing`/`stop-typing` succeeds locally without touching the iMessage Private API.
     */
    async setTyping(conversationID: string, on: boolean): Promise<void> {
        this.#logger.debug(`rcs set-typing (${on ? "on" : "off"}) skipped (no sidecar route yet) for conversation ${conversationID}`);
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

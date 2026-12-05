import net from "node:net";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { HELPER_PROTOCOL_VERSION, type HelperHandshake } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { safeEqual } from "../api/auth";
import { encodeFrame, FrameDecoder } from "./framing";
import { parseHelperEvent } from "./eventValidation";
import type { PrivateApiArtifactOwnership } from "./PrivateApiArtifactOwnership";
import { TransactionCapacityError, TransactionManager } from "./transactionManager";
import { checkHelperRequestGroupTarget, type IMessageGroupTargetReader } from "./IMessageGroupTargetGuard";

export interface TransportRequest {
    action: string;
    data?: Record<string, unknown>;
}

export interface TransportResponse {
    data?: Record<string, unknown>;
    error?: string;
    /** The message GUID the dylib created — a real send ack. */
    identifier?: string;
    /**
     * Any OTHER top-level keys the helper put beside `transactionId` in its reply.
     * Several helper queries answer with sibling keys instead of a nested `data`
     * object (e.g. `check-imessage-availability` → `{ transactionId, available }`,
     * `should-offer-nickname-sharing` → `{ transactionId, share }`), so the caller
     * reads those here. Present only when at least one such key exists.
     */
    extra?: Record<string, unknown>;
}

export type PrivateApiDispatchState = "not_dispatched" | "outcome_unknown";

/**
 * A transport failure with an explicit side-effect boundary. `not_dispatched` means no frame was
 * handed to the authenticated helper socket. `outcome_unknown` means the frame was written but its
 * acknowledgement was lost or timed out, so the helper may already have performed the action.
 */
export class PrivateApiTransportError extends Error {
    constructor(
        readonly dispatchState: PrivateApiDispatchState,
        message: string,
        cause?: unknown
    ) {
        super(message, { cause });
        this.name = "PrivateApiTransportError";
    }
}

/**
 * M1: a group command whose target chat.db does not prove to be exactly one iMessage group (style 43,
 * service iMessage). Nothing was written to the helper. Each group sender turns this into its own
 * typed 400 "invalid target" answer; any caller that does not still sees a not-dispatched failure.
 */
export class PrivateApiGroupTargetRefusedError extends PrivateApiTransportError {
    constructor() {
        super("not_dispatched", PRIVATE_API_GROUP_TARGET_REFUSED_MESSAGE);
        this.name = "PrivateApiGroupTargetRefusedError";
    }
}

export function privateApiDispatchMayHaveOccurred(error: unknown): boolean {
    return error instanceof PrivateApiTransportError && error.dispatchState === "outcome_unknown";
}

/** Return values are ignored; async work is tracked, and the signal aborts when its transport stops. */
export type EventHandler = (event: string, data: Record<string, unknown>, signal: AbortSignal) => unknown;

export interface PrivateApiTransport {
    send(request: TransportRequest, timeoutMs?: number): Promise<TransportResponse>;
    isConnected(): boolean;
    onEvent(handler: EventHandler): void;
    stop(): Promise<void>;
}

export interface PrivateApiTransportStatus {
    listening: boolean;
    connected: boolean;
}

export interface FramedUdsTransportOptions {
    socketPath: string;
    /** Shared secret the dylib must present in its handshake. It is kept only in memory. */
    secret: string;
    /** Exact helper role admitted on this socket. */
    expectedProcess: HelperHandshake["process"];
    /** Clears a stale socket before listening and refuses to start over a live one. */
    artifactOwnership: PrivateApiArtifactOwnership;
    logger: Logger;
    defaultTimeoutMs?: number;
    /** Test-only lower admission limit. Production remains fixed at the manager's cap of 64. */
    maxPendingTransactions?: number;
    /** Test-only shorter pushed-event drain deadline. Production defaults to five seconds. */
    eventDrainTimeoutMs?: number;
    /** Bound caller wait without releasing ownership of unresolved physical lifecycle work. */
    lifecycleDeadlineMs?: number;
    /** Test seam only; production always uses HELPER_ACTIONS_BY_ROLE for its role. */
    isActionAllowed?: (action: string) => boolean;
    /**
     * Read-only chat.db access for the M1 group-target guard (IMessageGroupTargetGuard.ts). Without
     * it, every group command is refused as not dispatched.
     */
    groupTargetReader?: IMessageGroupTargetReader;
}

/**
 * These are the only actions bbd's narrow senders send (src/private-api/IMessage*.ts and
 * FaceTime*.ts). The pinned helpers still run older broad actions, such as delete-chat,
 * delete-message, send-message and send-multipart. This list, not whichever code holds the
 * transport, keeps those off the socket. A new narrow sender must add its action here.
 */
export const HELPER_ACTIONS_BY_ROLE: Readonly<Record<HelperHandshake["process"], ReadonlySet<string>>> = {
    messages: new Set([
        "check-imessage-availability",
        "get-account-info",
        "modify-active-alias",
        "mark-chat-read",
        "mark-chat-unread",
        "start-typing",
        "stop-typing",
        "send-narrow-plain-message",
        "send-narrow-formatted-message",
        "send-narrow-effect",
        "send-narrow-mention",
        "send-narrow-reply",
        "send-narrow-reaction",
        "send-narrow-contact",
        "send-narrow-location",
        "send-attachment",
        "create-chat",
        "edit-narrow-message",
        "unsend-narrow-message",
        "delete-narrow-whole-message",
        "rename-narrow-group",
        "set-narrow-group-photo",
        "remove-narrow-group-photo",
        "add-narrow-group-participant",
        "remove-narrow-group-participant",
        "leave-narrow-group",
        // FP-006. Each is sent only by its own sender, and only while that feature's server switch is
        // on (a listed FP-006 helper build plus the owner setting); see IMessageRestoredFeatures.ts.
        "send-narrow-tapback",
        "send-narrow-part-reply",
        "edit-narrow-group-message",
        "unsend-narrow-group-message",
        "send-narrow-group-effect",
        "send-narrow-group-formatted-message",
        "mark-narrow-group-read",
        "mark-narrow-group-unread",
        "send-narrow-group-contact",
        "send-narrow-group-location",
        "send-narrow-attachments",
        "send-narrow-subject-message",
        "clear-narrow-group-name",
        "create-narrow-imessage-group"
    ]),
    facetime: new Set([
        "create-narrow-facetime-link",
        "start-narrow-facetime-call",
        "answer-narrow-facetime-call",
        "leave-narrow-facetime-call"
    ])
};

const PRIVATE_API_CAPACITY_MESSAGE =
    "the private API request was not dispatched because the helper is busy; retry shortly";
const PRIVATE_API_INVALID_REPLY_MESSAGE = "helper returned an invalid reply; request outcome is unknown";
const PRIVATE_API_INVALID_REQUEST_MESSAGE =
    "the private API request was not dispatched because its envelope is invalid";
/** Fixed text; it never names the refused action. */
const PRIVATE_API_ACTION_NOT_ALLOWED_MESSAGE =
    "the private API request was not dispatched because this helper does not accept that action";
/** Fixed text; it never names the chat. */
const PRIVATE_API_GROUP_TARGET_REFUSED_MESSAGE =
    "the private API request was not dispatched because its target is not exactly one iMessage group";
const PRIVATE_API_GROUP_TARGET_UNAVAILABLE_MESSAGE =
    "the private API request was not dispatched because its group target could not be checked";
const PRIVATE_API_START_CANCELLED_MESSAGE =
    "private-api transport startup was cancelled because the transport is stopping";
const PRIVATE_API_EVENT_DRAIN_INCOMPLETE_MESSAGE = "private-api event handler shutdown did not complete";
export const PRIVATE_API_HANDSHAKE_TIMEOUT_MS = 30_000;
const PRIVATE_API_EVENT_DRAIN_TIMEOUT_MS = 5_000;
const PRIVATE_API_LIFECYCLE_DEADLINE_MS = 30_000;
const MAX_HELPER_ACTION_BYTES = 128;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Validate only the generic envelope owned by this transport. send() separately decides which
 * actions this helper role may be sent, and which fields an action's data needs remains the
 * responsibility of the role-specific helper.
 */
function isValidTransportRequest(value: unknown): value is TransportRequest {
    if (!isRecord(value)) return false;
    const action = value["action"];
    if (
        typeof action !== "string" ||
        action.length === 0 ||
        action.length > MAX_HELPER_ACTION_BYTES ||
        action.trim() !== action ||
        Buffer.byteLength(action, "utf8") > MAX_HELPER_ACTION_BYTES
    ) {
        return false;
    }
    return !hasOwn(value, "data") || value["data"] === undefined || isRecord(value["data"]);
}

function classifyTransportResponse(message: Record<string, unknown>): TransportResponse | undefined {
    const response: TransportResponse = {};
    if (hasOwn(message, "data")) {
        const data = message["data"];
        if (!isRecord(data)) return undefined;
        response.data = data;
    }
    if (hasOwn(message, "error")) {
        const error = message["error"];
        if (typeof error !== "string") return undefined;
        response.error = error;
    }
    if (hasOwn(message, "identifier")) {
        const identifier = message["identifier"];
        if (typeof identifier !== "string") return undefined;
        response.identifier = identifier;
    }

    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(message)) {
        if (key !== "transactionId" && key !== "data" && key !== "error" && key !== "identifier") {
            extra[key] = value;
        }
    }
    if (Object.keys(extra).length > 0) response.extra = extra;
    return response;
}

interface ClientConnection {
    readonly socket: net.Socket;
    readonly decoder: FrameDecoder;
    authenticated: boolean;
    handshakeTimer: ReturnType<typeof setTimeout> | null;
}

interface LifecycleCommandControl {
    callerDeadlineExpired: boolean;
    cancelled: boolean;
}

interface StartLifecycleCommand {
    readonly kind: "start";
    readonly lease: Promise<void>;
    readonly physicalSettlement: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (reason: unknown) => void;
    readonly control: LifecycleCommandControl;
}

interface StopLifecycleCommand {
    readonly kind: "stop";
    readonly lease: Promise<void>;
    readonly physicalSettlement: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (reason: unknown) => void;
    readonly control: LifecycleCommandControl;
}

type LifecycleCommand = StartLifecycleCommand | StopLifecycleCommand;

interface EventLifecycleGeneration {
    readonly controller: AbortController;
    readonly tasks: Set<Promise<void>>;
    accepting: boolean;
}

async function settlesWithin(tasks: readonly Promise<void>[], timeoutMs: number): Promise<boolean> {
    if (tasks.length === 0) return true;
    return await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        void Promise.allSettled(tasks).then(() => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}

/**
 * The hardened replacement for the legacy `PrivateApiService`.
 *
 * A Unix-domain socket (0600) instead of a world-open localhost TCP port; a
 * shared-secret + version handshake before any action is accepted; length-prefixed
 * framing; a Map-based transaction manager. The dylib connects in, authenticates,
 * then exchanges length-prefixed JSON frames.
 */
export class FramedUdsTransport implements PrivateApiTransport {
    readonly #socketPath: string;
    readonly #secret: string;
    readonly #expectedProcess: HelperHandshake["process"];
    readonly #isActionAllowed: (action: string) => boolean;
    readonly #groupTargetReader: IMessageGroupTargetReader | undefined;
    readonly #artifactOwnership: PrivateApiArtifactOwnership;
    readonly #logger: Logger;
    readonly #txn: TransactionManager<TransportResponse>;
    readonly #eventHandlers: EventHandler[] = [];
    readonly #eventDrainTimeoutMs: number;
    readonly #lifecycleDeadlineMs: number;

    #server: net.Server | null = null;
    #acceptingConnections = false;
    #lifecycleTail: Promise<void> = Promise.resolve();
    #latestLifecycle: LifecycleCommand | null = null;
    #activeClient: ClientConnection | null = null;
    #candidateClient: ClientConnection | null = null;
    #eventGeneration: EventLifecycleGeneration | null = null;

    constructor(opts: FramedUdsTransportOptions) {
        this.#socketPath = opts.socketPath;
        this.#secret = opts.secret;
        if (opts.expectedProcess !== "messages" && opts.expectedProcess !== "facetime") {
            throw new RangeError("private API expected process must be messages or facetime");
        }
        this.#expectedProcess = opts.expectedProcess;
        this.#isActionAllowed =
            opts.isActionAllowed ?? (action => HELPER_ACTIONS_BY_ROLE[this.#expectedProcess].has(action));
        this.#groupTargetReader = opts.groupTargetReader;
        this.#artifactOwnership = opts.artifactOwnership;
        this.#logger = opts.logger.child({ component: "FramedUdsTransport" });
        this.#eventDrainTimeoutMs = opts.eventDrainTimeoutMs ?? PRIVATE_API_EVENT_DRAIN_TIMEOUT_MS;
        if (!Number.isSafeInteger(this.#eventDrainTimeoutMs) || this.#eventDrainTimeoutMs <= 0) {
            throw new RangeError("private API event drain timeout must be a positive safe integer");
        }
        this.#lifecycleDeadlineMs = opts.lifecycleDeadlineMs ?? PRIVATE_API_LIFECYCLE_DEADLINE_MS;
        if (
            !Number.isSafeInteger(this.#lifecycleDeadlineMs) ||
            this.#lifecycleDeadlineMs <= 0 ||
            this.#lifecycleDeadlineMs > MAX_TIMER_DELAY_MS
        ) {
            throw new RangeError(
                `private API lifecycle deadline must be an integer between 1 and ${MAX_TIMER_DELAY_MS}`
            );
        }
        this.#txn = new TransactionManager<TransportResponse>(
            opts.defaultTimeoutMs ?? 30_000,
            opts.maxPendingTransactions
        );
    }

    start(): Promise<void> {
        if (this.#latestLifecycle?.kind === "start") return this.#latestLifecycle.lease;

        let resolveStart!: () => void;
        let rejectStart!: (reason: unknown) => void;
        const physicalSettlement = new Promise<void>((resolve, reject) => {
            resolveStart = resolve;
            rejectStart = reject;
        });
        const control: LifecycleCommandControl = {
            callerDeadlineExpired: false,
            cancelled: false
        };
        const lease = this.#createLifecycleLease("start", physicalSettlement, control);
        const command: StartLifecycleCommand = {
            kind: "start",
            lease,
            physicalSettlement,
            resolve: resolveStart,
            reject: rejectStart,
            control
        };
        this.#latestLifecycle = command;
        this.#enqueueLifecycle(command, () => this.#startPhysical(command));
        return lease;
    }

    #createLifecycleLease(
        kind: LifecycleCommand["kind"],
        physicalSettlement: Promise<void>,
        control: LifecycleCommandControl
    ): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let callerSettled = false;
            const timer = setTimeout(() => {
                if (callerSettled) return;
                callerSettled = true;
                control.callerDeadlineExpired = true;
                if (kind === "start") {
                    // The unresolved physical operation remains the FIFO owner, but a caller that
                    // received a startup failure must not later acquire live transport authority.
                    control.cancelled = true;
                    this.#revokeTransportAuthority("transport startup deadline expired");
                }
                this.#logSafely("warn", `private-api transport ${kind} deadline expired`);
                reject(
                    new Error(`private-api transport ${kind} deadline expired; physical lifecycle work remains fenced`)
                );
            }, this.#lifecycleDeadlineMs);

            void physicalSettlement.then(
                () => {
                    if (callerSettled) return;
                    callerSettled = true;
                    clearTimeout(timer);
                    resolve();
                },
                error => {
                    if (callerSettled) return;
                    callerSettled = true;
                    clearTimeout(timer);
                    reject(error);
                }
            );
        });
    }

    #enqueueLifecycle(command: LifecycleCommand, action: () => Promise<void>): void {
        const previous = this.#lifecycleTail;
        this.#lifecycleTail = command.physicalSettlement.then(
            () => undefined,
            () => undefined
        );
        void previous.then(action).then(
            () => {
                if (command.control.callerDeadlineExpired) {
                    this.#logSafely(
                        "warn",
                        `private-api transport ${command.kind} settled after caller deadline; outcome=succeeded`
                    );
                    if (this.#latestLifecycle === command) this.#latestLifecycle = null;
                }
                command.resolve();
            },
            error => {
                if (this.#latestLifecycle === command) this.#latestLifecycle = null;
                if (command.control.callerDeadlineExpired) {
                    this.#logSafely(
                        "warn",
                        `private-api transport ${command.kind} settled after caller deadline; ` +
                            `outcome=failed; ${formatSafeErrorMetadata(error)}`
                    );
                }
                command.reject(error);
            }
        );
        void command.physicalSettlement.catch(() => undefined);
        void command.lease.catch(() => undefined);
    }

    #assertStartActive(command: StartLifecycleCommand): void {
        if (command.control.cancelled) throw new Error(PRIVATE_API_START_CANCELLED_MESSAGE);
    }

    async #startPhysical(command: StartLifecycleCommand): Promise<void> {
        let server: net.Server | null = null;
        let eventGeneration: EventLifecycleGeneration | null = null;
        let ownershipPublishAttempted = false;
        try {
            this.#assertStartActive(command);
            await this.#artifactOwnership.prepareForStart();
            this.#assertStartActive(command);
            server = net.createServer(sock => this.#onConnection(sock));
            this.#server = server;
            eventGeneration = this.#openEventGeneration();
            this.#assertStartActive(command);
            await new Promise<void>((resolve, reject) => {
                server!.once("error", reject);
                server!.listen(this.#socketPath, () => resolve());
            });
            this.#assertStartActive(command);
            await fs.chmod(this.#socketPath, 0o600);
            // Mark the listener published even if cancellation arrived during that syscall, so the
            // unwind path clears it again.
            ownershipPublishAttempted = true;
            this.#artifactOwnership.publishSocketOwnership();
            this.#assertStartActive(command);
            this.#acceptingConnections = true;
            this.#logSafely("info", "private-api transport listening");
        } catch (error) {
            if (server && this.#server === server) this.#server = null;
            this.#revokeTransportAuthority("transport startup failed", eventGeneration);
            if (server) {
                await this.#closeServerSafely(server);
            }
            if (ownershipPublishAttempted) {
                try {
                    this.#artifactOwnership.removeOwnedArtifacts();
                } catch (cleanupError) {
                    this.#logSafely(
                        "warn",
                        `private-api ownership cleanup failed; ${formatSafeErrorMetadata(cleanupError)}`
                    );
                }
            }
            if (eventGeneration) await this.#drainEventGeneration(eventGeneration);
            throw error;
        }
    }

    #openEventGeneration(): EventLifecycleGeneration {
        if (this.#eventGeneration) throw new Error("private API event generation was not drained");
        const generation: EventLifecycleGeneration = {
            controller: new AbortController(),
            tasks: new Set(),
            accepting: true
        };
        this.#eventGeneration = generation;
        return generation;
    }

    #closeEventAdmission(generation: EventLifecycleGeneration | null = this.#eventGeneration): void {
        if (!generation || !generation.accepting) return;
        generation.accepting = false;
        generation.controller.abort();
    }

    async #drainEventGeneration(generation: EventLifecycleGeneration): Promise<boolean> {
        this.#closeEventAdmission(generation);
        const settled = await settlesWithin([...generation.tasks], this.#eventDrainTimeoutMs);
        if (!settled) {
            // Keep the generation and its unsettled tasks as the physical owner. A later stop may
            // retry the drain, while a later start is fenced by #openEventGeneration until the
            // original work has actually settled.
            this.#logSafely("warn", "private-api event handler drain timed out");
            return false;
        }
        generation.tasks.clear();
        if (this.#eventGeneration === generation) this.#eventGeneration = null;
        return true;
    }

    #revokeClients(reason: string): void {
        const active = this.#activeClient;
        const candidate = this.#candidateClient;
        this.#activeClient = null;
        this.#candidateClient = null;
        if (candidate) this.#clearHandshakeDeadline(candidate);
        this.#txn.rejectAll(new Error(reason));
        active?.socket.destroy();
        candidate?.socket.destroy();
    }

    #revokeTransportAuthority(
        reason: string,
        generation: EventLifecycleGeneration | null = this.#eventGeneration
    ): void {
        this.#acceptingConnections = false;
        try {
            // Client ownership must disappear before abort listeners can synchronously re-enter
            // send(); such re-entry then fails as not dispatched.
            this.#revokeClients(reason);
        } catch (error) {
            this.#logSafely("warn", `private-api client revocation failed; ${formatSafeErrorMetadata(error)}`);
        }
        try {
            this.#closeEventAdmission(generation);
        } catch (error) {
            this.#logSafely("warn", `private-api event revocation failed; ${formatSafeErrorMetadata(error)}`);
        }
    }

    async #closeServerSafely(server: net.Server): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            try {
                server.close(error => {
                    if (error && server.listening) reject(error);
                    else resolve();
                });
            } catch (error) {
                if (server.listening) reject(error);
                else resolve();
            }
        });
        if (server.listening) throw new Error("private-api listener shutdown did not complete");
    }

    #onConnection(socket: net.Socket): void {
        if (!this.#acceptingConnections) {
            socket.destroy();
            return;
        }
        // A connection is only a candidate until it proves the handshake. Keep the authenticated
        // client serving requests while one candidate is idle or invalid; a newer candidate may
        // replace only the older unauthenticated candidate.
        const connection: ClientConnection = {
            socket,
            decoder: new FrameDecoder(),
            authenticated: false,
            handshakeTimer: null
        };
        const previousCandidate = this.#candidateClient;
        this.#candidateClient = connection;
        if (previousCandidate) this.#discardCandidate(previousCandidate);
        this.#armHandshakeDeadline(connection);

        socket.on("data", chunk => {
            if (!this.#ownsConnection(connection)) return;
            try {
                for (const message of connection.decoder.push(chunk)) {
                    if (!this.#ownsConnection(connection)) return;
                    this.#handle(connection, message);
                }
            } catch (error) {
                if (!this.#ownsConnection(connection)) return;
                // A framing/protocol violation (e.g. oversized frame) — drop the client.
                this.#discardCandidate(connection);
                this.#logSafely("warn", `private-api client framing rejected; ${formatSafeErrorMetadata(error)}`);
            }
        });
        socket.on("close", () => {
            this.#clearHandshakeDeadline(connection);
            if (this.#candidateClient === connection) {
                this.#candidateClient = null;
                return;
            }
            // Ignore close from a candidate or active client that exact ownership already replaced.
            if (this.#activeClient !== connection) return;
            this.#activeClient = null;
            this.#txn.rejectAll(new Error("helper disconnected"));
        });
        socket.on("error", error => {
            if (!this.#ownsConnection(connection)) return;
            this.#logSafely("debug", `private-api client socket error; ${formatSafeErrorMetadata(error)}`);
        });
    }

    #armHandshakeDeadline(connection: ClientConnection): void {
        const timer = setTimeout(() => {
            connection.handshakeTimer = null;
            if (this.#candidateClient !== connection || connection.authenticated) return;
            this.#discardCandidate(connection);
            this.#logSafely("warn", "private-api helper handshake timed out");
        }, PRIVATE_API_HANDSHAKE_TIMEOUT_MS);
        timer.unref();
        connection.handshakeTimer = timer;
    }

    #clearHandshakeDeadline(connection: ClientConnection): void {
        const timer = connection.handshakeTimer;
        connection.handshakeTimer = null;
        if (timer) clearTimeout(timer);
    }

    #discardCandidate(connection: ClientConnection): void {
        this.#clearHandshakeDeadline(connection);
        if (this.#candidateClient === connection) this.#candidateClient = null;
        connection.socket.destroy();
    }

    #logSafely(level: "debug" | "info" | "warn", message: string): void {
        try {
            if (level === "debug") this.#logger.debug(message);
            else if (level === "info") this.#logger.info(message);
            else this.#logger.warn(message);
        } catch {
            // Transport ownership and physical socket cleanup must not depend on diagnostics.
        }
    }

    #ownsConnection(connection: ClientConnection): boolean {
        return this.#activeClient === connection || this.#candidateClient === connection;
    }

    #handle(connection: ClientConnection, value: unknown): void {
        if (!isRecord(value)) {
            if (!connection.authenticated) {
                this.#discardCandidate(connection);
                this.#logSafely("warn", "private-api helper handshake rejected");
            }
            return;
        }
        const message = value;
        if (!connection.authenticated) {
            if (this.#candidateClient !== connection) {
                connection.socket.destroy();
                return;
            }
            const provided = message["secret"];
            const ok =
                typeof provided === "string" &&
                this.#secret.length > 0 &&
                safeEqual(provided, this.#secret) &&
                message["protocolVersion"] === HELPER_PROTOCOL_VERSION &&
                message["process"] === this.#expectedProcess;
            if (!ok) {
                this.#discardCandidate(connection);
                this.#logSafely("warn", "private-api helper handshake rejected");
                return;
            }
            this.#promote(connection);
            return;
        }

        // A replaced authenticated socket can still have manually queued EventEmitter callbacks.
        // Only the exact current client may resolve transactions or publish application events.
        if (this.#activeClient !== connection) {
            connection.socket.destroy();
            return;
        }

        const transactionId = message["transactionId"];
        if (typeof transactionId === "string") {
            const response = classifyTransportResponse(message);
            if (!response) {
                this.#txn.reject(
                    transactionId,
                    new PrivateApiTransportError("outcome_unknown", PRIVATE_API_INVALID_REPLY_MESSAGE)
                );
                return;
            }
            this.#txn.resolve(transactionId, response);
            return;
        }

        const event = message["event"];
        if (typeof event === "string") {
            const data = parseHelperEvent(event, hasOwn(message, "data") ? message["data"] : {});
            if (!data) {
                this.#logSafely("warn", "private-api event envelope rejected");
                return;
            }
            const generation = this.#eventGeneration;
            if (!generation?.accepting) return;
            for (const handler of this.#eventHandlers) {
                if (this.#eventGeneration !== generation || !generation.accepting) return;
                try {
                    const completion = handler(event, data, generation.controller.signal);
                    if (completion) this.#trackEventCompletion(generation, completion);
                } catch {
                    this.#logEventHandlerFailure(generation);
                }
            }
        }
    }

    #trackEventCompletion(generation: EventLifecycleGeneration, completion: unknown): void {
        const task = Promise.resolve(completion).then(
            () => undefined,
            () => this.#logEventHandlerFailure(generation)
        );
        generation.tasks.add(task);
        void task.then(() => generation.tasks.delete(task));
    }

    #logEventHandlerFailure(generation: EventLifecycleGeneration): void {
        if (this.#eventGeneration === generation && generation.accepting) {
            this.#logSafely("warn", "private-api event handler failed");
        }
    }

    #promote(connection: ClientConnection): void {
        if (this.#candidateClient !== connection) {
            this.#discardCandidate(connection);
            return;
        }

        try {
            // Deliver acceptance to the exact candidate before it can displace a healthy active
            // connection. A synchronous encode/write failure means B never completed the
            // handshake, so only B is discarded and A retains its transactions.
            connection.socket.write(encodeFrame({ event: "handshake-ok" }));
        } catch {
            this.#discardCandidate(connection);
            return;
        }
        if (this.#candidateClient !== connection) {
            this.#discardCandidate(connection);
            return;
        }

        const previous = this.#activeClient;
        this.#clearHandshakeDeadline(connection);
        this.#candidateClient = null;
        connection.authenticated = true;
        this.#activeClient = connection;

        if (previous) {
            // Every pending transaction was dispatched through the previous authenticated socket.
            // Promotion makes each outcome unknowable; reject once before destroying A so its later
            // close or manually queued frames cannot affect B's newly available capacity.
            this.#txn.rejectAll(new Error("helper connection replaced"));
            previous.socket.destroy();
        }

        this.#logSafely("info", "private-api helper authenticated");
    }

    send(request: TransportRequest, timeoutMs?: number): Promise<TransportResponse> {
        if (!isValidTransportRequest(request)) {
            return Promise.reject(new PrivateApiTransportError("not_dispatched", PRIVATE_API_INVALID_REQUEST_MESSAGE));
        }
        // Refused before anything is written, whoever holds this transport (see HELPER_ACTIONS_BY_ROLE).
        if (!this.#isActionAllowed(request.action)) {
            return Promise.reject(
                new PrivateApiTransportError("not_dispatched", PRIVATE_API_ACTION_NOT_ALLOWED_MESSAGE)
            );
        }
        // M1: a group command goes out only for a chat.db-proved iMessage group, whoever sends it.
        const groupTarget = checkHelperRequestGroupTarget(this.#groupTargetReader, request);
        if (groupTarget === "refused") return Promise.reject(new PrivateApiGroupTargetRefusedError());
        if (groupTarget === "unavailable") {
            return Promise.reject(
                new PrivateApiTransportError("not_dispatched", PRIVATE_API_GROUP_TARGET_UNAVAILABLE_MESSAGE)
            );
        }
        const connection = this.#activeClient;
        if (!connection?.authenticated) {
            return Promise.reject(new PrivateApiTransportError("not_dispatched", "helper not connected"));
        }
        const transactionId = randomUUID();
        let pending: Promise<TransportResponse>;
        try {
            // Reserve capacity before encoding or writing. A rejected request therefore cannot
            // consume a timer/Map slot or reach the helper as an untracked side effect.
            pending = this.#txn.create(transactionId, timeoutMs);
        } catch (error) {
            if (error instanceof TransactionCapacityError) {
                return Promise.reject(new PrivateApiTransportError("not_dispatched", PRIVATE_API_CAPACITY_MESSAGE));
            }
            return Promise.reject(
                new PrivateApiTransportError("not_dispatched", "helper request could not be admitted", error)
            );
        }
        const promise = pending.catch(error => {
            if (error instanceof PrivateApiTransportError) throw error;
            throw new PrivateApiTransportError(
                "outcome_unknown",
                error instanceof Error ? error.message : String(error),
                error
            );
        });
        let frame: Buffer;
        try {
            frame = encodeFrame({ transactionId, action: request.action, data: request.data ?? {} });
        } catch (error) {
            this.#txn.reject(
                transactionId,
                new PrivateApiTransportError("not_dispatched", "helper request could not be encoded", error)
            );
            return promise;
        }
        if (this.#activeClient !== connection || !connection.authenticated) {
            this.#txn.reject(
                transactionId,
                new PrivateApiTransportError("not_dispatched", "helper disconnected before request dispatch")
            );
            return promise;
        }
        try {
            // Once write() accepts this frame, a later timeout/close cannot tell us whether the
            // helper performed the action before its acknowledgement was lost.
            connection.socket.write(frame);
        } catch (error) {
            this.#txn.reject(
                transactionId,
                new PrivateApiTransportError("outcome_unknown", "helper request outcome is unknown", error)
            );
        }
        return promise;
    }

    isConnected(): boolean {
        return this.#activeClient?.authenticated === true;
    }

    /** Non-secret retained state for the owning lifecycle service's health reporter. */
    status(): PrivateApiTransportStatus {
        return {
            listening:
                this.#acceptingConnections &&
                this.#server?.listening === true &&
                this.#artifactOwnership.ownsListeningSocket(),
            connected: this.#activeClient?.authenticated === true
        };
    }

    onEvent(handler: EventHandler): void {
        this.#eventHandlers.push(handler);
    }

    stop(): Promise<void> {
        if (this.#latestLifecycle?.kind === "stop") return this.#latestLifecycle.lease;
        if (this.#latestLifecycle?.kind === "start") this.#latestLifecycle.control.cancelled = true;

        let resolveStop!: () => void;
        let rejectStop!: (reason: unknown) => void;
        const physicalSettlement = new Promise<void>((resolve, reject) => {
            resolveStop = resolve;
            rejectStop = reject;
        });
        const control: LifecycleCommandControl = {
            callerDeadlineExpired: false,
            cancelled: false
        };
        const lease = this.#createLifecycleLease("stop", physicalSettlement, control);
        const command: StopLifecycleCommand = {
            kind: "stop",
            lease,
            physicalSettlement,
            resolve: resolveStop,
            reject: rejectStop,
            control
        };
        this.#latestLifecycle = command;
        this.#enqueueLifecycle(command, () => this.#stopPhysical());
        this.#revokeTransportAuthority("transport stopping");
        return lease;
    }

    async #stopPhysical(): Promise<void> {
        const eventGeneration = this.#eventGeneration;
        const server = this.#server;
        this.#server = null;
        this.#revokeTransportAuthority("transport stopping", eventGeneration);
        let cleanupError: unknown;
        let drained = true;
        try {
            if (server) await this.#closeServerSafely(server);
            this.#artifactOwnership.removeOwnedArtifacts();
        } catch (error) {
            cleanupError = error;
        } finally {
            if (eventGeneration) drained = await this.#drainEventGeneration(eventGeneration);
        }
        if (cleanupError !== undefined) throw cleanupError;
        if (!drained) throw new Error(PRIVATE_API_EVENT_DRAIN_INCOMPLETE_MESSAGE);
    }
}

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    isRcsRefreshOutcome,
    RCS_REFRESH_TRIGGER_REQUEST,
    type RcsRefreshOutcome,
    type RcsRefreshResult,
    type RcsRefreshWireResponse
} from "./rcsRefreshProtocol";

const SOCKET_MODE = 0o600;
const MAX_SOCKET_PATH_BYTES = 100;
const MAX_REQUEST_BYTES = 64;
const MAX_CONNECTIONS = 8;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const STALE_SOCKET_PROBE_TIMEOUT_MS = 500;
// The sidecar control request is independently capped at 60 seconds. Give it a small shutdown
// margin so accepted work normally settles before this optional local transport is torn down.
const DEFAULT_DRAIN_TIMEOUT_MS = 65_000;

interface SocketIdentity {
    dev: bigint;
    ino: bigint;
}

interface ListenerOwner {
    readonly generation: number;
    readonly server: net.Server;
    readonly directory: OwnerOnlyDirectory;
    readonly socketPath: string;
    readonly socketIdentity: SocketIdentity;
    accepting: boolean;
    failed: boolean;
}

export interface RcsRefreshIpcServiceDeps {
    /** Fixed owner-controlled Unix socket path, normally inside bbd's user-data directory. */
    socketPath: string;
    /** The one capability this transport exposes. It receives no caller-controlled data. */
    refresh(): Promise<RcsRefreshOutcome>;
    /** Live RCS intent used only to classify whether this always-started local IPC is required. */
    enabled?: () => boolean;
    logger: Logger;
    requestTimeoutMs?: number;
    drainTimeoutMs?: number;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function identityOf(stats: fs.BigIntStats): SocketIdentity {
    return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: SocketIdentity, right: SocketIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function currentUid(): bigint {
    const uid = process.geteuid?.();
    if (uid === undefined || !Number.isInteger(uid) || uid < 0) {
        throw new Error("current-user ownership checks are unavailable");
    }
    return BigInt(uid);
}

function assertOwnedSocket(stats: fs.BigIntStats): void {
    if (!stats.isSocket() || stats.isSymbolicLink() || stats.uid !== currentUid()) {
        throw new Error("RCS refresh IPC path is not an owner-controlled socket");
    }
}

function wireResponse(result: RcsRefreshResult, stale = false): string {
    const response: RcsRefreshWireResponse = { version: 1, result, stale };
    return `${JSON.stringify(response)}\n`;
}

/**
 * Owner-only, single-capability IPC for the scheduled RCS refresh helper.
 *
 * The legacy helper scraped a generic administrator bearer from `ps`, read Google cookie values,
 * and sent both over HTTP. This service instead exposes one fixed request on a socket inside a
 * `0700` directory. The socket is `0600`, accepts no arguments, returns a closed result vocabulary,
 * and delegates the sensitive Firefox read to bbd. Possession cannot authorize any other API.
 */
export class RcsRefreshIpcService implements Service {
    readonly name = "rcs-refresh-ipc";

    readonly #deps: RcsRefreshIpcServiceDeps;
    readonly #configuredPath: string;
    readonly #enabled: () => boolean;
    readonly #requestTimeoutMs: number;
    readonly #drainTimeoutMs: number;
    readonly #connections = new Set<net.Socket>();
    readonly #tasks = new Set<Promise<void>>();
    readonly #serverCloses = new WeakMap<net.Server, Promise<void>>();
    readonly #retirements = new WeakMap<ListenerOwner, Promise<void>>();
    #lifecycleTail: Promise<void> | null = null;
    #listenerOwner: ListenerOwner | null = null;
    #nextGeneration = 0;
    #refreshInFlight: Promise<RcsRefreshOutcome> | null = null;
    #starting = false;
    #lastStartFailed = false;

    constructor(deps: RcsRefreshIpcServiceDeps) {
        this.#deps = deps;
        this.#configuredPath = path.resolve(deps.socketPath);
        this.#enabled = deps.enabled ?? (() => true);
        this.#requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    }

    /** The normalized live socket path, available after a successful start. */
    get socketPath(): string | null {
        const owner = this.#listenerOwner;
        return owner && this.#hasLiveSocketAuthority(owner) ? owner.socketPath : null;
    }

    start(): Promise<void> {
        return this.#enqueueLifecycle(() => this.#startGeneration());
    }

    stop(): Promise<void> {
        return this.#enqueueLifecycle(() => this.#stopGeneration());
    }

    async #startGeneration(): Promise<void> {
        const current = this.#listenerOwner;
        if (current && this.#hasLiveSocketAuthority(current)) return;

        this.#starting = true;
        this.#lastStartFailed = false;
        if (current) {
            await this.#retireOwner(current);
        }

        const generation = ++this.#nextGeneration;
        let server: net.Server | null = null;
        let candidate: ListenerOwner | null = null;
        try {
            const directory = ensureOwnerOnlyDirectory(path.dirname(this.#configuredPath));
            const socketPath = path.join(directory.path, path.basename(this.#configuredPath));
            if (Buffer.byteLength(socketPath, "utf8") > MAX_SOCKET_PATH_BYTES) {
                throw new Error("RCS refresh IPC socket path is too long");
            }
            await this.#removeStaleSocket(directory, socketPath);
            assertOwnerOnlyDirectory(directory);

            server = net.createServer({ allowHalfOpen: true });
            server.on("connection", socket => this.#accept(server!, generation, socket));
            let listening = false;
            let listenerFailed = false;
            let rejectListen: ((reason?: unknown) => void) | null = null;
            server.on("error", error => {
                if (!listening) {
                    rejectListen?.(error);
                    return;
                }
                listenerFailed = true;
                if (!this.#handleRuntimeServerError(server!, generation, error)) {
                    void this.#closeServer(server!);
                }
            });
            await new Promise<void>((resolve, reject) => {
                rejectListen = reject;
                server!.listen(socketPath, () => {
                    listening = true;
                    resolve();
                });
            });
            rejectListen = null;

            assertOwnerOnlyDirectory(directory);
            const before = fs.lstatSync(socketPath, { bigint: true });
            assertOwnedSocket(before);
            candidate = {
                generation,
                server,
                directory,
                socketPath,
                socketIdentity: identityOf(before),
                accepting: false,
                failed: false
            };
            fs.chmodSync(socketPath, SOCKET_MODE);
            const after = fs.lstatSync(socketPath, { bigint: true });
            assertOwnedSocket(after);
            if (
                !sameIdentity(identityOf(before), identityOf(after)) ||
                Number(after.mode & 0o777n) !== SOCKET_MODE
            ) {
                throw new Error("RCS refresh IPC socket changed identity or mode during setup");
            }
            assertOwnerOnlyDirectory(directory);
            if (listenerFailed || !server.listening) {
                throw new Error("RCS refresh IPC listener lost authority during setup");
            }
            candidate.accepting = true;
            this.#listenerOwner = candidate;
            this.#starting = false;
            this.#deps.logger.info("rcs refresh IPC listening");
        } catch (error) {
            this.#lastStartFailed = true;
            this.#starting = false;
            if (candidate) candidate.accepting = false;
            if (this.#listenerOwner === candidate) this.#listenerOwner = null;
            this.#deps.logger.warn(`rcs refresh IPC unavailable; ${formatSafeErrorMetadata(error)}`);
            if (server) await this.#closeServer(server);
            if (candidate) this.#removeLiveSocket(candidate);
        }
    }

    async #stopGeneration(): Promise<void> {
        const owner = this.#listenerOwner;
        if (owner) await this.#retireOwner(owner);
        else await this.#drainOrDestroyAcceptedWork();
    }

    health(): HealthStatus {
        const enabled = this.#enabled();
        const requirement = enabled ? "required" : "optional";
        const owner = this.#listenerOwner;
        const lastStartFailed = this.#lastStartFailed;

        if (owner && this.#hasLiveSocketAuthority(owner)) {
            return {
                ok: true,
                detail: "RCS refresh IPC available",
                classification: { state: "healthy", requirement }
            };
        }
        if (this.#starting || (owner && !owner.failed && !owner.accepting)) {
            return {
                ok: false,
                detail: "RCS refresh IPC starting",
                classification: { state: "degraded", requirement }
            };
        }
        if (owner) {
            return {
                ok: false,
                detail: "RCS refresh IPC unavailable",
                classification: { state: enabled ? "unhealthy" : "degraded", requirement }
            };
        }
        return {
            ok: false,
            detail: lastStartFailed ? "RCS refresh IPC unavailable" : "RCS refresh IPC stopped",
            classification: { state: enabled ? "unhealthy" : "degraded", requirement }
        };
    }

    #enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
        const previous = this.#lifecycleTail;
        const result = previous ? previous.then(operation) : operation();
        const tail = result.catch(() => undefined);
        this.#lifecycleTail = tail;
        void tail.then(() => {
            if (this.#lifecycleTail === tail) this.#lifecycleTail = null;
        });
        return result;
    }

    #handleRuntimeServerError(server: net.Server, generation: number, error: Error): boolean {
        const owner = this.#listenerOwner;
        if (!owner || owner.server !== server || owner.generation !== generation) return false;
        owner.accepting = false;
        owner.failed = true;
        this.#lastStartFailed = true;
        void this.#enqueueLifecycle(() => this.#retireOwner(owner)).catch(() => undefined);
        this.#deps.logger.warn(`rcs refresh IPC listener failed; ${formatSafeErrorMetadata(error)}`);
        return true;
    }

    #hasLiveSocketAuthority(owner: ListenerOwner): boolean {
        if (
            this.#listenerOwner !== owner ||
            owner.failed ||
            !owner.accepting ||
            !owner.server.listening
        ) {
            return false;
        }
        try {
            assertOwnerOnlyDirectory(owner.directory);
            const stats = fs.lstatSync(owner.socketPath, { bigint: true });
            assertOwnedSocket(stats);
            return (
                sameIdentity(owner.socketIdentity, identityOf(stats)) &&
                Number(stats.mode & 0o777n) === SOCKET_MODE
            );
        } catch {
            return false;
        }
    }

    async #removeStaleSocket(directory: OwnerOnlyDirectory, socketPath: string): Promise<void> {
        assertOwnerOnlyDirectory(directory);
        let stats: fs.BigIntStats;
        try {
            stats = fs.lstatSync(socketPath, { bigint: true });
        } catch (error) {
            if (isErrno(error, "ENOENT")) return;
            throw error;
        }
        assertOwnedSocket(stats);
        if (await this.#socketAcceptsConnections(socketPath)) {
            throw new Error("RCS refresh IPC socket is already active");
        }
        assertOwnerOnlyDirectory(directory);
        const afterProbe = fs.lstatSync(socketPath, { bigint: true });
        assertOwnedSocket(afterProbe);
        if (!sameIdentity(identityOf(stats), identityOf(afterProbe))) {
            throw new Error("RCS refresh IPC socket changed identity before stale cleanup");
        }
        assertOwnerOnlyDirectory(directory);
        fs.unlinkSync(socketPath);
        assertOwnerOnlyDirectory(directory);
    }

    #socketAcceptsConnections(socketPath: string): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection(socketPath);
            let settled = false;
            const finish = (result: boolean, error?: unknown): void => {
                if (settled) return;
                settled = true;
                socket.setTimeout(0);
                socket.removeAllListeners();
                socket.destroy();
                if (error) reject(error);
                else resolve(result);
            };
            socket.once("connect", () => finish(true));
            socket.once("error", error => {
                if (isErrno(error, "ECONNREFUSED") || isErrno(error, "ENOENT")) finish(false);
                else finish(false, error);
            });
            socket.setTimeout(STALE_SOCKET_PROBE_TIMEOUT_MS, () => {
                finish(false, new Error("RCS refresh IPC stale-socket probe timed out"));
            });
        });
    }

    #removeLiveSocket(owner: ListenerOwner): void {
        try {
            assertOwnerOnlyDirectory(owner.directory);
            const before = fs.lstatSync(owner.socketPath, { bigint: true });
            assertOwnedSocket(before);
            if (!sameIdentity(owner.socketIdentity, identityOf(before))) {
                throw new Error("RCS refresh IPC socket changed identity before cleanup");
            }
            assertOwnerOnlyDirectory(owner.directory);
            const final = fs.lstatSync(owner.socketPath, { bigint: true });
            assertOwnedSocket(final);
            if (!sameIdentity(owner.socketIdentity, identityOf(final))) {
                throw new Error("RCS refresh IPC socket changed identity during cleanup");
            }
            fs.unlinkSync(owner.socketPath);
            assertOwnerOnlyDirectory(owner.directory);
        } catch (error) {
            if (!isErrno(error, "ENOENT")) {
                this.#deps.logger.warn(`rcs refresh IPC cleanup failed; ${formatSafeErrorMetadata(error)}`);
            }
        }
    }

    #accept(server: net.Server, generation: number, socket: net.Socket): void {
        // A peer can reset after its request has been read. Keep that ordinary transport event
        // from becoming an unhandled EventEmitter error after the temporary read listener leaves.
        socket.on("error", () => {});
        this.#connections.add(socket);
        socket.once("close", () => this.#connections.delete(socket));
        const owner = this.#listenerOwner;
        if (
            !owner ||
            owner.server !== server ||
            owner.generation !== generation ||
            !this.#hasLiveSocketAuthority(owner)
        ) {
            this.#respond(socket, "shutting-down");
            return;
        }
        if (this.#connections.size > MAX_CONNECTIONS) {
            this.#respond(socket, "busy");
            return;
        }

        const task = this.#serve(owner, socket)
            .catch(error => {
                this.#deps.logger.warn(`rcs refresh IPC request failed; ${formatSafeErrorMetadata(error)}`);
                this.#respond(socket, "unavailable");
            })
            .finally(() => {
                this.#tasks.delete(task);
            });
        this.#tasks.add(task);
    }

    async #serve(owner: ListenerOwner, socket: net.Socket): Promise<void> {
        const request = await this.#readRequest(socket);
        if (request !== RCS_REFRESH_TRIGGER_REQUEST) {
            this.#respond(socket, "invalid-request");
            return;
        }
        if (!this.#hasLiveSocketAuthority(owner)) {
            this.#respond(socket, "shutting-down");
            return;
        }
        if (this.#refreshInFlight) {
            this.#respond(socket, "busy");
            return;
        }

        const refresh = Promise.resolve().then(() => this.#deps.refresh());
        this.#refreshInFlight = refresh;
        let outcome: RcsRefreshOutcome;
        try {
            const candidate = await refresh;
            outcome = isRcsRefreshOutcome(candidate) ? candidate : { result: "unavailable", stale: false };
        } catch (error) {
            this.#deps.logger.warn(`rcs refresh IPC action failed; ${formatSafeErrorMetadata(error)}`);
            outcome = { result: "unavailable", stale: false };
        } finally {
            if (this.#refreshInFlight === refresh) this.#refreshInFlight = null;
        }
        this.#deps.logger.info(`rcs refresh IPC completed; result=${outcome.result} stale=${outcome.stale}`);
        this.#respond(socket, outcome.result, outcome.stale);
    }

    #readRequest(socket: net.Socket): Promise<string | null> {
        return new Promise(resolve => {
            let settled = false;
            let bytes = 0;
            let value = "";
            const finish = (result: string | null): void => {
                if (settled) return;
                settled = true;
                socket.setTimeout(0);
                socket.off("data", onData);
                socket.off("end", onEnd);
                socket.off("error", onFailure);
                socket.off("close", onFailure);
                resolve(result);
            };
            const onData = (chunk: Buffer): void => {
                bytes += chunk.byteLength;
                if (bytes > MAX_REQUEST_BYTES) {
                    finish(null);
                    return;
                }
                value += chunk.toString("utf8");
            };
            const onEnd = (): void => finish(value);
            const onFailure = (): void => finish(null);
            socket.setTimeout(this.#requestTimeoutMs, onFailure);
            socket.on("data", onData);
            socket.once("end", onEnd);
            socket.once("error", onFailure);
            socket.once("close", onFailure);
        });
    }

    #respond(socket: net.Socket, result: RcsRefreshResult, stale = false): void {
        if (socket.destroyed || !socket.writable) {
            socket.destroy();
            return;
        }
        // `allowHalfOpen` is required so the client can half-close its fixed request before the
        // response. Explicitly destroy after the tiny response flushes so a peer that never closes
        // its readable half cannot keep server shutdown open indefinitely.
        socket.end(wireResponse(result, stale), () => socket.destroy());
    }

    #retireOwner(owner: ListenerOwner): Promise<void> {
        const existing = this.#retirements.get(owner);
        if (existing) return existing;
        const retirement = this.#retireOwnerOnce(owner);
        this.#retirements.set(owner, retirement);
        return retirement;
    }

    async #retireOwnerOnce(owner: ListenerOwner): Promise<void> {
        const wasCurrent = this.#listenerOwner === owner;
        owner.accepting = false;
        if (wasCurrent) this.#listenerOwner = null;
        const close = this.#closeServer(owner.server);
        let incomplete: unknown;
        try {
            if (wasCurrent) await this.#drainOrDestroyAcceptedWork(close);
        } catch (error) {
            incomplete = error;
        }
        try {
            await close;
        } catch (error) {
            incomplete ??= error;
        }
        try {
            this.#removeLiveSocket(owner);
        } catch (error) {
            incomplete ??= error;
        }
        if (incomplete !== undefined) throw incomplete;
    }

    async #drainOrDestroyAcceptedWork(close?: Promise<void>): Promise<void> {
        if (await this.#drainAcceptedWork(close)) return;
        for (const socket of this.#connections) socket.destroy();
        try {
            this.#deps.logger.warn("rcs refresh IPC drain timed out; accepted work may be incomplete");
        } catch {
            // Best-effort diagnostics must not interrupt physical listener retirement.
        }
        if (!(await this.#drainAcceptedWork(close))) {
            throw new Error("RCS refresh IPC shutdown did not complete");
        }
    }

    #closeServer(server: net.Server): Promise<void> {
        const existing = this.#serverCloses.get(server);
        if (existing) return existing;
        const close = new Promise<void>((resolve, reject) => {
            try {
                server.close(() => resolve());
            } catch (error) {
                if (!server.listening) resolve();
                else reject(error);
            }
        });
        this.#serverCloses.set(server, close);
        return close;
    }

    async #drainAcceptedWork(close?: Promise<void>): Promise<boolean> {
        const pending = [...this.#tasks];
        if (close) pending.push(close);
        if (pending.length === 0) return true;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                Promise.allSettled(pending).then(() => true),
                new Promise<boolean>(resolve => {
                    timeout = setTimeout(() => resolve(false), this.#drainTimeoutMs);
                })
            ]);
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }
}

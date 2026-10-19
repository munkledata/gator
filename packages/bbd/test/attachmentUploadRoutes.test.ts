import { mock, test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
    ATTACHMENT_TEXT_MAX_UTF8_BYTES,
    mountAttachmentUploadRoute,
    SecureBufferedAttachmentStager,
    STAGING_CAPACITY_LOCK_FILE,
    STAGING_COORDINATION_DIRECTORY,
    stageUploadFile,
    sweepOldStagingDirs,
    type AttachmentUploadDeps,
    type UploadStagingReservation,
    UploadConcurrencyGate,
    UploadStagingSweeper,
    UploadStagingError
} from "../src/api/attachmentUploadRoutes";
import {
    base64EncodedByteLength,
    DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY,
    DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES,
    RCS_MEDIA_MAX_BYTES,
    RcsMediaDispatchError,
    RcsMediaDispatchGate
} from "../src/rcs/rcsMediaDispatchGate";
import { UploadFileSizeLimitError } from "../src/api/multipartUpload";
import { composeAttachmentWrites } from "../src/api/composeAttachmentWrites";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import {
    IdempotencyCache,
    IdempotencyOutcomeUnknownError,
    type IdempotencyLease,
    type IdempotencyPersistence,
    type StoredIdempotencyEntry
} from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import {
    HelperIMessageAttachmentUploader,
    IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES
} from "../src/private-api/IMessageAttachmentUploader";
import { HelperIMessageVoiceUploader } from "../src/private-api/IMessageVoiceUploader";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { RcsSender } from "../src/rcs/RcsSender";
import { rcsChatGuid } from "../src/rcs/rcsProviderIdentity";

const UPLOAD_PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const RCS_UPLOAD_CHAT_GUID = rcsChatGuid("conv-1", UPLOAD_PROVIDER_EPOCH);
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const logger = createConsoleLogger("t", { level: "fatal" });

interface CapturedLogCall {
    level: LogLevel;
    message: string;
    args: unknown[];
}

class CapturingLogger implements Logger {
    readonly calls: CapturedLogCall[] = [];
    readonly #onCall?: (call: CapturedLogCall) => void;

    constructor(onCall?: (call: CapturedLogCall) => void) {
        this.#onCall = onCall;
    }

    #write(level: LogLevel, message: string, args: unknown[]): void {
        const call = { level, message, args };
        this.calls.push(call);
        this.#onCall?.(call);
    }

    trace(message: string, ...args: unknown[]): void {
        this.#write("trace", message, args);
    }
    debug(message: string, ...args: unknown[]): void {
        this.#write("debug", message, args);
    }
    info(message: string, ...args: unknown[]): void {
        this.#write("info", message, args);
    }
    warn(message: string, ...args: unknown[]): void {
        this.#write("warn", message, args);
    }
    error(message: string, ...args: unknown[]): void {
        this.#write("error", message, args);
    }
    fatal(message: string, ...args: unknown[]): void {
        this.#write("fatal", message, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

const UPLOAD_PRIVATE_CANARIES = {
    stagingPath: "PRIVATE_UPLOAD_STAGING_PATH_violet_otter",
    filename: "PRIVATE_UPLOAD_FILENAME_password_token.bin",
    manifest: "PRIVATE_UPLOAD_MANIFEST_reservation.json",
    tempGuid: "PRIVATE_UPLOAD_TEMP_GUID",
    chatGuid: "iMessage;-;PRIVATE_UPLOAD_CHAT_GUID",
    subject: "PRIVATE_UPLOAD_SUBJECT_PROSE",
    payload: "PRIVATE_UPLOAD_PAYLOAD_scarlet_fox",
    password: "PRIVATE_UPLOAD_PASSWORD_CREDENTIAL",
    token: "PRIVATE_UPLOAD_TOKEN_CREDENTIAL",
    url: "https://private-user:private-password@upload.test/private?token=PRIVATE_UPLOAD_QUERY",
    errorMessage: "PRIVATE_UPLOAD_ERROR_PROSE_silver_badger",
    errorPath: "/Users/private/uploads/PRIVATE_UPLOAD_ERROR_PATH.json",
    sql: "SELECT private_secret FROM upload_credentials WHERE token = 'PRIVATE_UPLOAD_SQL_TOKEN'",
    responseBody: "PRIVATE_UPLOAD_RESPONSE_BODY_amber_wolf"
} as const;

function hostileUploadError(code: string, detail: string): Error {
    return Object.assign(
        new Error(
            `${UPLOAD_PRIVATE_CANARIES.errorMessage} ${detail} ${UPLOAD_PRIVATE_CANARIES.errorPath} ` +
                UPLOAD_PRIVATE_CANARIES.url
        ),
        {
            code,
            path: UPLOAD_PRIVATE_CANARIES.errorPath,
            url: UPLOAD_PRIVATE_CANARIES.url,
            body: UPLOAD_PRIVATE_CANARIES.responseBody,
            sql: UPLOAD_PRIVATE_CANARIES.sql,
            manifest: UPLOAD_PRIVATE_CANARIES.manifest
        }
    );
}

function assertUploadLogsSafe(logger: CapturingLogger, extraCanaries: readonly string[] = []): string {
    assert.ok(logger.calls.length > 0, "the fixture must exercise at least one retained upload log");
    for (const call of logger.calls) {
        assert.deepEqual(call.args, [], "every attachment upload Logger call must receive exactly one reviewed string");
    }
    const reachedLogger = JSON.stringify(logger.calls);
    for (const canary of [...Object.values(UPLOAD_PRIVATE_CANARIES), ...extraCanaries]) {
        assert.ok(!reachedLogger.includes(canary), `attachment upload log leaked private canary: ${canary}`);
    }
    return logger.calls.map(call => `${call.level}:${call.message}`).join("\n");
}

function assertGenericUploadFailure(
    body: Parameters<typeof assertGenericInternalError>[0],
    extraCanaries: readonly string[] = []
): string {
    return assertGenericInternalError(body, [...Object.values(UPLOAD_PRIVATE_CANARIES), ...extraCanaries]);
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-upload-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    sends = 0;
    response: TransportResponse = { identifier: "GUID-1" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends++;
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class BlockingTransport extends FakeTransport {
    readonly started: Promise<void>;
    #markStarted!: () => void;
    #unblock!: () => void;
    readonly #blocked: Promise<void>;

    constructor() {
        super();
        this.started = new Promise(resolve => {
            this.#markStarted = resolve;
        });
        this.#blocked = new Promise(resolve => {
            this.#unblock = resolve;
        });
    }

    release(): void {
        this.#unblock();
    }

    override async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends += 1;
        this.#markStarted();
        await this.#blocked;
        return this.response;
    }
}

class FailOnceTransport extends FakeTransport {
    override async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends += 1;
        if (this.sends === 1) {
            throw new PrivateApiTransportError("not_dispatched", "injected pre-dispatch failure");
        }
        return this.response;
    }
}

class UnknownOutcomeTransport extends FakeTransport {
    override async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends += 1;
        throw new PrivateApiTransportError("outcome_unknown", "helper acknowledgement was lost");
    }
}

class CountingRateLimiter extends RateLimiter {
    isLockedCalls = 0;
    resetCalls = 0;

    override isLocked(key: string): boolean {
        this.isLockedCalls += 1;
        return super.isLocked(key);
    }

    override reset(key: string): void {
        this.resetCalls += 1;
        super.reset(key);
    }
}

class FakeRunner implements AppleScriptRunner {
    runs = 0;

    async run(): Promise<string> {
        this.runs += 1;
        return "";
    }
}

/** A sidecar fetch stub for the RCS branch — records the request, returns a canned send outcome. */
function stubSidecarFetch(response: { ok: boolean; status?: number; body?: unknown }) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ url: String(input), body: requestBody });
        const responseBody =
            response.ok &&
            response.body !== null &&
            typeof response.body === "object" &&
            !Array.isArray(response.body) &&
            (response.body as Record<string, unknown>)["status"] === "SUCCESS" &&
            typeof requestBody["tmpID"] === "string"
                ? { ...(response.body as Record<string, unknown>), tmpID: requestBody["tmpID"] }
                : (response.body ?? {});
        return new Response(JSON.stringify(responseBody), {
            status: response.ok ? 200 : (response.status ?? 500)
        });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

/** A sidecar stub whose replies are explicitly settled by each test. */
function controlledSidecarFetch() {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const pending: Deferred<Response>[] = [];
    const impl = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        const response = deferred<Response>();
        pending.push(response);
        return response.promise;
    }) as typeof fetch;
    return { impl, calls, pending };
}

function successfulRcsResponse(tmpID: string): Response {
    return new Response(JSON.stringify({ status: "SUCCESS", tmpID, type: "RCS" }), { status: 200 });
}

function successfulRcsResponseForCall(call: { body: Record<string, unknown> } | undefined): Response {
    assert.ok(call, "the sidecar call must exist");
    assert.equal(typeof call.body.tmpID, "string", "the sidecar call must carry its wire tmpID");
    return successfulRcsResponse(call.body.tmpID as string);
}

interface UploadGateHooks {
    onReserve?: (directory: string) => Promise<void> | void;
    finishManifest?: () => Promise<void> | void;
    releaseManifest?: () => Promise<void> | void;
    deferManifest?: (stagingPath: string) => Promise<void> | void;
    releaseSlot?: () => Promise<void> | void;
    reconcile?: (directory: string) => Promise<void> | void;
}

class HookedUploadGate extends UploadConcurrencyGate {
    readonly stagingPaths: string[] = [];
    readonly #hooks: UploadGateHooks;
    readonly #reservation: UploadStagingReservation;

    constructor(hooks: UploadGateHooks = {}) {
        super({ minFreeBytes: 0 });
        this.#hooks = hooks;
        let reservedBytes = 0;
        let writtenBytes = 0;
        let deferred = false;
        this.#reservation = {
            get reservedBytes(): number {
                return reservedBytes;
            },
            get writtenBytes(): number {
                return writtenBytes;
            },
            get deferred(): boolean {
                return deferred;
            },
            prepareWrite: async byteLength => {
                reservedBytes = Math.max(reservedBytes, writtenBytes + byteLength);
            },
            noteWritten: byteLength => {
                writtenBytes += byteLength;
            },
            setStagingPath: async stagingPath => {
                this.stagingPaths.push(stagingPath);
            },
            markDeferred: async () => {
                deferred = true;
            },
            finish: async () => {
                await this.#hooks.finishManifest?.();
                reservedBytes = writtenBytes;
            },
            release: async () => {
                await this.#hooks.releaseManifest?.();
                reservedBytes = 0;
                writtenBytes = 0;
            }
        };
    }

    override async tryAcquire(_directory: string): Promise<(() => Promise<void>) | null> {
        return async () => await this.#hooks.releaseSlot?.();
    }

    override async reserveStaging(
        directory: string,
        _declaredContentLength?: number
    ): Promise<UploadStagingReservation> {
        await this.#hooks.onReserve?.(directory);
        return this.#reservation;
    }

    override async deferReservationUntilCleanup(
        stagingPath: string,
        _reservation: UploadStagingReservation
    ): Promise<void> {
        await this.#hooks.deferManifest?.(stagingPath);
    }

    override async noteStagingPathCleaned(_stagingPath: string): Promise<void> {}

    override async reconcileStaging(directory: string, _staleRecordMs?: number): Promise<void> {
        await this.#hooks.reconcile?.(directory);
    }
}

test("legacy buffered attachments use the secure deferred staging lifecycle", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 1024,
        maxStagingObjects: 8,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1024 * 1024
    });
    const stager = new SecureBufferedAttachmentStager(stagingDir, gate);

    try {
        const preserved = await stager.stage("picture.jpg", Buffer.from("helper-visible"));
        assert.equal(fs.readFileSync(preserved.filePath, "utf8"), "helper-visible");
        assert.equal(fs.statSync(preserved.filePath).mode & 0o777, 0o600);
        await preserved.prepareForHandoff();
        await preserved.preserve();
        assert.equal(gate.reservedBytes, Buffer.byteLength("helper-visible"));

        // Preserving releases the upload slot while retaining byte capacity for imagent. A second
        // proven-undispatched attachment can therefore stage and be removed immediately.
        const discarded = await stager.stage("not-sent.bin", Buffer.from("no-send"));
        const discardedDirectory = path.dirname(discarded.filePath);
        await discarded.prepareForHandoff();
        await discarded.discard();
        assert.equal(fs.existsSync(discardedDirectory), false);
        assert.equal(gate.reservedBytes, Buffer.byteLength("helper-visible"));

        const preservedDirectory = path.dirname(preserved.filePath);
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(preservedDirectory, old, old);
        const swept = await sweepOldStagingDirs(stagingDir, "gator-upload-", 1_000, removedPath =>
            gate.noteStagingPathCleaned(removedPath)
        );
        assert.deepEqual(swept, { removed: 1, failed: 0 });
        assert.equal(fs.existsSync(preservedDirectory), false);
        assert.equal(gate.reservedBytes, 0);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

interface BuildOpts {
    transport?: FakeTransport;
    runner?: AppleScriptRunner;
    stagingDir?: string;
    routeLogger?: Logger;
    password?: string;
    rcs?: { fetchImpl: typeof fetch; mediaPreparationTimeoutMs?: number };
    onRcsSendError?: AttachmentUploadDeps["onRcsSendError"];
    idempotency?: IdempotencyCache<SendResult>;
    rcsActive?: () => boolean;
    rcsReady?: () => boolean;
    rcsMediaMaxBytes?: number;
    rateLimiter?: RateLimiter;
    localToken?: string;
    /** Exercise the production composition: global pre-body auth plus this manual route. */
    composePreBodyAuth?: boolean;
    allowLocalAdmin?: boolean;
    uploadGate?: UploadConcurrencyGate;
    rcsMediaDispatchGate?: RcsMediaDispatchGate;
    uploadTimeoutMs?: number;
    stageFile?: AttachmentUploadDeps["stageFile"];
    readStagedUploadFile?: AttachmentUploadDeps["readStagedUploadFile"];
    captureRcsSender?: (sender: RcsSender) => void;
    multipartFileSize?: number;
    narrowAttachmentUploader?: HelperIMessageAttachmentUploader;
    narrowVoiceUploader?: HelperIMessageVoiceUploader;
    isExistingOneToOneIMessageChat?: AttachmentUploadDeps["isExistingOneToOneIMessageChat"];
    narrowIMessageFixture?: boolean;
    allowNarrowIMessagePdf?: AttachmentUploadDeps["allowNarrowIMessagePdf"];
    allowNarrowIMessageCaption?: AttachmentUploadDeps["allowNarrowIMessageCaption"];
}

async function buildApp(opts: BuildOpts = {}): Promise<FastifyInstance> {
    const app = Fastify();
    // Same registration shape as backend.ts (tiny fileSize so the truncation path is testable).
    app.register(fastifyMultipart, {
        throwFileSizeLimit: false,
        limits: { fileSize: opts.multipartFileSize ?? 1024, files: 1, fields: 20 }
    });
    const transport = opts.transport ?? new FakeTransport();
    // Existing route tests exercise parser/staging behavior with a fake helper. Keep that test
    // fixture admitted by default; the explicit gate-off test below proves production's default.
    const narrowIMessageFixture = opts.narrowIMessageFixture ?? opts.narrowAttachmentUploader === undefined;
    const narrowAttachmentUploader = narrowIMessageFixture
        ? new HelperIMessageAttachmentUploader(transport, opts.stagingDir ?? os.tmpdir())
        : opts.narrowAttachmentUploader;
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback(opts.runner ?? new FakeRunner(), logger),
        logger,
        undefined,
        undefined,
        narrowAttachmentUploader,
        undefined,
        opts.narrowVoiceUploader
    );
    const rcsSender = opts.rcs
        ? new RcsSender({
              source: () => ({ baseUrl: () => "http://127.0.0.1:9999", secret: "s3cr3t" }),
              logger,
              fetchImpl: opts.rcs.fetchImpl,
              mediaPreparationTimeoutMs: opts.rcs.mediaPreparationTimeoutMs
          })
        : null;
    if (rcsSender) opts.captureRcsSender?.(rcsSender);
    const auth = {
        password: opts.password ?? "pw",
        rateLimiter: opts.rateLimiter,
        localToken: opts.localToken
    };
    if (opts.composePreBodyAuth) {
        mountFastify(app, new OperationRegistry(), { logger, auth, allowLocalAdmin: opts.allowLocalAdmin });
    }
    mountAttachmentUploadRoute(app, {
        sender,
        isExistingOneToOneIMessageChat:
            opts.isExistingOneToOneIMessageChat ?? (narrowIMessageFixture ? () => true : undefined),
        allowNarrowIMessagePdf: opts.allowNarrowIMessagePdf,
        allowNarrowIMessageCaption: opts.allowNarrowIMessageCaption,
        rcsSender,
        rcsProviderEpoch: () => UPLOAD_PROVIDER_EPOCH,
        rcsActive: opts.rcsActive ?? (() => rcsSender != null),
        rcsReady: opts.rcsReady,
        rcsMediaMaxBytes: opts.rcsMediaMaxBytes,
        onRcsSendError: opts.onRcsSendError,
        idempotency: opts.idempotency ?? (narrowIMessageFixture ? new IdempotencyCache<SendResult>() : undefined),
        auth,
        logger: opts.routeLogger ?? logger,
        uploadGate: opts.uploadGate,
        rcsMediaDispatchGate: opts.rcsMediaDispatchGate,
        uploadTimeoutMs: opts.uploadTimeoutMs,
        stageFile: opts.stageFile,
        readStagedUploadFile: opts.readStagedUploadFile,
        imessageStagingDir: opts.stagingDir
    });
    await app.ready();
    return app;
}

const BOUNDARY = "----bbd-test-boundary";

/** Hand-rolled multipart body: text fields first, then the file — the order the real client uses. */
function multipartBody(fields: Record<string, string>, file?: { name: string; mime: string; data: string }): Buffer {
    let body = "";
    for (const [k, v] of Object.entries(fields)) {
        body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    }
    if (file) {
        body +=
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${file.name}"\r\n` +
            `Content-Type: ${file.mime}\r\n\r\n${file.data}\r\n`;
    }
    return Buffer.from(body + `--${BOUNDARY}--\r\n`);
}

type OrderedMultipartPart =
    { type: "field"; name: string; value: string } | { type: "file"; name: string; mime: string; data: string };

function orderedMultipartBody(parts: readonly OrderedMultipartPart[], close = true): Buffer {
    let body = "";
    for (const part of parts) {
        if (part.type === "field") {
            body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`;
        } else {
            body +=
                `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${part.name}"\r\n` +
                `Content-Type: ${part.mime}\r\n\r\n${part.data}\r\n`;
        }
    }
    if (close) body += `--${BOUNDARY}--\r\n`;
    return Buffer.from(body);
}

function multipartBodyWithFiles(
    fields: Record<string, string>,
    files: ReadonlyArray<{ name: string; mime: string; data: string }>
): Buffer {
    let body = multipartBody(fields).toString("utf8").replace(`--${BOUNDARY}--\r\n`, "");
    for (const file of files) {
        body +=
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${file.name}"\r\n` +
            `Content-Type: ${file.mime}\r\n\r\n${file.data}\r\n`;
    }
    return Buffer.from(body + `--${BOUNDARY}--\r\n`);
}

/** Multipart prefix with an open file part: useful for a slow upload or client disconnect. */
function partialMultipartBody(
    fields: Record<string, string>,
    file: { name: string; mime: string; data: string }
): Buffer {
    const complete = multipartBody(fields, file);
    const closing = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
    return complete.subarray(0, complete.length - closing.length);
}

function stagedUploadDirs(stagingDir: string): string[] {
    try {
        return fs.readdirSync(stagingDir).filter(name => name.startsWith("gator-upload-"));
    } catch {
        return [];
    }
}

function onlyReservationManifest(stagingDir: string): string {
    const ledger = path.join(fs.realpathSync(stagingDir), STAGING_COORDINATION_DIRECTORY);
    const manifests = fs.readdirSync(ledger).filter(name => name.startsWith("reservation-"));
    assert.equal(manifests.length, 1, "the test owns exactly one reservation manifest");
    return path.join(ledger, manifests[0]!);
}

// Both helpers return as soon as the condition holds, so a generous limit costs passing runs nothing.
async function waitUntil(message: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${message}`);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

async function within<T>(message: string, promise: Promise<T>, timeoutMs = 10_000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`timed out waiting for ${message}`)), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

const PROCESS_FIXTURE_PATH = fileURLToPath(new URL("./fixtures/rcsUploadProcessFixture.ts", import.meta.url));

interface FixtureMessage {
    type: "ready" | "result";
    admitted?: boolean;
    errorType?: string;
    stagingPath?: string;
}

function waitForFixtureMessage(child: ChildProcess, type: FixtureMessage["type"]): Promise<FixtureMessage> {
    return new Promise((resolve, reject) => {
        const onMessage = (message: unknown): void => {
            if (message !== null && typeof message === "object" && (message as { type?: unknown }).type === type) {
                cleanupListeners();
                resolve(message as FixtureMessage);
            }
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            cleanupListeners();
            reject(new Error(`SEC-02 fixture exited before ${type}: code=${code} signal=${signal}`));
        };
        const cleanupListeners = (): void => {
            child.off("message", onMessage);
            child.off("exit", onExit);
        };
        child.on("message", onMessage);
        child.on("exit", onExit);
    });
}

type CoordinationFixtureMode =
    | "coord-known"
    | "coord-chunked"
    | "coord-slot"
    | "coord-lock-crash"
    | "lifecycle-slot"
    | "lifecycle-pathless"
    | "lifecycle-receiving"
    | "lifecycle-deferred";

function spawnCoordinationFixture(mode: CoordinationFixtureMode, stagingDir: string): ChildProcess {
    return spawn(process.execPath, ["--import", "tsx", PROCESS_FIXTURE_PATH], {
        cwd: path.resolve(path.dirname(PROCESS_FIXTURE_PATH), "../.."),
        env: {
            ...process.env,
            BBD_SEC02_FIXTURE_MODE: mode,
            BBD_SEC02_STAGING_DIR: stagingDir
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
}

async function stopFixture(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.send?.({ command: "release" });
    await within(
        "SEC-02 fixture shutdown",
        new Promise<void>((resolve, reject) => {
            child.once("exit", code => (code === 0 ? resolve() : reject(new Error(`fixture exited ${code}`))));
            child.once("error", reject);
        }),
        10_000
    );
}

async function killFixture(child: ChildProcess, stderr: () => string): Promise<void> {
    const exited = new Promise<void>((resolve, reject) => {
        child.once("exit", (_code, signal) =>
            signal === "SIGKILL"
                ? resolve()
                : reject(new Error(`fixture did not exit by SIGKILL; signal=${signal}\n${stderr()}`))
        );
        child.once("error", reject);
    });
    child.kill("SIGKILL");
    await within("fixture SIGKILL", exited, 10_000);
}

async function runProcessRace(mode: "coord-known" | "coord-chunked" | "coord-slot"): Promise<FixtureMessage[]> {
    const stagingDir = tmpDir();
    const children = [spawnCoordinationFixture(mode, stagingDir), spawnCoordinationFixture(mode, stagingDir)];
    const stderr = new Map(children.map(child => [child, ""]));
    for (const child of children) {
        child.stderr?.on("data", chunk => stderr.set(child, (stderr.get(child) ?? "") + String(chunk)));
    }
    try {
        await Promise.all(children.map(child => waitForFixtureMessage(child, "ready")));
        const results = children.map(child => waitForFixtureMessage(child, "result"));
        for (const child of children) child.send?.({ command: "go" });
        return await within(`${mode} process race`, Promise.all(results), 15_000);
    } catch (error) {
        const detail = children
            .map(child => stderr.get(child)?.trim())
            .filter(Boolean)
            .join("\n");
        // eslint-disable-next-line preserve-caught-error -- This test boundary replaces fixture failures with process diagnostics.
        throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`);
    } finally {
        await Promise.all(children.map(child => stopFixture(child).catch(() => child.kill("SIGKILL"))));
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
}

interface MemoryFixtureReport {
    baselineRss: number;
    baselineHighWaterRss: number;
    peakRss: number;
    kernelPeakRss: number;
    endingRss: number;
    peakDelta: number;
    baselineManagedBytes: number;
    endingManagedBytes: number;
    mediaCap: number;
    controlWaves: number;
    warmupWaves: number;
    waves: number;
    controlSnapshots: Array<{ managed: number }>;
    warmupSnapshots: Array<{ managed: number }>;
    fullSnapshots: Array<{ managed: number }>;
    settledRss: number[];
    plateauGrowth: number;
    controlManagedBytes: number[];
    settledManagedBytes: number[];
    managedExcessBytes: number[];
    managedGrowth: number;
    maxManagedGrowth: number;
}

async function runMemoryFixtureProcess(): Promise<MemoryFixtureReport> {
    const child = spawn(process.execPath, ["--expose-gc", "--import", "tsx", PROCESS_FIXTURE_PATH], {
        cwd: path.resolve(path.dirname(PROCESS_FIXTURE_PATH), "../.."),
        env: { ...process.env, BBD_SEC02_FIXTURE_MODE: "memory" },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", chunk => {
        stdout += String(chunk);
    });
    child.stderr?.on("data", chunk => {
        stderr += String(chunk);
    });
    const exitCode = await within(
        "RCS process memory fixture",
        new Promise<number | null>((resolve, reject) => {
            child.once("exit", resolve);
            child.once("error", reject);
        }),
        120_000
    ).catch(error => {
        child.kill("SIGKILL");
        throw error;
    });
    assert.equal(exitCode, 0, `memory fixture failed:\n${stderr}`);
    const jsonLine = stdout
        .trim()
        .split("\n")
        .reverse()
        .find(line => line.startsWith("{"));
    assert.ok(jsonLine, `memory fixture emitted no report:\n${stdout}\n${stderr}`);
    return JSON.parse(jsonLine) as MemoryFixtureReport;
}

interface PartialUploadOutcome {
    statusCode?: number;
    body?: string;
    connection?: string;
    error?: Error;
}

/** Start a real chunked HTTP request and intentionally leave its multipart file part open. */
function startPartialUpload(
    app: FastifyInstance,
    payload = partialMultipartBody(
        { chatGuid: "iMessage;-;+1555" },
        { name: "partial.bin", mime: "application/octet-stream", data: "PARTIAL" }
    ),
    contentType = MULTIPART_HEADERS["content-type"]
): { request: ClientRequest; outcome: Promise<PartialUploadOutcome>; initialWriteAccepted: boolean } {
    const address = app.server.address();
    assert.ok(address && typeof address === "object", "app must be listening before a partial upload starts");
    let request!: ClientRequest;
    const outcome = new Promise<PartialUploadOutcome>(resolve => {
        request = httpRequest(
            {
                host: "127.0.0.1",
                port: address.port,
                method: "POST",
                path: URL_,
                headers: {
                    "content-type": contentType,
                    "transfer-encoding": "chunked",
                    authorization: "Bearer pw"
                }
            },
            response => {
                const chunks: Buffer[] = [];
                response.on("data", chunk => chunks.push(Buffer.from(chunk)));
                response.on("end", () =>
                    resolve({
                        statusCode: response.statusCode,
                        body: Buffer.concat(chunks).toString("utf8"),
                        connection: response.headers.connection
                    })
                );
            }
        );
        request.on("error", error => resolve({ error }));
    });
    request.flushHeaders();
    const initialWriteAccepted = request.write(payload);
    return { request, outcome, initialWriteAccepted };
}

const MULTIPART_HEADERS = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
const URL_ = "/api/v1/message/attachment/upload";
const PRIVATE_UPLOAD_URL = URL_;

function imageUploadBody(
    fields: Record<string, string>,
    bytes: Buffer,
    name = "photo.png",
    mime = "image/png"
): Buffer {
    const fieldChunks = Object.entries(fields).map(([key, value]) =>
        Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
    );
    return Buffer.concat([
        ...fieldChunks,
        Buffer.from(
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${name}"\r\n` +
                `Content-Type: ${mime}\r\n\r\n`
        ),
        bytes,
        Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
    ]);
}

const SMALL_PNG = Buffer.from("89504e470d0a1a0a00000000", "hex");
const SMALL_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const SMALL_M4A = Buffer.from("00000018667479704d344120000000004d34412069736f6d", "hex");

function uploadHeaders(password = "pw"): Record<string, string> {
    return { ...MULTIPART_HEADERS, authorization: `Bearer ${password}` };
}

function privateUploadBody(data = UPLOAD_PRIVATE_CANARIES.payload): Buffer {
    return multipartBody(
        {
            chatGuid: UPLOAD_PRIVATE_CANARIES.chatGuid,
            tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid,
            subject: UPLOAD_PRIVATE_CANARIES.subject,
            token: UPLOAD_PRIVATE_CANARIES.token
        },
        {
            name: UPLOAD_PRIVATE_CANARIES.filename,
            mime: "application/octet-stream",
            data
        }
    );
}

test("staging reservations are concurrency-safe and release only after cleanup", async () => {
    const stagingDir = tmpDir();
    let statCalls = 0;
    let releaseStats!: () => void;
    const statsBlocked = new Promise<void>(resolve => {
        releaseStats = resolve;
    });
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 2,
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => {
            statCalls += 1;
            await statsBlocked;
            return 1_000;
        }
    });

    const first = gate.reserveStaging(stagingDir, 60);
    const second = gate.reserveStaging(stagingDir, 60);
    await waitUntil("the filesystem-coordinated stat check", () => statCalls === 1);
    releaseStats();
    const settled = await Promise.allSettled([first, second]);
    const fulfilled = settled.find(
        (result): result is PromiseFulfilledResult<Awaited<typeof first>> => result.status === "fulfilled"
    );
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.ok(fulfilled);
    assert.ok(rejected);
    assert.ok(rejected.reason instanceof UploadStagingError);
    assert.equal((rejected.reason as UploadStagingError).type, "staging_quota_exceeded");
    assert.equal(gate.reservedBytes, 60);

    const stagedPath = path.join(stagingDir, "gator-upload-reservation-test");
    fs.mkdirSync(stagedPath);
    fs.writeFileSync(path.join(stagedPath, "payload"), Buffer.alloc(60));
    await gate.deferReservationUntilCleanup(stagedPath, fulfilled.value);
    assert.equal(gate.reservedBytes, 60, "deferral alone does not release staged bytes");
    fs.rmSync(stagedPath, { recursive: true, force: true });
    await gate.noteStagingPathCleaned(stagedPath);
    assert.equal(gate.reservedBytes, 0, "the cleanup signal releases the reservation");

    const retry = await gate.reserveStaging(stagingDir, 100);
    assert.equal(gate.reservedBytes, 100);
    await retry.release();
    assert.equal(gate.reservedBytes, 0);
    fs.rmSync(stagingDir, { recursive: true, force: true });
});

test("reservation release joins an in-flight growth without leaking local or manifest capacity", async () => {
    const stagingDir = tmpDir();
    let statCalls = 0;
    let markGrowthStarted!: () => void;
    const growthStarted = new Promise<void>(resolve => {
        markGrowthStarted = resolve;
    });
    let releaseGrowth!: () => void;
    const growthBlocked = new Promise<void>(resolve => {
        releaseGrowth = resolve;
    });
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => {
            statCalls += 1;
            if (statCalls > 1) {
                markGrowthStarted();
                await growthBlocked;
            }
            return 1_000;
        }
    });
    try {
        const reservation = await gate.reserveStaging(stagingDir);
        const growth = reservation.prepareWrite(1);
        await growthStarted;
        const release = reservation.release();
        releaseGrowth();
        await Promise.all([growth, release]);

        assert.equal(gate.reservedBytes, 0);
        const ledger = path.join(stagingDir, STAGING_COORDINATION_DIRECTORY);
        assert.equal(
            fs.readdirSync(ledger).some(name => name.startsWith("reservation-")),
            false,
            "a late growth cannot resurrect the released manifest"
        );
    } finally {
        releaseGrowth();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("one gate admits exactly its slot count, and only one of two racing growths fits the quota", async () => {
    const stagingDir = tmpDir();
    // A 1-byte growth window keeps a 60-byte growth at 60 bytes; the default 8 MiB window would round
    // it up to the whole 100-byte quota.
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 2,
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const heldSlots: Array<() => Promise<void>> = [];
    const takeSlots = async (count: number): Promise<number> => {
        const releases = await Promise.all(Array.from({ length: count }, () => gate.tryAcquire(stagingDir)));
        const admitted = releases.filter((release): release is () => Promise<void> => release !== null);
        heldSlots.push(...admitted);
        return admitted.length;
    };
    try {
        assert.equal(await takeSlots(3), 2, "three racing uploads get exactly the two slots");
        const releasedTwice = heldSlots[0]!;
        await releasedTwice();
        await releasedTwice();
        assert.equal(await takeSlots(2), 1, "releasing the same slot twice frees it only once");

        const first = await gate.reserveStaging(stagingDir);
        const second = await gate.reserveStaging(stagingDir);
        try {
            const growth = await Promise.allSettled([first.prepareWrite(60), second.prepareWrite(60)]);
            assert.equal(growth.filter(result => result.status === "fulfilled").length, 1);
            const refused = growth.find((result): result is PromiseRejectedResult => result.status === "rejected");
            assert.ok(refused);
            assert.ok(refused.reason instanceof UploadStagingError);
            assert.equal(refused.reason.type, "staging_quota_exceeded");
            assert.equal(gate.reservedBytes, 60, "only the growth that fit is reserved");
        } finally {
            await first.release();
            await second.release();
        }
        assert.equal(gate.reservedBytes, 0);
    } finally {
        for (const release of heldSlots) await release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("an upload slot that is never released is free again after 40 minutes, and its late release frees nothing else", async t => {
    // tmpDir() names the folder with Date.now(), so create it before the clock is mocked.
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate(1);
    try {
        // Only Date is mocked; every timer keeps real time. The test context restores the clock.
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const first = await gate.tryAcquire(stagingDir);
        assert.ok(first, "the only slot is free");

        t.mock.timers.tick(40 * 60_000);
        assert.equal(await gate.tryAcquire(stagingDir), null, "a slot held for exactly 40 minutes is still in use");

        t.mock.timers.tick(1);
        const second = await gate.tryAcquire(stagingDir);
        assert.ok(second, "a slot held for more than 40 minutes is treated as lost and handed on");

        await first();
        assert.equal(await gate.tryAcquire(stagingDir), null, "the late release cannot free the new holder's slot");

        await second();
        const third = await gate.tryAcquire(stagingDir);
        assert.ok(third, "the new holder's own release frees the slot");
        await third();
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the free-space floor also counts bytes other uploads reserved but have not written", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        minFreeBytes: 100,
        statDiskAvailableBytes: async () => 1_000
    });
    const first = await gate.reserveStaging(stagingDir, 800);
    let second: UploadStagingReservation | undefined;
    try {
        // 1,000 free bytes minus the 100-byte floor leaves 900, and 800 of them are promised but unwritten.
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 150),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_space_low"
        );

        // Once the 800 bytes are on disk and recorded as written, the free space already excludes them.
        const stagedPath = path.join(stagingDir, "gator-upload-free-space-floor");
        fs.mkdirSync(stagedPath);
        await first.setStagingPath(stagedPath);
        fs.writeFileSync(path.join(stagedPath, "photo.jpg"), Buffer.alloc(800));
        first.noteWritten(800);
        second = await gate.reserveStaging(stagingDir, 150);
        assert.equal(gate.reservedBytes, 950);
    } finally {
        await second?.release();
        await first.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the object cap counts pathless and deferred reservations but lets an admitted upload grow", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxStagingObjects: 2,
        maxReservedBytes: 1_000,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const pathless = await gate.reserveStaging(stagingDir);
    const handedOff = await gate.reserveStaging(stagingDir, 10);
    // Like a real upload's folder, this one is created only after its reservation.
    const stagedPath = path.join(stagingDir, "gator-upload-object-cap");
    fs.mkdirSync(stagedPath);
    fs.writeFileSync(path.join(stagedPath, "photo.jpg"), Buffer.alloc(10));
    let retry: UploadStagingReservation | undefined;
    try {
        await gate.deferReservationUntilCleanup(stagedPath, handedOff);
        assert.equal(handedOff.deferred, true);
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_object_limit"
        );

        // The cap limits how many uploads exist, not how far an admitted one may grow.
        await pathless.prepareWrite(5);
        assert.equal(pathless.reservedBytes, 5);

        await pathless.release();
        retry = await gate.reserveStaging(stagingDir, 1);
        assert.equal(gate.reservedBytes, 11);
    } finally {
        await retry?.release();
        await pathless.release();
        await handedOff.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a failed folder check in set-path or defer answers a retryable 503 and changes nothing", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    // Like a real upload, reserve before the folder exists.
    const reservation = await gate.reserveStaging(stagingDir, 10);
    const stagedPath = path.join(stagingDir, "gator-upload-own-folder-check");
    const strayPath = path.join(stagedPath, ".DS_Store");
    fs.mkdirSync(stagedPath);
    fs.writeFileSync(path.join(stagedPath, "photo.jpg"), Buffer.alloc(10));
    const retryableCheckFailure = (error: unknown): boolean =>
        error instanceof UploadStagingError && error.type === "staging_check_failed" && error.retryable;
    try {
        // A Finder .DS_Store beside the photo is a second entry, so the folder fails its check.
        fs.writeFileSync(strayPath, "finder");
        await assert.rejects(() => reservation.setStagingPath(stagedPath), retryableCheckFailure);
        assert.equal(gate.reservedBytes, 10);
        fs.rmSync(strayPath);
        await reservation.setStagingPath(stagedPath);

        fs.writeFileSync(strayPath, "finder");
        await assert.rejects(() => reservation.markDeferred(), retryableCheckFailure);
        assert.equal(reservation.deferred, false, "a failed check does not hand the upload off");
        assert.equal(reservation.reservedBytes, 10);
        assert.equal(gate.reservedBytes, 10, "a failed check leaves the reserved bytes alone");
        fs.rmSync(strayPath);
        await reservation.markDeferred();
        assert.equal(reservation.deferred, true);
    } finally {
        await reservation.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("release waits for a folder check already in progress and refuses later ones", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    const reservation = await gate.reserveStaging(stagingDir, 10);
    const stagedPath = path.join(stagingDir, "gator-upload-check-in-progress");
    fs.mkdirSync(stagedPath);
    fs.writeFileSync(path.join(stagedPath, "photo.jpg"), Buffer.alloc(10));
    const checkStarted = deferred<void>();
    const allowCheck = deferred<void>();
    const originalRealpath = fs.promises.realpath.bind(fs.promises);
    // Pause set-path's folder check part-way through, for this folder only.
    mock.method(fs.promises, "realpath", async (...args: Parameters<typeof fs.promises.realpath>) => {
        if (path.resolve(String(args[0])) === stagedPath) {
            checkStarted.resolve(undefined);
            await allowCheck.promise;
        }
        return await originalRealpath(...args);
    });
    const events: string[] = [];
    try {
        const checkFinished = reservation.setStagingPath(stagedPath).then(() => {
            events.push("check finished");
        });
        await within("the paused folder check", checkStarted.promise);
        const releaseFinished = reservation.release().then(() => {
            events.push("release finished");
        });
        await assert.rejects(() => reservation.markDeferred(), /staging reservation has already been released/);
        // Let one event-loop turn pass first, so a release that did not wait could finish early.
        await new Promise(resolve => setImmediate(resolve));
        events.push("check unblocked");
        allowCheck.resolve(undefined);
        await Promise.all([checkFinished, releaseFinished]);

        assert.deepEqual(events, ["check unblocked", "check finished", "release finished"]);
        assert.equal(reservation.deferred, false);
        assert.equal(reservation.reservedBytes, 0);
        assert.equal(gate.reservedBytes, 0);
    } finally {
        allowCheck.resolve(undefined);
        mock.restoreAll();
        await reservation.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("release waits for a growth still queued behind another upload's free-space check", async () => {
    const stagingDir = tmpDir();
    let statCalls = 0;
    const thirdCheckStarted = deferred<void>();
    const allowThirdCheck = deferred<void>();
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => {
            statCalls += 1;
            if (statCalls === 3) {
                thirdCheckStarted.resolve(undefined);
                await allowThirdCheck.promise;
            }
            return 1_000;
        }
    });
    const first = await gate.reserveStaging(stagingDir);
    const second = await gate.reserveStaging(stagingDir);
    const events: string[] = [];
    try {
        // The first upload's growth holds the third free-space check, so the second's growth must queue.
        const firstGrowth = first.prepareWrite(10);
        await within("the first upload's free-space check", thirdCheckStarted.promise);
        const secondGrowth = second.prepareWrite(5).then(() => {
            events.push("second growth committed");
        });
        const secondRelease = second.release().then(() => {
            events.push("second release finished");
        });
        // Let one event-loop turn pass first, so a release that did not wait could finish early.
        await new Promise(resolve => setImmediate(resolve));
        events.push("first check unblocked");
        allowThirdCheck.resolve(undefined);
        await Promise.all([firstGrowth, secondGrowth, secondRelease]);

        assert.deepEqual(events, ["first check unblocked", "second growth committed", "second release finished"]);
        assert.equal(statCalls, 4, "the queued growth ran its own free-space check");
        assert.equal(second.reservedBytes, 0);
        assert.equal(first.reservedBytes, 10);
        assert.equal(gate.reservedBytes, 10, "only the first upload's bytes stay reserved");
    } finally {
        allowThirdCheck.resolve(undefined);
        await first.release();
        await second.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the sweeper tick releases a deferred reservation whose folder something else removed", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 60_000,
        uploadGate: gate,
        logger
    });
    try {
        const reservation = await gate.reserveStaging(stagingDir, 10);
        const stagedPath = path.join(stagingDir, "gator-upload-removed-by-hand");
        fs.mkdirSync(stagedPath);
        fs.writeFileSync(path.join(stagedPath, "photo.jpg"), Buffer.alloc(10));
        await gate.deferReservationUntilCleanup(stagedPath, reservation);
        assert.equal(gate.reservedBytes, 10);

        // A folder deleted outside the age-based sweep sends no cleanup signal.
        fs.rmSync(stagedPath, { recursive: true });
        assert.equal(gate.reservedBytes, 10, "nothing has noticed the missing folder yet");

        await sweeper.runOnce();
        assert.equal(gate.reservedBytes, 0, "the next tick finds the folder gone and releases its bytes");
    } finally {
        await sweeper.stop();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test(
    "a securely opened zero-link reservation is the only post-open disappearance treated as release",
    {
        concurrency: false
    },
    async () => {
        const stagingDir = tmpDir();
        const gate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1_000
        });
        const first = await gate.reserveStaging(stagingDir, 10);
        const manifestPath = onlyReservationManifest(stagingDir);
        const originalLstat = fs.promises.lstat.bind(fs.promises);
        let releasedWhileOpen = false;
        let second: UploadStagingReservation | undefined;
        mock.method(fs.promises, "lstat", async (...args: Parameters<typeof fs.promises.lstat>) => {
            if (!releasedWhileOpen && path.resolve(String(args[0])) === manifestPath) {
                releasedWhileOpen = true;
                await first.release();
            }
            return await originalLstat(...args);
        });
        try {
            second = await gate.reserveStaging(stagingDir, 10);
            assert.equal(releasedWhileOpen, true, "release unlinks after the reader owns a pinned descriptor");
            assert.equal(gate.reservedBytes, 10, "only the replacement reservation remains charged");
        } finally {
            mock.restoreAll();
            await second?.release();
            await first.release();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test(
    "same-identity one-to-zero link snapshots are rechecked at both coordination read boundaries",
    {
        concurrency: false
    },
    async () => {
        for (const boundary of ["initial", "final"] as const) {
            const stagingDir = tmpDir();
            const gate = new UploadConcurrencyGate({
                maxReservedBytes: 100,
                minFreeBytes: 0,
                statDiskAvailableBytes: async () => 1_000
            });
            const first = await gate.reserveStaging(stagingDir, 10);
            const manifestPath = onlyReservationManifest(stagingDir);
            const originalLstat = fs.promises.lstat.bind(fs.promises);
            const releaseOnCall = boundary === "initial" ? 1 : 2;
            let manifestLstatCalls = 0;
            let second: UploadStagingReservation | undefined;
            mock.method(fs.promises, "lstat", async (...args: Parameters<typeof fs.promises.lstat>) => {
                const stats = await originalLstat(...args);
                if (path.resolve(String(args[0])) !== manifestPath) return stats;
                manifestLstatCalls += 1;
                if (manifestLstatCalls !== releaseOnCall) return stats;

                assert.equal(stats.nlink, 1n, `${boundary} pathname snapshot starts linked`);
                await first.release();
                // Model Darwin's valid mixed snapshot: the descriptor was sampled at nlink=1, while
                // this same-inode pathname result observes the completed unlink at nlink=0.
                Object.defineProperty(stats, "nlink", { value: 0n });
                return stats;
            });
            try {
                second = await gate.reserveStaging(stagingDir, 10);
                assert.equal(manifestLstatCalls, releaseOnCall);
                assert.equal(gate.reservedBytes, 10, `${boundary} release leaves only the new claim`);
            } finally {
                mock.restoreAll();
                await second?.release();
                await first.release();
                fs.rmSync(stagingDir, { recursive: true, force: true });
            }
        }
    }
);

test(
    "a live replacement identity remains fail-closed instead of looking like zero-link release",
    {
        concurrency: false
    },
    async () => {
        const stagingDir = tmpDir();
        const gate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1_000
        });
        const first = await gate.reserveStaging(stagingDir, 10);
        const manifestPath = onlyReservationManifest(stagingDir);
        const replacementPath = path.join(stagingDir, "replacement-reservation.json");
        fs.writeFileSync(replacementPath, fs.readFileSync(manifestPath), { mode: 0o600 });
        const originalLstat = fs.promises.lstat.bind(fs.promises);
        let replacedWhileOpen = false;
        mock.method(fs.promises, "lstat", async (...args: Parameters<typeof fs.promises.lstat>) => {
            if (!replacedWhileOpen && path.resolve(String(args[0])) === manifestPath) {
                replacedWhileOpen = true;
                fs.renameSync(replacementPath, manifestPath);
            }
            return await originalLstat(...args);
        });
        try {
            await assert.rejects(
                () => gate.reserveStaging(stagingDir, 10),
                (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
            );
            assert.equal(replacedWhileOpen, true, "the pinned descriptor/path identity race was exercised");
            assert.equal(fs.existsSync(manifestPath), true, "the untrusted live replacement is preserved");
        } finally {
            mock.restoreAll();
            await first.release();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test(
    "reservation manifest readers serialize an atomic finish rename through the capacity lock",
    {
        concurrency: false
    },
    async () => {
        const stagingDir = tmpDir();
        const gate = new UploadConcurrencyGate({
            maxReservedBytes: 1_000,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 10_000
        });
        const first = await gate.reserveStaging(stagingDir, 100);
        const manifestPath = onlyReservationManifest(stagingDir);
        const originalIdentity = fs.statSync(manifestPath, { bigint: true }).ino;
        const readerPaused = deferred<void>();
        const resumeReader = deferred<void>();
        const writerLockObserved = deferred<void>();
        const originalLstat = fs.promises.lstat.bind(fs.promises);
        let pausedManifestRead = false;
        let watchWriterLock = false;
        mock.method(fs.promises, "lstat", async (...args: Parameters<typeof fs.promises.lstat>) => {
            const target = path.resolve(String(args[0]));
            if (!pausedManifestRead && target === manifestPath) {
                pausedManifestRead = true;
                readerPaused.resolve(undefined);
                await resumeReader.promise;
            } else if (watchWriterLock && path.basename(target) === STAGING_CAPACITY_LOCK_FILE) {
                watchWriterLock = false;
                writerLockObserved.resolve(undefined);
            }
            return await originalLstat(...args);
        });

        let second: UploadStagingReservation | undefined;
        try {
            const secondAttempt = gate.reserveStaging(stagingDir, 1);
            await within("the pinned reservation reader", readerPaused.promise);
            watchWriterLock = true;
            const finishAttempt = first.finish();
            await within("finish to participate in the capacity lock", writerLockObserved.promise);
            assert.equal(
                fs.statSync(manifestPath, { bigint: true }).ino,
                originalIdentity,
                "finish cannot rename the manifest while its reader owns the capacity lock"
            );
            resumeReader.resolve(undefined);
            [second] = await Promise.all([secondAttempt, finishAttempt.then(() => undefined)]);
            assert.equal(first.reservedBytes, 0);
            assert.equal(gate.reservedBytes, 1);
        } finally {
            resumeReader.resolve(undefined);
            mock.restoreAll();
            await second?.release();
            await first.release();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test("set-path, defer, and finish all take the capacity lock and commit only after success", async () => {
    const stagingDir = tmpDir();
    const ownerGate = new UploadConcurrencyGate({
        maxReservedBytes: 1_000,
        minFreeBytes: 0,
        capacityLockTimeoutMs: 25,
        statDiskAvailableBytes: async () => 10_000
    });
    const setReservation = await ownerGate.reserveStaging(stagingDir, 5);
    const deferredReservation = await ownerGate.reserveStaging(stagingDir, 5);
    const finishReservation = await ownerGate.reserveStaging(stagingDir, 10);
    finishReservation.noteWritten(4);
    const setPath = path.join(stagingDir, "gator-upload-lock-set");
    const deferredPath = path.join(stagingDir, "gator-upload-lock-deferred");
    fs.mkdirSync(setPath);
    fs.mkdirSync(deferredPath);
    await deferredReservation.setStagingPath(deferredPath);

    const holderStarted = deferred<void>();
    const releaseHolder = deferred<void>();
    const holderGate = new UploadConcurrencyGate({
        maxReservedBytes: 1_000,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => {
            holderStarted.resolve(undefined);
            await releaseHolder.promise;
            return 10_000;
        }
    });
    const holderAttempt = holderGate.reserveStaging(stagingDir, 1);
    await within("the competing capacity-lock holder", holderStarted.promise);

    let holder: UploadStagingReservation | undefined;
    try {
        const blocked = await within(
            "all metadata lock contenders to fail closed",
            Promise.allSettled([
                setReservation.setStagingPath(setPath),
                deferredReservation.markDeferred(),
                finishReservation.finish()
            ]),
            3_000
        );
        assert.equal(
            blocked.every(result => result.status === "rejected"),
            true
        );
        for (const result of blocked) {
            assert.ok(result.status === "rejected");
            assert.ok(result.reason instanceof UploadStagingError);
            assert.equal(result.reason.type, "staging_check_failed");
        }
        assert.equal(deferredReservation.deferred, false, "failed defer does not mutate live state");
        assert.equal(finishReservation.reservedBytes, 10, "failed finish does not shrink live state");
        assert.equal(ownerGate.reservedBytes, 20, "failed transitions do not mutate aggregate accounting");
        const recordsBeforeRetry = fs
            .readdirSync(path.join(fs.realpathSync(stagingDir), STAGING_COORDINATION_DIRECTORY))
            .filter(name => name.startsWith("reservation-"))
            .map(name =>
                fs.readFileSync(path.join(fs.realpathSync(stagingDir), STAGING_COORDINATION_DIRECTORY, name), "utf8")
            );
        assert.equal(
            recordsBeforeRetry.some(record => record.includes(fs.realpathSync(setPath))),
            false
        );

        releaseHolder.resolve(undefined);
        holder = await holderAttempt;
        await holder.release();
        holder = undefined;

        await Promise.all([
            setReservation.setStagingPath(setPath),
            deferredReservation.markDeferred(),
            finishReservation.finish()
        ]);
        assert.equal(deferredReservation.deferred, true);
        assert.equal(finishReservation.reservedBytes, 4);
        assert.equal(ownerGate.reservedBytes, 14);
    } finally {
        releaseHolder.resolve(undefined);
        await holderAttempt.then(value => value.release()).catch(() => {});
        await holder?.release();
        await Promise.all([setReservation.release(), deferredReservation.release(), finishReservation.release()]);
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test(
    "release joins an in-flight metadata rename before unlinking its manifest",
    {
        concurrency: false
    },
    async () => {
        const stagingDir = tmpDir();
        const gate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1_000
        });
        const reservation = await gate.reserveStaging(stagingDir, 10);
        reservation.noteWritten(4);
        const manifestPath = onlyReservationManifest(stagingDir);
        const renameStarted = deferred<void>();
        const allowRename = deferred<void>();
        const originalRename = fs.promises.rename.bind(fs.promises);
        let intercepted = false;
        mock.method(fs.promises, "rename", async (...args: Parameters<typeof fs.promises.rename>) => {
            if (!intercepted && path.resolve(String(args[1])) === manifestPath) {
                intercepted = true;
                renameStarted.resolve(undefined);
                await allowRename.promise;
            }
            return await originalRename(...args);
        });

        try {
            const finishAttempt = reservation.finish();
            await within("the blocked metadata rename", renameStarted.promise);
            assert.equal(reservation.reservedBytes, 10, "memory waits for the durable manifest replacement");
            assert.equal(gate.reservedBytes, 10, "aggregate accounting waits for the durable replacement");

            let releaseSettled = false;
            const releaseAttempt = reservation.release().then(() => {
                releaseSettled = true;
            });
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(releaseSettled, false, "release joins the already-started metadata transition");
            allowRename.resolve(undefined);
            await Promise.all([finishAttempt, releaseAttempt]);

            assert.equal(reservation.reservedBytes, 0);
            assert.equal(gate.reservedBytes, 0);
            const ledger = path.join(fs.realpathSync(stagingDir), STAGING_COORDINATION_DIRECTORY);
            assert.equal(
                fs.readdirSync(ledger).some(name => name.startsWith("reservation-") || name.startsWith("candidate-")),
                false,
                "the joined writer cannot resurrect the released manifest"
            );
        } finally {
            allowRename.resolve(undefined);
            mock.restoreAll();
            await reservation.release();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test("an owner gate releases local deferred accounting after another gate removes the path", async () => {
    const stagingDir = tmpDir();
    const ownerGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    const cleanupGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    try {
        const reservation = await ownerGate.reserveStaging(stagingDir, 10);
        const stagedPath = path.join(stagingDir, "gator-upload-cross-process-cleanup");
        fs.mkdirSync(stagedPath);
        fs.writeFileSync(path.join(stagedPath, "payload.bin"), Buffer.alloc(10));
        await ownerGate.deferReservationUntilCleanup(stagedPath, reservation);
        assert.equal(ownerGate.reservedBytes, 10);

        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(stagedPath, old, old);
        const swept = await sweepOldStagingDirs(
            stagingDir,
            "gator-upload-",
            1,
            async removedPath => await cleanupGate.noteStagingPathCleaned(removedPath)
        );
        assert.equal(swept.removed, 1);
        await cleanupGate.reconcileStaging(stagingDir, 1);
        assert.equal(ownerGate.reservedBytes, 10, "a foreign gate cannot mutate owner-process counters");

        await ownerGate.reconcileStaging(stagingDir, 1);
        assert.equal(ownerGate.reservedBytes, 0, "the owner's next locked pass reconciles the missing path");
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("independent gates share filesystem quota, chunk growth, and upload slots", async () => {
    const stagingDir = tmpDir();
    const options = {
        maxConcurrent: 1,
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    };
    const firstGate = new UploadConcurrencyGate(options);
    const secondGate = new UploadConcurrencyGate(options);
    try {
        const known = await Promise.allSettled([
            firstGate.reserveStaging(stagingDir, 60),
            secondGate.reserveStaging(stagingDir, 60)
        ]);
        assert.equal(known.filter(result => result.status === "fulfilled").length, 1);
        const knownFailure = known.find(result => result.status === "rejected") as PromiseRejectedResult;
        assert.ok(knownFailure.reason instanceof UploadStagingError);
        assert.equal((knownFailure.reason as UploadStagingError).type, "staging_quota_exceeded");
        for (const result of known) if (result.status === "fulfilled") await result.value.release();

        const firstChunked = await firstGate.reserveStaging(stagingDir);
        const secondChunked = await secondGate.reserveStaging(stagingDir);
        const growth = await Promise.allSettled([firstChunked.prepareWrite(60), secondChunked.prepareWrite(60)]);
        assert.equal(growth.filter(result => result.status === "fulfilled").length, 1);
        const growthFailure = growth.find(result => result.status === "rejected") as PromiseRejectedResult;
        assert.ok(growthFailure.reason instanceof UploadStagingError);
        assert.equal((growthFailure.reason as UploadStagingError).type, "staging_quota_exceeded");
        await firstChunked.release();
        await secondChunked.release();

        const slots = await Promise.all([firstGate.tryAcquire(stagingDir), secondGate.tryAcquire(stagingDir)]);
        assert.equal(slots.filter(Boolean).length, 1, "only one cross-instance upload slot is admitted");
        for (const release of slots) await release?.();
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("independent processes cannot race known, chunked, or concurrent upload capacity", async () => {
    for (const mode of ["coord-known", "coord-chunked", "coord-slot"] as const) {
        const results = await runProcessRace(mode);
        assert.equal(results.filter(result => result.admitted).length, 1, `${mode} admits exactly one process`);
        const rejected = results.find(result => !result.admitted);
        assert.ok(rejected, `${mode} rejects the competing process`);
        if (mode !== "coord-slot") {
            assert.equal(rejected.errorType, "staging_quota_exceeded");
        }
    }
});

test("the kernel capacity lock is released automatically when its owner process crashes", async () => {
    const stagingDir = tmpDir();
    const child = spawnCoordinationFixture("coord-lock-crash", stagingDir);
    let stderr = "";
    child.stderr?.on("data", chunk => {
        stderr += String(chunk);
    });
    try {
        await within("crash fixture to acquire the kernel lock", waitForFixtureMessage(child, "ready"), 10_000);
        const exited = new Promise<void>((resolve, reject) => {
            child.once("exit", (_code, signal) =>
                signal === "SIGKILL"
                    ? resolve()
                    : reject(new Error(`crash fixture exited unexpectedly; signal=${signal}\n${stderr}`))
            );
            child.once("error", reject);
        });
        child.kill("SIGKILL");
        await within("crashed lock owner to exit", exited, 10_000);

        const recoveredGate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1_000
        });
        const reservation = await recoveredGate.reserveStaging(stagingDir, 1);
        await reservation.release();
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("reservation growth rechecks the free-space floor after a lying declared length", async () => {
    const stagingDir = tmpDir();
    let available = 1_000;
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 100,
        minFreeBytes: 50,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => available
    });
    const reservation = await gate.reserveStaging(stagingDir, 1);
    try {
        available = 50;
        await assert.rejects(
            () => reservation.prepareWrite(2),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_space_low"
        );
        assert.equal(reservation.reservedBytes, 1, "failed atomic growth retains the prior reservation only");
    } finally {
        await reservation.release();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("capacity coordination files are private and invalid lock files fail closed", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000,
        capacityLockTimeoutMs: 100
    });
    try {
        const reservation = await gate.reserveStaging(stagingDir, 1);
        const ledger = path.join(stagingDir, STAGING_COORDINATION_DIRECTORY);
        assert.equal(fs.statSync(ledger).mode & 0o077, 0, "coordination directory is owner-only");
        const manifest = fs.readdirSync(ledger).find(name => name.startsWith("reservation-"));
        assert.ok(manifest);
        assert.equal(fs.statSync(path.join(ledger, manifest)).mode & 0o077, 0, "manifest is owner-only");
        await reservation.release();

        const lockPath = path.join(ledger, STAGING_CAPACITY_LOCK_FILE);
        assert.equal(fs.statSync(lockPath).mode & 0o077, 0, "the stable kernel lock file is owner-only");
        assert.equal(fs.statSync(lockPath).size, 0, "new capacity locks are crash-atomic empty markers");
        fs.writeFileSync(lockPath, "foreign-data", { mode: 0o600 });
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.readFileSync(lockPath, "utf8"), "foreign-data", "an unrecognized lock is never deleted");

        const oversizedLock = Buffer.alloc(64 * 1024 + 1, 0x20);
        fs.writeFileSync(lockPath, oversizedLock, { mode: 0o600 });
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(
            fs.readFileSync(lockPath).equals(oversizedLock),
            true,
            "an oversized coordination record is rejected without modification"
        );
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }

    const lockSymlinkBase = tmpDir();
    const lockSymlinkTarget = path.join(tmpDir(), "foreign-lock-target");
    try {
        const initialGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        const initial = await initialGate.reserveStaging(lockSymlinkBase, 1);
        await initial.release();
        const lockPath = path.join(lockSymlinkBase, STAGING_COORDINATION_DIRECTORY, STAGING_CAPACITY_LOCK_FILE);
        fs.rmSync(lockPath);
        fs.writeFileSync(lockSymlinkTarget, "foreign-lock-data");
        fs.symlinkSync(lockSymlinkTarget, lockPath);
        await assert.rejects(
            () => initialGate.reserveStaging(lockSymlinkBase, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(lockSymlinkTarget, "utf8"), "foreign-lock-data");
    } finally {
        fs.rmSync(lockSymlinkBase, { recursive: true, force: true });
        fs.rmSync(path.dirname(lockSymlinkTarget), { recursive: true, force: true });
    }

    const nonRegularBase = tmpDir();
    try {
        const ledger = path.join(nonRegularBase, STAGING_COORDINATION_DIRECTORY);
        const lockPath = path.join(ledger, STAGING_CAPACITY_LOCK_FILE);
        fs.mkdirSync(ledger, { mode: 0o700 });
        fs.mkdirSync(lockPath, { mode: 0o700 });
        const nonRegularGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        await assert.rejects(
            () => nonRegularGate.reserveStaging(nonRegularBase, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.lstatSync(lockPath).isDirectory(), true, "a foreign non-regular entry is preserved");
    } finally {
        fs.rmSync(nonRegularBase, { recursive: true, force: true });
    }

    const symlinkBase = tmpDir();
    const foreignTarget = tmpDir();
    try {
        fs.symlinkSync(foreignTarget, path.join(symlinkBase, STAGING_COORDINATION_DIRECTORY));
        const symlinkGate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1_000,
            capacityLockTimeoutMs: 50
        });
        await assert.rejects(
            () => symlinkGate.reserveStaging(symlinkBase, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.deepEqual(fs.readdirSync(foreignTarget), [], "coordination never writes through a symlink");
    } finally {
        fs.rmSync(symlinkBase, { recursive: true, force: true });
        fs.rmSync(foreignTarget, { recursive: true, force: true });
    }
});

test("capacity lock initialization survives a creation crash and rejects unexpected hardlinks", async () => {
    const postCreateCrashBase = tmpDir();
    try {
        const ledger = path.join(postCreateCrashBase, STAGING_COORDINATION_DIRECTORY);
        fs.mkdirSync(ledger, { mode: 0o700 });
        const lockPath = path.join(ledger, STAGING_CAPACITY_LOCK_FILE);
        fs.closeSync(fs.openSync(lockPath, "wx", 0o600));

        const recoveredGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        const reservation = await recoveredGate.reserveStaging(postCreateCrashBase, 1);
        await reservation.release();
        assert.equal(fs.statSync(lockPath).size, 0);
        assert.equal(fs.statSync(lockPath).nlink, 1);
    } finally {
        fs.rmSync(postCreateCrashBase, { recursive: true, force: true });
    }

    const hardlinkBase = tmpDir();
    try {
        const gate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        const initial = await gate.reserveStaging(hardlinkBase, 1);
        await initial.release();
        const ledger = path.join(hardlinkBase, STAGING_COORDINATION_DIRECTORY);
        const lockPath = path.join(ledger, STAGING_CAPACITY_LOCK_FILE);
        const secondLink = path.join(ledger, "unexpected-lock-link");
        fs.linkSync(lockPath, secondLink);

        await assert.rejects(
            () => gate.reserveStaging(hardlinkBase, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.statSync(lockPath).nlink, 2);
        assert.equal(fs.statSync(secondLink).nlink, 2);
        assert.equal(fs.existsSync(lockPath), true, "the suspicious lock inode is preserved");
        assert.equal(fs.existsSync(secondLink), true, "the unexpected link is never deleted");
    } finally {
        fs.rmSync(hardlinkBase, { recursive: true, force: true });
    }

    const legacyBase = tmpDir();
    try {
        const ledger = path.join(legacyBase, STAGING_COORDINATION_DIRECTORY);
        fs.mkdirSync(ledger, { mode: 0o700 });
        fs.writeFileSync(
            path.join(ledger, STAGING_CAPACITY_LOCK_FILE),
            JSON.stringify({
                version: 1,
                kind: "capacity-lock-file",
                ownerId: "11111111-1111-4111-8111-111111111111",
                pid: process.pid,
                createdAt: Date.now()
            }),
            { mode: 0o600 }
        );
        const compatibleGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        const reservation = await compatibleGate.reserveStaging(legacyBase, 1);
        await reservation.release();
    } finally {
        fs.rmSync(legacyBase, { recursive: true, force: true });
    }
});

test("invalid owned-pattern manifests fail closed and are preserved", async () => {
    const stagingDir = tmpDir();
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000,
        capacityLockTimeoutMs: 100
    });
    try {
        const initial = await gate.reserveStaging(stagingDir, 1);
        await initial.release();
        const ledger = path.join(stagingDir, STAGING_COORDINATION_DIRECTORY);

        const corruptReservation = path.join(ledger, "reservation-22222222-2222-4222-8222-222222222222.json");
        fs.writeFileSync(corruptReservation, "not-json", { mode: 0o600 });
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.readFileSync(corruptReservation, "utf8"), "not-json");
        fs.rmSync(corruptReservation);

        const undercountedPath = path.join(stagingDir, "gator-upload-undercounted");
        fs.mkdirSync(undercountedPath);
        fs.writeFileSync(path.join(undercountedPath, "payload"), Buffer.alloc(2));
        const undercountedOwner = "44444444-4444-4444-8444-444444444444";
        const undercountedReservation = path.join(ledger, `reservation-${undercountedOwner}.json`);
        fs.writeFileSync(
            undercountedReservation,
            JSON.stringify({
                version: 1,
                kind: "reservation",
                ownerId: undercountedOwner,
                pid: process.pid,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                reservedBytes: 1,
                stagingPath: undercountedPath
            }),
            { mode: 0o600 }
        );
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.existsSync(undercountedReservation), true, "an inconsistent record is preserved");
        fs.rmSync(undercountedReservation);

        const nestedOwner = "55555555-5555-4555-8555-555555555555";
        const nestedPath = path.join(stagingDir, "unexpected-parent", "gator-upload-nested-record");
        fs.mkdirSync(nestedPath, { recursive: true });
        fs.writeFileSync(path.join(nestedPath, "payload"), "X");
        const nestedReservation = path.join(ledger, `reservation-${nestedOwner}.json`);
        fs.writeFileSync(
            nestedReservation,
            JSON.stringify({
                version: 1,
                kind: "reservation",
                ownerId: nestedOwner,
                pid: process.pid,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                reservedBytes: 1,
                stagingPath: nestedPath
            }),
            { mode: 0o600 }
        );
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.existsSync(nestedReservation), true, "a non-direct staging record is preserved");
        fs.rmSync(nestedReservation);

        const foreignTarget = path.join(stagingDir, "foreign-slot-target");
        fs.writeFileSync(foreignTarget, "foreign-data");
        const invalidSlot = path.join(ledger, "slot-33333333-3333-4333-8333-333333333333.json");
        fs.symlinkSync(foreignTarget, invalidSlot);
        await assert.rejects(
            () => gate.tryAcquire(stagingDir),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.lstatSync(invalidSlot).isSymbolicLink(), true, "the foreign entry is preserved");
        assert.equal(fs.readFileSync(foreignTarget, "utf8"), "foreign-data");
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("staging object cardinality counts pathless reservations and tiny untracked directories", async () => {
    const pathlessRoot = tmpDir();
    const pathlessGate = new UploadConcurrencyGate({
        maxStagingObjects: 2,
        maxReservedBytes: 1_000,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 10_000
    });
    const first = await pathlessGate.reserveStaging(pathlessRoot);
    const second = await pathlessGate.reserveStaging(pathlessRoot);
    try {
        await assert.rejects(
            () => pathlessGate.reserveStaging(pathlessRoot),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_object_limit"
        );
        await first.release();
        const retry = await pathlessGate.reserveStaging(pathlessRoot);
        await retry.release();
    } finally {
        await first.release();
        await second.release();
        fs.rmSync(pathlessRoot, { recursive: true, force: true });
    }

    const untrackedRoot = tmpDir();
    for (const name of ["gator-upload-tiny-a", "gator-icon-tiny-b"]) {
        const directory = path.join(untrackedRoot, name);
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, "payload"), "x");
    }
    const untrackedGate = new UploadConcurrencyGate({
        maxStagingObjects: 2,
        maxReservedBytes: 1_000,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 10_000
    });
    try {
        await assert.rejects(
            () => untrackedGate.reserveStaging(untrackedRoot, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_object_limit"
        );
        fs.rmSync(path.join(untrackedRoot, "gator-upload-tiny-a"), { recursive: true });
        const retry = await untrackedGate.reserveStaging(untrackedRoot, 1);
        await retry.release();
    } finally {
        fs.rmSync(untrackedRoot, { recursive: true, force: true });
    }
});

test("an untracked staging directory may vanish after readdir, but other inspection failures fail closed", async () => {
    const disappearingRoot = tmpDir();
    const canonicalRoot = fs.realpathSync(disappearingRoot);
    const disappearingPath = path.join(canonicalRoot, "gator-upload-concurrent-cleanup");
    fs.mkdirSync(disappearingPath);
    fs.writeFileSync(path.join(disappearingPath, "payload"), "x");
    const originalOpendir = fs.promises.opendir.bind(fs.promises);
    let removedAfterSnapshot = false;
    mock.method(fs.promises, "opendir", async (...args: Parameters<typeof fs.promises.opendir>) => {
        const directory = await originalOpendir(...args);
        if (path.resolve(String(args[0])) !== canonicalRoot) return directory;
        const read = directory.read.bind(directory);
        return new Proxy(directory, {
            get(target, property) {
                if (property === "read") {
                    return async () => {
                        const entry = await read();
                        if (!removedAfterSnapshot && entry?.name === path.basename(disappearingPath)) {
                            // The returned snapshot still contains this directory, exactly matching
                            // request cleanup landing before its separate identity inspection.
                            fs.rmSync(disappearingPath, { recursive: true });
                            removedAfterSnapshot = true;
                        }
                        return entry;
                    };
                }
                const value: unknown = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
            }
        });
    });

    const disappearingGate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    let reservation: UploadStagingReservation | undefined;
    try {
        reservation = await disappearingGate.reserveStaging(disappearingRoot, 1);
        assert.equal(removedAfterSnapshot, true, "the deterministic readdir/inspection race was exercised");
    } finally {
        try {
            await reservation?.release();
        } finally {
            mock.restoreAll();
            fs.rmSync(disappearingRoot, { recursive: true, force: true });
        }
    }

    const invalidRoot = tmpDir();
    const invalidPath = path.join(invalidRoot, "gator-upload-invalid-contents");
    fs.mkdirSync(invalidPath);
    fs.writeFileSync(path.join(invalidPath, "one"), "1");
    fs.writeFileSync(path.join(invalidPath, "two"), "2");
    const invalidGate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    try {
        await assert.rejects(
            () => invalidGate.reserveStaging(invalidRoot, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.deepEqual(fs.readdirSync(invalidPath).sort(), ["one", "two"]);
    } finally {
        fs.rmSync(invalidRoot, { recursive: true, force: true });
    }
});

test("staging sweeps are sequential and bounded under high tiny-file cardinality", async () => {
    const stagingDir = tmpDir();
    const old = new Date(Date.now() - 60_000);
    for (let index = 0; index < 8; index += 1) {
        const directory = path.join(stagingDir, `gator-upload-tiny-${index}`);
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, "payload"), "x");
        fs.utimesSync(directory, old, old);
    }
    let activeRemovals = 0;
    let maxActiveRemovals = 0;
    try {
        const result = await sweepOldStagingDirs(
            stagingDir,
            "gator-upload-",
            1,
            undefined,
            async target => {
                activeRemovals += 1;
                maxActiveRemovals = Math.max(maxActiveRemovals, activeRemovals);
                await fs.promises.rm(target, { recursive: true });
                activeRemovals -= 1;
            },
            3
        );
        assert.deepEqual(result, { removed: 3, failed: 0 });
        assert.equal(maxActiveRemovals, 1);
        assert.equal(stagedUploadDirs(stagingDir).length, 5);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("young entries at the front of a sweep cannot starve an older directory", async () => {
    const stagingDir = tmpDir();
    try {
        for (let index = 0; index < 65; index += 1) {
            fs.mkdirSync(path.join(stagingDir, `gator-upload-${String(index).padStart(3, "0")}`));
        }
        const traversalOrder = fs.readdirSync(stagingDir).filter(name => name.startsWith("gator-upload-"));
        assert.equal(traversalOrder.length, 65);
        const now = new Date();
        for (const name of traversalOrder.slice(0, 64)) {
            fs.utimesSync(path.join(stagingDir, name), now, now);
        }
        const staleName = traversalOrder[64]!;
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(path.join(stagingDir, staleName), old, old);

        const result = await sweepOldStagingDirs(stagingDir, "gator-upload-", 1_000, undefined, undefined, 64);
        assert.deepEqual(result, { removed: 1, failed: 0 });
        assert.equal(fs.existsSync(path.join(stagingDir, staleName)), false);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("failed recursive removals still respect the per-sweep attempt limit", async () => {
    const stagingDir = tmpDir();
    const old = new Date(Date.now() - 60_000);
    let removeCalls = 0;
    try {
        for (let index = 0; index < 8; index += 1) {
            const directory = path.join(stagingDir, `gator-upload-failing-${index}`);
            fs.mkdirSync(directory);
            fs.utimesSync(directory, old, old);
        }
        const result = await sweepOldStagingDirs(
            stagingDir,
            "gator-upload-",
            1,
            undefined,
            async () => {
                removeCalls += 1;
                throw new Error("injected removal failure");
            },
            3
        );
        assert.deepEqual(result, { removed: 0, failed: 3 });
        assert.equal(removeCalls, 3);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a hanging statfs probe times out and the same gate accepts the next reservation", async () => {
    const stagingDir = tmpDir();
    let statCalls = 0;
    const hangingGate = new UploadConcurrencyGate({
        minFreeBytes: 0,
        stagingCheckTimeoutMs: 25,
        statDiskAvailableBytes: async () => {
            statCalls += 1;
            // Only the first probe hangs. The next reservation shows its timeout did not leave the gate stuck.
            if (statCalls === 1) return await new Promise<number>(() => {});
            return 10_000;
        }
    });
    try {
        await assert.rejects(
            () => hangingGate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        const recovered = await within(
            "the next reservation on the same gate",
            hangingGate.reserveStaging(stagingDir, 1)
        );
        await recovered.release();
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test(
    "a preexisting staging-root symlink is rejected without touching its canary",
    {
        skip: process.platform === "darwin" ? false : "macOS staging hardening test"
    },
    async () => {
        const parent = tmpDir();
        const target = tmpDir();
        const configuredRoot = path.join(parent, "uploads");
        const canary = path.join(target, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.symlinkSync(target, configuredRoot);
        const gate = new UploadConcurrencyGate({ minFreeBytes: 0 });
        try {
            await assert.rejects(
                () => gate.reserveStaging(configuredRoot, 1),
                (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
            );
            assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
            assert.deepEqual(fs.readdirSync(target), ["canary.txt"]);
        } finally {
            fs.rmSync(parent, { recursive: true, force: true });
            fs.rmSync(target, { recursive: true, force: true });
        }
    }
);

test("an unreadable direct staging tree fails closed instead of counting as zero bytes", async () => {
    const stagingDir = tmpDir();
    const unreadablePath = path.join(stagingDir, "gator-upload-unreadable");
    fs.mkdirSync(unreadablePath);
    fs.writeFileSync(path.join(unreadablePath, "payload"), "charged");
    fs.chmodSync(unreadablePath, 0o000);
    const gate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    try {
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
    } finally {
        fs.chmodSync(unreadablePath, 0o700);
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("accounting rejects nested and symlink contents inside owned staging directories", async () => {
    const stagingDir = tmpDir();
    const canary = path.join(stagingDir, "canary.txt");
    fs.writeFileSync(canary, "outside-owned-tree");
    const nested = path.join(stagingDir, "gator-upload-nested");
    fs.mkdirSync(path.join(nested, "unexpected"), { recursive: true });
    const linked = path.join(stagingDir, "gator-icon-linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(canary, path.join(linked, "payload"));
    const gate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    try {
        await assert.rejects(
            () => gate.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.equal(fs.readFileSync(canary, "utf8"), "outside-owned-tree");
        assert.equal(fs.lstatSync(path.join(linked, "payload")).isSymbolicLink(), true);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the kernel capacity lock excludes contenders within a bounded wait", async () => {
    const stagingDir = tmpDir();
    let releaseStat!: () => void;
    const heldStat = new Promise<void>(resolve => {
        releaseStat = resolve;
    });
    let statStarted!: () => void;
    const started = new Promise<void>(resolve => {
        statStarted = resolve;
    });
    const owner = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => {
            statStarted();
            await heldStat;
            return 1_000;
        },
        capacityLockTimeoutMs: 2_000
    });
    const contender = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000,
        capacityLockTimeoutMs: 100
    });
    const ownerReservation = owner.reserveStaging(stagingDir, 1);
    try {
        await started;
        const contentionStartedAt = Date.now();
        await assert.rejects(
            () => contender.reserveStaging(stagingDir, 1),
            (error: unknown) => error instanceof UploadStagingError && error.type === "staging_check_failed"
        );
        assert.ok(Date.now() - contentionStartedAt < 2_500, "lockf respects the rounded one-second bound");
        releaseStat();
        await (await ownerReservation).release();
    } finally {
        releaseStat();
        await ownerReservation.then(reservation => reservation.release()).catch(() => {});
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the lifecycle sweeper retries a failed rm without another upload and joins on stop", async () => {
    const stagingDir = tmpDir();
    const stalePath = path.join(stagingDir, "gator-upload-retry");
    fs.mkdirSync(stalePath);
    fs.writeFileSync(path.join(stalePath, "payload"), "stale");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(stalePath, old, old);
    let removeCalls = 0;
    const gate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 10,
        intervalMs: 15,
        uploadGate: gate,
        logger,
        removePath: async target => {
            removeCalls += 1;
            if (removeCalls === 1) throw new Error("injected rm failure");
            await fs.promises.rm(target, { recursive: true, force: true });
        }
    });
    try {
        await sweeper.start();
        assert.equal(fs.existsSync(stalePath), true, "the injected first removal fails");
        await waitUntil("background cleanup retry", () => !fs.existsSync(stalePath));
        assert.ok(removeCalls >= 2, "the timer retries without an upload request");

        await sweeper.stop();
        const afterStop = path.join(stagingDir, "gator-upload-after-stop");
        fs.mkdirSync(afterStop);
        fs.utimesSync(afterStop, old, old);
        const callsAtStop = removeCalls;
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(removeCalls, callsAtStop, "stop clears the timer and waits for its in-flight sweep");
        assert.equal(fs.existsSync(afterStop), true);
    } finally {
        await sweeper.stop();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a stray file in an upload folder makes the sweeper Degraded until it is removed", async () => {
    // A second entry in one upload folder (often a Finder .DS_Store) makes the staging check fail
    // closed, so attachment sends may be refused. Health must say so instead of reporting ok.
    const stagingDir = tmpDir();
    const strayFolder = path.join(stagingDir, "gator-upload-6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b");
    fs.mkdirSync(strayFolder);
    fs.writeFileSync(path.join(strayFolder, "photo.jpg"), "jpeg");
    fs.writeFileSync(path.join(strayFolder, ".DS_Store"), "finder");
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(strayFolder, old, old);
    const checkFailedLine =
        "warn:upload staging check failed, so attachment sends may be refused; other services keep running; status=503";
    const cleanupIncompleteLine = "warn:upload staging cleanup incomplete; failed_count=1; retry=pending";

    const composedLogger = new CapturingLogger();
    const attachmentWrites = composeAttachmentWrites({
        stagingDirectory: stagingDir,
        uploadConcurrency: 1,
        uploadTimeoutMs: 60_000,
        logger: composedLogger
    });
    const sweeperLogger = new CapturingLogger();
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 1,
        uploadGate: new UploadConcurrencyGate({ minFreeBytes: 0 }),
        logger: sweeperLogger
    });
    try {
        await attachmentWrites.sweeperService.start();
        assert.deepEqual(await attachmentWrites.sweeperService.health?.(), {
            ok: false,
            detail: "upload staging check failed; attachment sends may be refused until the staging folder is fixed",
            classification: { state: "degraded", requirement: "required" }
        });
        assert.equal(
            assertUploadLogsSafe(composedLogger, [stagingDir, strayFolder]),
            `${checkFailedLine}\n${cleanupIncompleteLine}`,
            "exactly one staging-check warning is logged"
        );
        assert.equal(fs.existsSync(path.join(strayFolder, ".DS_Store")), true, "the fail-closed check deletes nothing");

        await sweeper.runOnce();
        assert.equal(sweeper.uploadsBlocked, true);
        fs.rmSync(path.join(strayFolder, ".DS_Store"));
        await sweeper.runOnce();
        assert.equal(sweeper.uploadsBlocked, false, "removing only the stray entry clears the block");
        assert.equal(
            assertUploadLogsSafe(sweeperLogger, [stagingDir, strayFolder]),
            `${checkFailedLine}\n${cleanupIncompleteLine}\ninfo:upload staging check passed; attachment sends resumed`
        );
    } finally {
        await attachmentWrites.sweeperService.stop?.();
        await sweeper.stop();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a staging path that is a regular file no longer rejects the sweeper start", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.writeFileSync(stagingDir, UPLOAD_PRIVATE_CANARIES.payload);
    const sweeperLogger = new CapturingLogger();
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 1,
        uploadGate: new UploadConcurrencyGate({ minFreeBytes: 0 }),
        logger: sweeperLogger
    });
    try {
        await sweeper.start();
        assert.equal(sweeper.uploadsBlocked, true, "attachment sends may be refused while the path is a file");
        assert.equal(sweeper.isActive(), true, "the 5-minute re-check keeps running");
        assert.equal(
            assertUploadLogsSafe(sweeperLogger, [stagingDir]),
            "warn:upload staging check failed, so attachment sends may be refused; other services keep running; " +
                "code=EEXIST errno=-17"
        );
    } finally {
        await sweeper.stop();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("a fixed staging root turns the sweeper from Degraded back to Healthy and logs that sends resumed", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.writeFileSync(stagingDir, UPLOAD_PRIVATE_CANARIES.payload);
    const composedLogger = new CapturingLogger();
    const attachmentWrites = composeAttachmentWrites({
        stagingDirectory: stagingDir,
        uploadConcurrency: 1,
        uploadTimeoutMs: 60_000,
        logger: composedLogger
    });
    try {
        await attachmentWrites.sweeperService.start();
        assert.deepEqual(await attachmentWrites.sweeperService.health?.(), {
            ok: false,
            detail: "upload staging check failed; attachment sends may be refused until the staging folder is fixed",
            classification: { state: "degraded", requirement: "required" }
        });

        fs.rmSync(stagingDir);
        // Starting the service again sweeps at once instead of waiting for the next 5-minute tick.
        await attachmentWrites.sweeperService.stop?.();
        await attachmentWrites.sweeperService.start();
        assert.deepEqual(await attachmentWrites.sweeperService.health?.(), {
            ok: true,
            detail: "Upload staging cleanup scheduling is active",
            classification: { state: "healthy", requirement: "required" }
        });
        assert.equal(
            assertUploadLogsSafe(composedLogger, [stagingDir]),
            "warn:upload staging check failed, so attachment sends may be refused; other services keep running; " +
                "code=EEXIST errno=-17\n" +
                "info:upload staging check passed; attachment sends resumed"
        );
    } finally {
        await attachmentWrites.sweeperService.stop?.();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("restart reconciliation removes a crashed reservation after its staged path is swept", async () => {
    const stagingDir = tmpDir();
    const crashedGate = new UploadConcurrencyGate({
        maxReservedBytes: 100,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1_000
    });
    const reservation = await crashedGate.reserveStaging(stagingDir, 10);
    const stagedPath = path.join(stagingDir, "gator-upload-crashed-owner");
    fs.mkdirSync(stagedPath);
    fs.writeFileSync(path.join(stagedPath, "payload"), Buffer.alloc(10));
    await reservation.setStagingPath(stagedPath);
    reservation.noteWritten(10);
    await reservation.finish();
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(stagedPath, old, old);

    const restartedGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 10,
        intervalMs: 1_000,
        uploadGate: restartedGate,
        logger
    });
    try {
        await sweeper.runOnce();
        assert.equal(fs.existsSync(stagedPath), false);
        const records = fs.readdirSync(path.join(stagingDir, STAGING_COORDINATION_DIRECTORY));
        assert.equal(
            records.some(name => name.startsWith("reservation-")),
            false
        );
    } finally {
        await sweeper.stop();
        // Deliberately do not call the old in-memory release: this models a dead process.
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SIGKILL reclaims live-receive claims immediately but preserves an explicit deferred handoff", async () => {
    const modes = ["lifecycle-slot", "lifecycle-pathless", "lifecycle-receiving", "lifecycle-deferred"] as const;
    for (const mode of modes) {
        const stagingDir = tmpDir();
        const child = spawnCoordinationFixture(mode, stagingDir);
        let stderr = "";
        child.stderr?.on("data", chunk => {
            stderr += String(chunk);
        });
        try {
            const ready = await within(`${mode} readiness`, waitForFixtureMessage(child, "ready"), 10_000);
            await killFixture(child, () => stderr);
            const recoveredGate = new UploadConcurrencyGate({
                maxConcurrent: 1,
                maxReservedBytes: 10,
                maxStagingObjects: 1,
                minFreeBytes: 0,
                statDiskAvailableBytes: async () => 10_000
            });
            if (mode === "lifecycle-slot") {
                const release = await recoveredGate.tryAcquire(stagingDir);
                assert.ok(release, "a fresh dead-PID slot is reclaimed without waiting for stale age");
                await release();
                continue;
            }
            if (mode === "lifecycle-deferred") {
                await assert.rejects(
                    () => recoveredGate.reserveStaging(stagingDir, 10),
                    (error: unknown) => error instanceof UploadStagingError && error.type === "staging_object_limit"
                );
                assert.ok(ready.stagingPath && fs.existsSync(ready.stagingPath));
                const old = new Date(Date.now() - 60_000);
                fs.utimesSync(ready.stagingPath, old, old);
                await sweepOldStagingDirs(stagingDir, "gator-upload-", 1);
                await recoveredGate.reconcileStaging(stagingDir, 1);
            } else if (mode === "lifecycle-receiving") {
                assert.ok(ready.stagingPath && fs.existsSync(ready.stagingPath));
            }
            const reservation = await recoveredGate.reserveStaging(stagingDir, 10);
            await reservation.release();
            if (ready.stagingPath) {
                assert.equal(fs.existsSync(ready.stagingPath), false, `${mode} path cleanup`);
            }
        } catch (error) {
            // eslint-disable-next-line preserve-caught-error -- This test boundary replaces fixture failures with mode-specific diagnostics.
            throw new Error(
                `${mode}: ${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ""}`
            );
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
});

test("RCS background dispatch reservations enforce both concurrency and encoded-byte budgets", () => {
    assert.equal(DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY, 1);
    assert.equal(
        DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES,
        base64EncodedByteLength(RCS_MEDIA_MAX_BYTES),
        "the default admits one maximum-size relay, not two overlapping payloads"
    );
    const concurrencyGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 32 });
    const releaseConcurrency = concurrencyGate.acquire(4);
    assert.equal(concurrencyGate.active, 1);
    assert.equal(concurrencyGate.reservedEncodedBytes, 4);
    assert.throws(
        () => concurrencyGate.acquire(4),
        (error: unknown) => error instanceof RcsMediaDispatchError && error.type === "rcs_dispatch_busy"
    );
    releaseConcurrency();
    assert.equal(concurrencyGate.active, 0);
    assert.equal(concurrencyGate.reservedEncodedBytes, 0);

    const byteGate = new RcsMediaDispatchGate({ maxConcurrent: 2, maxEncodedBytes: 4 });
    const releaseBytes = byteGate.acquire(base64EncodedByteLength(3));
    assert.throws(
        () => byteGate.acquire(base64EncodedByteLength(1)),
        (error: unknown) => error instanceof RcsMediaDispatchError && error.type === "rcs_dispatch_busy"
    );
    releaseBytes();
    assert.equal(byteGate.active, 0);
    assert.equal(byteGate.reservedEncodedBytes, 0);
});

test("RCS base64 handoff stays process-memory bounded under repeatable real-socket load", async () => {
    const reports = [await runMemoryFixtureProcess(), await runMemoryFixtureProcess()];
    for (const report of reports) {
        assert.equal(report.waves, 4);
        assert.equal(report.controlWaves, 4);
        assert.equal(report.warmupWaves, 2);
        assert.equal(report.mediaCap, 8 * 1024 * 1024);
        assert.ok(report.peakRss >= report.baselineRss);
        assert.equal(report.settledRss.length, 4);
        assert.equal(report.controlSnapshots.length, 4);
        assert.equal(report.warmupSnapshots.length, 2);
        assert.equal(report.fullSnapshots.length, 4);
        assert.equal(report.managedExcessBytes.length, 4);
        assert.ok(
            report.managedGrowth <= report.maxManagedGrowth,
            `late-wave managed growth ${report.managedGrowth} exceeded ${report.maxManagedGrowth}`
        );
        // RSS and maxRSS remain valuable diagnostics, but allocator high-water retention is not a
        // deterministic leak signal. The fixture's matched managed-memory invariant is the gate.
        assert.ok(report.kernelPeakRss >= report.baselineHighWaterRss);
    }
});

test("attachment upload returns a stable retryable 503 when staging free space is below reserve", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 1_024,
        minFreeBytes: 100,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 50
    });
    const app = await buildApp({ transport, stagingDir, uploadGate });
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "a.bin", mime: "application/octet-stream", data: "X" }
            )
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_space_low");
        assert.equal(response.json().error.retryable, true);
        assert.equal(response.headers.connection, "close");
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("attachment upload returns a clear retryable 503 at the staging object cap", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate({
        maxStagingObjects: 1,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 10_000
    });
    const blocker = await uploadGate.reserveStaging(stagingDir);
    const app = await buildApp({ stagingDir, uploadGate });
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "tiny.bin", mime: "application/octet-stream", data: "x" }
            )
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_object_limit");
        assert.equal(response.json().error.retryable, true);
    } finally {
        await blocker.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("an ENOSPC file-write race returns retryable 503 and releases path, bytes, and slot", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 1_024,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const app = await buildApp({
        stagingDir,
        uploadGate,
        stageFile: async (source, _filePath, reservation) => {
            await reservation.prepareWrite(1);
            const error = new Error("injected disk full") as NodeJS.ErrnoException;
            error.code = "ENOSPC";
            source.destroy(error);
            throw error;
        }
    });
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "disk-full.bin", mime: "application/octet-stream", data: "X" }
            )
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_space_low");
        assert.equal(response.json().error.retryable, true);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);

        const slot = await uploadGate.tryAcquire(stagingDir);
        assert.ok(slot, "the failed write releases its global upload slot");
        await slot();
        const reservation = await uploadGate.reserveStaging(stagingDir, 1);
        await reservation.release();
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("iMessage upload: streams to the staging dir, sends BY PATH, and defers cleanup for imagent", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate();
    const app = await buildApp({ transport, stagingDir, uploadGate, narrowIMessageFixture: true });
    try {
        const res = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "tmp-1" }, SMALL_PNG)
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.guid, "GUID-1");

        const data = transport.lastRequest?.data as Record<string, unknown>;
        assert.equal(transport.lastRequest?.action, "send-attachment");
        assert.equal(data.chatGuid, "iMessage;-;+1555");
        assert.deepEqual(Object.keys(data).sort(), ["chatGuid", "filePath"]);
        // Sent by path, and the path lives inside the sandbox-readable staging dir.
        const sentPath = String(data.filePath);
        assert.ok(
            sentPath.startsWith(`${fs.realpathSync(stagingDir)}${path.sep}`),
            `helper path ${sentPath} is inside the staging dir`
        );
        // Deferred cleanup: imagent uploads the file to MMCS AFTER we respond, so it must still exist.
        assert.deepEqual(fs.readFileSync(sentPath), SMALL_PNG);
        assert.equal(uploadGate.reservedBytes, SMALL_PNG.byteLength);

        // The shared gate holds those bytes until the same callback used by the age-based sweeper
        // confirms that cleanup really happened.
        const stagedDir = path.dirname(sentPath);
        fs.rmSync(stagedDir, { recursive: true, force: true });
        await uploadGate.noteStagingPathCleaned(stagedDir);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
    }
});

test("narrow iMessage image upload gates dispatch and replays one acknowledged send", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const chatGuid = "any;-;+15551234567";
    const body = imageUploadBody({ chatGuid, tempGuid: "image-attempt" }, SMALL_PNG);
    const off = await buildApp({ stagingDir, transport, narrowIMessageFixture: false });
    try {
        const unavailable = await off.inject({ method: "POST", url: URL_, headers: uploadHeaders(), payload: body });
        assert.equal(unavailable.statusCode, 503);
        assert.equal(unavailable.json().error.type, "imessage_attachment_unavailable");
        assert.equal(transport.sends, 0);
    } finally {
        await off.close();
    }

    let stageMaxBytes: number | undefined;
    const app = await buildApp({
        stagingDir,
        transport,
        narrowAttachmentUploader: new HelperIMessageAttachmentUploader(transport, stagingDir),
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        idempotency: new IdempotencyCache<SendResult>(),
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            stageMaxBytes = maxFileBytes;
            return stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
        }
    });
    const send = (payload: Buffer) => app.inject({ method: "POST", url: URL_, headers: uploadHeaders(), payload });
    try {
        const first = await send(body);
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.json().data, { guid: "GUID-1", viaPrivateApi: true });
        assert.equal(stageMaxBytes, IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES);
        assert.equal(transport.sends, 1);
        assert.equal(transport.lastRequest?.action, "send-attachment");
        assert.equal(transport.lastRequest?.data?.["chatGuid"], chatGuid);
        assert.deepEqual(Object.keys(transport.lastRequest?.data ?? {}).sort(), ["chatGuid", "filePath"]);
        assert.equal((await send(body)).statusCode, 200);
        assert.equal(transport.sends, 1, "same-key replay must not send another image");

        transport.response = { error: "attachment dispatch outcome unknown" };
        const uncertain = imageUploadBody({ chatGuid, tempGuid: "image-uncertain" }, SMALL_PNG);
        assert.equal((await send(uncertain)).statusCode, 500);
        assert.equal(transport.sends, 2);
        assert.equal((await send(uncertain)).statusCode, 500);
        assert.equal(transport.sends, 2, "an uncertain send retains its same-key tombstone");

        const unsupportedForms: Array<Record<string, string>> = [
            { chatGuid, tempGuid: "unsupported-text", text: "" },
            { chatGuid, tempGuid: "unsupported-subject", subject: "" },
            { chatGuid, tempGuid: "unsupported-reply", selectedMessageGuid: "" },
            { chatGuid, tempGuid: "unsupported-generation", clientAttemptGeneration: "1" },
            { chatGuid }
        ];
        for (const fields of unsupportedForms) {
            assert.equal((await send(imageUploadBody(fields, SMALL_PNG))).statusCode, 400);
        }
        assert.equal(
            (await send(imageUploadBody({ chatGuid, tempGuid: "audio" }, SMALL_PNG, "audio.m4a", "audio/mp4")))
                .statusCode,
            400
        );
        assert.equal(
            (await send(imageUploadBody({ chatGuid, tempGuid: "fake-image" }, Buffer.from("not an image")))).statusCode,
            400
        );
        assert.equal(
            (await send(imageUploadBody({ chatGuid, tempGuid: "mismatched-name", name: "other.png" }, SMALL_PNG)))
                .statusCode,
            400,
            "the helper cannot honor a display-name override that differs from the uploaded filename"
        );
        assert.equal(
            (await send(imageUploadBody({ chatGuid: "any;-;+15550000000", tempGuid: "missing-chat" }, SMALL_PNG)))
                .statusCode,
            404
        );
        assert.equal(transport.sends, 2, "rejected forms never reach the helper");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("iMessage PDF upload stays off until explicitly enabled and rejects mismatched types before dispatch", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const chatGuid = "iMessage;-;+1555";
    let allowPdf = false;
    const app = await buildApp({ stagingDir, transport, allowNarrowIMessagePdf: () => allowPdf });
    const send = (key: string, bytes: Buffer, name = "document.pdf", mime = "application/pdf", fieldName?: string) =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody(
                { chatGuid, tempGuid: key, ...(fieldName === undefined ? {} : { name: fieldName }) },
                bytes,
                name,
                mime
            )
        });
    try {
        const disabled = await send("pdf-disabled", SMALL_PDF);
        assert.equal(disabled.statusCode, 400);
        assert.equal(disabled.json().error.type, "imessage_attachment_type_unsupported");
        assert.equal(transport.sends, 0);

        allowPdf = true;
        for (const [key, bytes, name, mime, fieldName] of [
            ["pdf-wrong-extension", SMALL_PDF, "document.txt", "application/pdf"],
            ["pdf-wrong-mime", SMALL_PDF, "document.pdf", "application/octet-stream"],
            ["pdf-image-spoof", SMALL_PNG, "document.pdf", "application/pdf"],
            ["pdf-truncated-header", Buffer.from("%PDF-1"), "document.pdf", "application/pdf"],
            ["pdf-name-mismatch", SMALL_PDF, "document.pdf", "application/pdf", "different.pdf"]
        ] as const) {
            const rejected = await send(key, bytes, name, mime, fieldName);
            assert.equal(rejected.statusCode, 400, key);
            assert.equal(rejected.json().error.type, "imessage_attachment_type_unsupported", key);
        }
        assert.equal(transport.sends, 0, "invalid PDFs never reach the helper");

        const accepted = await send("pdf-accepted", SMALL_PDF);
        assert.equal(accepted.statusCode, 200);
        assert.equal(transport.sends, 1);
        const sentPath = String(transport.lastRequest?.data?.["filePath"]);
        assert.equal(path.basename(sentPath), "document.pdf");
        assert.deepEqual(fs.readFileSync(sentPath), SMALL_PDF);
        assert.equal((await send("pdf-accepted", SMALL_PDF)).statusCode, 200);
        assert.equal(transport.sends, 1, "same-key replay must not dispatch PDF twice");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("iMessage voice upload has an independent gate, fixed audio flag, and uncertain-outcome tombstone", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const chatGuid = "iMessage;-;+1555";
    let stagedMaxBytes: number | undefined;
    const options: BuildOpts = {
        stagingDir,
        transport,
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        idempotency: new IdempotencyCache<SendResult>(),
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            stagedMaxBytes = maxFileBytes;
            return stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
        }
    };
    const body = (fields: Record<string, string>, bytes = SMALL_M4A, name = "note.m4a", mime = "audio/mp4") =>
        imageUploadBody({ chatGuid, uploadKind: "imessage_voice", ...fields }, bytes, name, mime);
    const send = (app: FastifyInstance, payload: Buffer) =>
        app.inject({ method: "POST", url: URL_, headers: uploadHeaders(), payload });
    const off = await buildApp(options);
    try {
        const disabled = await send(off, body({ tempGuid: "voice-disabled" }));
        assert.equal(disabled.statusCode, 503);
        assert.equal(disabled.json().error.type, "imessage_voice_unavailable");
        assert.equal(transport.sends, 0);
    } finally {
        await off.close();
    }
    const app = await buildApp({
        ...options,
        narrowVoiceUploader: new HelperIMessageVoiceUploader(transport, stagingDir)
    });
    try {
        const first = await send(app, body({ tempGuid: "voice-first" }));
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.json().data, { guid: "GUID-1", viaPrivateApi: true });
        assert.equal(stagedMaxBytes, IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES);
        assert.deepEqual(transport.lastRequest, {
            action: "send-attachment",
            data: {
                chatGuid,
                filePath: transport.lastRequest?.data?.["filePath"],
                isAudioMessage: true
            }
        });
        assert.equal(path.basename(String(transport.lastRequest?.data?.["filePath"])), "note.m4a");
        assert.equal((await send(app, body({ tempGuid: "voice-first" }))).statusCode, 200);
        assert.equal(transport.sends, 1, "voice replay must not dispatch twice");
        const changedKind = await send(
            app,
            imageUploadBody({ chatGuid, tempGuid: "voice-first" }, SMALL_PNG)
        );
        assert.equal(changedKind.statusCode, 409, "a voice retry key cannot be reused for an image");

        for (const [key, fields, bytes, name, mime] of [
            ["caption", { text: "hello" }, SMALL_M4A, "note.m4a", "audio/mp4"],
            ["reply", { selectedMessageGuid: "reply" }, SMALL_M4A, "note.m4a", "audio/mp4"],
            ["subject", { subject: "hello" }, SMALL_M4A, "note.m4a", "audio/mp4"],
            ["wrong-extension", {}, SMALL_M4A, "note.mp4", "audio/mp4"],
            ["wrong-mime", {}, SMALL_M4A, "note.m4a", "audio/aac"],
            ["wrong-bytes", {}, SMALL_PNG, "note.m4a", "audio/mp4"],
            ["wrong-name", { name: "different.m4a" }, SMALL_M4A, "note.m4a", "audio/mp4"]
        ] as const) {
            const rejected = await send(app, body({ tempGuid: `voice-${key}`, ...fields }, bytes, name, mime));
            assert.equal(rejected.statusCode, 400, key);
        }
        for (const invalidChat of ["any;+;group", "RCS;-;+1555", "iMessage;-;+1666"]) {
            const rejected = await send(
                app,
                imageUploadBody(
                    { chatGuid: invalidChat, uploadKind: "imessage_voice", tempGuid: invalidChat },
                    SMALL_M4A,
                    "note.m4a",
                    "audio/mp4"
                )
            );
            assert.ok([400, 404].includes(rejected.statusCode), invalidChat);
        }
        const ordinaryBody = imageUploadBody({ chatGuid, tempGuid: "late-voice-mode" }, SMALL_M4A, "note.m4a", "audio/mp4");
        const closing = Buffer.from(`--${BOUNDARY}--\r\n`);
        const lateMode = Buffer.concat([
            ordinaryBody.subarray(0, -closing.length),
            Buffer.from(
                `--${BOUNDARY}\r\nContent-Disposition: form-data; name="uploadKind"\r\n\r\nimessage_voice\r\n--${BOUNDARY}--\r\n`
            )
        ]);
        const lateModeResponse = await send(app, lateMode);
        assert.equal(lateModeResponse.statusCode, 400, "voice mode must precede the file");
        assert.equal(lateModeResponse.json().error.type, "imessage_attachment_fields_unsupported");
        assert.equal(transport.sends, 1, "invalid voice requests never reach the helper");

        transport.response = { error: "voice handoff outcome unknown" };
        const uncertain = body({ tempGuid: "voice-uncertain" });
        assert.equal((await send(app, uncertain)).statusCode, 500);
        assert.equal(transport.sends, 2);
        const uncertainPath = String(transport.lastRequest?.data?.["filePath"]);
        assert.equal(fs.existsSync(uncertainPath), true, "an uncertain helper handoff retains its staged file");
        assert.equal((await send(app, uncertain)).statusCode, 500);
        assert.equal(transport.sends, 2, "uncertain voice handoff retains its same-key tombstone");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("iMessage attachment caption is separately gated, bounded, and part of the one-send replay identity", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const chatGuid = "iMessage;-;+1555";
    let allowCaption = false;
    const app = await buildApp({
        stagingDir,
        transport,
        narrowAttachmentUploader: new HelperIMessageAttachmentUploader(transport, stagingDir, true),
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        idempotency: new IdempotencyCache<SendResult>(),
        allowNarrowIMessageCaption: () => allowCaption,
        allowNarrowIMessagePdf: () => true
    });
    const send = (key: string, text: string, bytes = SMALL_PNG, name = "photo.png", mime = "image/png") =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid, tempGuid: key, text }, bytes, name, mime)
        });
    try {
        const disabled = await send("caption-disabled", "hello");
        assert.equal(disabled.statusCode, 400);
        assert.equal(disabled.json().error.type, "imessage_attachment_caption_unavailable");
        assert.equal(transport.sends, 0);

        allowCaption = true;
        const caption = "  Look at this ✓  ";
        const first = await send("caption-image", caption);
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.json().data, { guid: "GUID-1", viaPrivateApi: true });
        assert.deepEqual(transport.lastRequest?.data?.["message"], caption, "the helper receives the exact caption");
        assert.deepEqual(Object.keys(transport.lastRequest?.data ?? {}).sort(), ["chatGuid", "filePath", "message"]);
        assert.equal(transport.sends, 1, "text and image use one helper command");

        const replay = await send("caption-image", caption);
        assert.equal(replay.statusCode, 200);
        assert.deepEqual(replay.json().data, first.json().data);
        assert.equal(transport.sends, 1, "same-key, same-caption replay does not send twice");

        const changed = await send("caption-image", "a different caption");
        assert.equal(changed.statusCode, 409);
        assert.equal(changed.json().error.type, "idempotency_key_reused");
        assert.equal(transport.sends, 1, "changed caption cannot reuse the first send identity");

        const pdf = await send("caption-pdf", "PDF caption", SMALL_PDF, "document.pdf", "application/pdf");
        assert.equal(pdf.statusCode, 200);
        assert.equal(transport.lastRequest?.data?.["message"], "PDF caption");
        assert.equal(transport.sends, 2);

        const blank = await send("caption-blank", "  \t  ");
        assert.equal(blank.statusCode, 400);
        assert.equal(transport.sends, 2);
        const overLimit = await send("caption-too-large", "é".repeat(ATTACHMENT_TEXT_MAX_UTF8_BYTES / 2 + 1));
        assert.equal(overLimit.statusCode, 400);
        assert.equal(transport.sends, 2, "invalid caption bytes never reach the helper");
        const withSubject = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody(
                { chatGuid, tempGuid: "caption-subject", text: "caption", subject: "legacy" },
                SMALL_PNG
            )
        });
        assert.equal(withSubject.statusCode, 400);
        assert.equal(transport.sends, 2, "caption cannot reopen the legacy subject command");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("iMessage deferred cleanup age starts at successful helper handoff", async () => {
    const stagingDir = tmpDir();
    const transport = new BlockingTransport();
    const uploadGate = new UploadConcurrencyGate();
    const beforeDispatch = new Date(Date.now() - 120_000);
    const app = await buildApp({
        transport,
        stagingDir,
        uploadGate,
        narrowIMessageFixture: true,
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            const staged = await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
            fs.utimesSync(path.dirname(filePath), beforeDispatch, beforeDispatch);
            return staged;
        }
    });
    try {
        const responsePromise = app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "tmp-handoff-age" }, SMALL_PNG)
        });
        await within("helper dispatch to begin", transport.started);

        const sentPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        const stagedDir = path.dirname(sentPath);
        assert.ok(
            fs.statSync(stagedDir).mtimeMs > beforeDispatch.getTime() + 60_000,
            "the pre-handoff touch protects a helper call interrupted by a daemon crash"
        );
        const beforeHandoff = new Date(Date.now() - 60_000);
        fs.utimesSync(stagedDir, beforeHandoff, beforeHandoff);

        transport.release();
        assert.equal((await responsePromise).statusCode, 200);
        assert.ok(
            fs.statSync(stagedDir).mtimeMs > beforeHandoff.getTime() + 30_000,
            "successful handoff refreshes the directory timestamp"
        );

        const onRemoved = async (removedPath: string): Promise<void> =>
            await uploadGate.noteStagingPathCleaned(removedPath);
        await sweepOldStagingDirs(stagingDir, "gator-upload-", 30_000, onRemoved);
        assert.ok(fs.existsSync(stagedDir), "a newly handed-off attachment survives the age sweep");
        assert.equal(uploadGate.reservedBytes, SMALL_PNG.byteLength);

        fs.utimesSync(stagedDir, beforeHandoff, beforeHandoff);
        await sweepOldStagingDirs(stagingDir, "gator-upload-", 30_000, onRemoved);
        assert.equal(fs.existsSync(stagedDir), false, "the same attachment is removed after its handoff age expires");
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        transport.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a path-traversal filename is flattened to its basename before staging", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const app = await buildApp({ transport, stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody(
                { chatGuid: "iMessage;-;+1555", tempGuid: "traversal" },
                SMALL_PNG,
                "../../evil.png"
            )
        });
        assert.equal(res.statusCode, 200);
        const sentPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.ok(
            sentPath.startsWith(`${fs.realpathSync(stagingDir)}${path.sep}`),
            "file did not escape the staging dir"
        );
        assert.equal(path.basename(sentPath), "evil.png");
    } finally {
        await app.close();
    }
});

test("stageUploadFile reports a descriptor close failure without an uncaught stream error", async () => {
    const stagingDir = fs.realpathSync(tmpDir());
    const filePath = path.join(stagingDir, "close-failure.bin");
    const simultaneousPath = path.join(stagingDir, "parser-and-close-failure.bin");
    let writtenBytes = 0;
    const reservation: UploadStagingReservation = {
        get reservedBytes() {
            return 1_024;
        },
        get writtenBytes() {
            return writtenBytes;
        },
        get deferred() {
            return false;
        },
        async prepareWrite() {},
        noteWritten(byteLength: number) {
            writtenBytes += byteLength;
        },
        async setStagingPath() {},
        async markDeferred() {},
        async finish() {},
        async release() {}
    };
    const originalOpen = fs.promises.open.bind(fs.promises);
    mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await originalOpen(...args);
        if ([filePath, simultaneousPath].includes(path.resolve(String(args[0])))) {
            const realClose = handle.close.bind(handle);
            mock.method(handle, "close", async () => {
                await realClose();
                throw new Error("CLOSE_FAIL");
            });
        }
        return handle;
    });
    try {
        await assert.rejects(
            () =>
                stageUploadFile(
                    Readable.from([Buffer.from("payload")]),
                    filePath,
                    reservation,
                    new AbortController().signal
                ),
            /CLOSE_FAIL/
        );
        await assert.rejects(
            () =>
                stageUploadFile(
                    Readable.from([Buffer.from("payload")]),
                    simultaneousPath,
                    reservation,
                    new AbortController().signal,
                    undefined,
                    Promise.reject(new Error("PARSER_FAIL"))
                ),
            /PARSER_FAIL/
        );
    } finally {
        mock.restoreAll();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test(
    "staging file creation never follows or overwrites a preexisting final symlink",
    {
        skip: process.platform === "darwin" ? false : "macOS staging hardening test"
    },
    async () => {
        const stagingDir = tmpDir();
        const canaryDir = tmpDir();
        const canary = path.join(canaryDir, "canary.txt");
        fs.writeFileSync(canary, "do-not-overwrite");
        const transport = new FakeTransport();
        const app = await buildApp({
            transport,
            stagingDir,
            stageFile: async (source, filePath, reservation, signal, maxFileBytes) => {
                fs.symlinkSync(canary, filePath);
                return await stageUploadFile(source, filePath, reservation, signal, maxFileBytes);
            }
        });
        try {
            const response = await app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: "iMessage;-;+1555" },
                    { name: "payload.bin", mime: "application/octet-stream", data: "REPLACEMENT" }
                )
            });
            assert.equal(response.statusCode, 503);
            assert.equal(response.json().error.type, "staging_check_failed");
            assert.equal(fs.readFileSync(canary, "utf8"), "do-not-overwrite");
            assert.equal(transport.sends, 0);
        } finally {
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
            fs.rmSync(canaryDir, { recursive: true, force: true });
        }
    }
);

test("an extra file in the upload's own folder before the helper call answers 503 and sends nothing", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const routeLogger = new CapturingLogger();
    const uploadGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    let strayPath: string | undefined;
    const app = await buildApp({
        transport,
        stagingDir,
        routeLogger,
        uploadGate,
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            const staged = await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
            // Plant one Finder .DS_Store beside the first upload's photo, after the photo is written.
            if (!strayPath) {
                strayPath = path.join(path.dirname(filePath), ".DS_Store");
                fs.writeFileSync(strayPath, "finder");
            }
            return staged;
        }
    });
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "stray-own-folder" }, SMALL_PNG)
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_check_failed");
        assert.equal(response.json().error.retryable, true);
        assert.equal(transport.sends, 0, "the helper never sees a folder with an extra file");
        assert.ok(strayPath);
        assert.equal(fs.readFileSync(strayPath, "utf8"), "finder", "the extra file is left untouched");
        assert.equal(stagedUploadDirs(stagingDir).length, 1, "the folder is kept for the age-based sweep");
        assert.equal(uploadGate.reservedBytes, 0);
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir]),
            "warn:attachment staging cleanup identity check failed; details=omitted\n" +
                "warn:attachment staging cleanup failed; reservation=retained; details=omitted"
        );
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test(
    "RCS secure descriptor validation rejects a final-file symlink replacement without reading it",
    {
        skip: process.platform === "darwin" ? false : "macOS staging hardening test"
    },
    async () => {
        const stagingDir = tmpDir();
        const canaryDir = tmpDir();
        const canary = path.join(canaryDir, "secret.txt");
        fs.writeFileSync(canary, "never-read-as-media");
        const { impl, calls } = stubSidecarFetch({ ok: true, body: { status: "SUCCESS", tmpID: "t", type: "RCS" } });
        const app = await buildApp({
            rcs: { fetchImpl: impl },
            stagingDir,
            stageFile: async (source, filePath, reservation, signal, maxFileBytes) => {
                const staged = await stageUploadFile(source, filePath, reservation, signal, maxFileBytes);
                fs.unlinkSync(filePath);
                fs.symlinkSync(canary, filePath);
                return staged;
            }
        });
        try {
            const response = await app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID },
                    { name: "payload.bin", mime: "application/octet-stream", data: "MEDIA" }
                )
            });
            assert.equal(response.statusCode, 500);
            assert.equal(calls.length, 0);
            assert.equal(fs.readFileSync(canary, "utf8"), "never-read-as-media");
        } finally {
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
            fs.rmSync(canaryDir, { recursive: true, force: true });
        }
    }
);

test("upload concurrency is bounded and the shared slot is released after success", async () => {
    const stagingDir = tmpDir();
    const transport = new BlockingTransport();
    const app = await buildApp({ transport, stagingDir, uploadGate: new UploadConcurrencyGate(1) });
    let attempt = 0;
    const send = () =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: `slot-${++attempt}` }, SMALL_PNG)
        });
    try {
        const firstPromise = send();
        await within("first upload dispatch", transport.started);

        const busy = await send();
        assert.equal(busy.statusCode, 503);
        assert.equal(busy.json().error.type, "upload_busy");
        assert.equal(busy.json().error.retryable, true);
        assert.equal(transport.sends, 1, "the rejected upload never reaches dispatch");

        transport.release();
        assert.equal((await firstPromise).statusCode, 200);
        assert.equal((await send()).statusCode, 200, "a completed upload returns its gate slot");
    } finally {
        transport.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a failed dispatch removes its staged file and does not leak the upload slot", async () => {
    const stagingDir = tmpDir();
    const transport = new FailOnceTransport();
    const uploadGate = new UploadConcurrencyGate(1);
    const app = await buildApp({ transport, stagingDir, uploadGate });
    let attempt = 0;
    const send = () =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: `pre-dispatch-${++attempt}` }, SMALL_PNG)
        });
    try {
        const failed = await send();
        assert.equal(failed.statusCode, 500);
        assertGenericUploadFailure(failed.json());
        assert.deepEqual(
            stagedUploadDirs(stagingDir),
            [],
            "the error response is not observable until its staged directory is removed"
        );
        assert.equal(uploadGate.reservedBytes, 0, "the failed request releases its byte reservation after cleanup");

        assert.equal((await send()).statusCode, 200, "an immediate retry sees the released gate slot");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a streamed iMessage upload retains an unknown outcome and its helper-visible path", async () => {
    const stagingDir = tmpDir();
    const transport = new UnknownOutcomeTransport();
    const uploadGate = new UploadConcurrencyGate();
    const app = await buildApp({
        transport,
        stagingDir,
        uploadGate,
        narrowIMessageFixture: true,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const send = () =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "unknown-upload" }, SMALL_PNG)
        });
    try {
        assert.equal((await send()).statusCode, 500);
        assert.equal(transport.sends, 1);
        assert.equal(stagedUploadDirs(stagingDir).length, 1, "the helper may still need the original path");
        assert.equal(
            uploadGate.reservedBytes,
            SMALL_PNG.byteLength,
            "the preserved path remains charged to the staging quota"
        );

        assert.equal((await send()).statusCode, 500);
        assert.equal(transport.sends, 1, "the same tempGuid replays the retained failure without dispatch");
        assert.equal(stagedUploadDirs(stagingDir).length, 1, "the retry cleans only its unused fresh staging path");
        assert.equal(uploadGate.reservedBytes, SMALL_PNG.byteLength);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("idempotency outcome-unknown subclasses cannot mutate the public 500 contract", async () => {
    class HostileOutcomeUnknownError extends IdempotencyOutcomeUnknownError {
        constructor() {
            super(hostileUploadError("EIO", "private idempotency cause"));
            Object.defineProperties(this, {
                type: {
                    value: UPLOAD_PRIVATE_CANARIES.token,
                    configurable: true,
                    enumerable: true
                },
                retryable: { value: true, configurable: true, enumerable: true },
                message: {
                    value:
                        `${UPLOAD_PRIVATE_CANARIES.errorMessage} ` +
                        `${UPLOAD_PRIVATE_CANARIES.errorPath} ${UPLOAD_PRIVATE_CANARIES.sql}`,
                    configurable: true,
                    enumerable: false
                }
            });
            Object.assign(this, {
                path: UPLOAD_PRIVATE_CANARIES.errorPath,
                sql: UPLOAD_PRIVATE_CANARIES.sql,
                body: UPLOAD_PRIVATE_CANARIES.responseBody
            });
        }
    }

    class HostileOutcomeCache extends IdempotencyCache<SendResult> {
        override run(
            _key: string,
            _fingerprint: string,
            _work: (lease: IdempotencyLease) => Promise<SendResult>
        ): Promise<SendResult> {
            return Promise.reject(new HostileOutcomeUnknownError());
        }
    }

    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const routeLogger = new CapturingLogger();
    const idempotency = new HostileOutcomeCache();
    const app = await buildApp({
        transport,
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password,
        idempotency
    });

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload: imageUploadBody(
                { chatGuid: UPLOAD_PRIVATE_CANARIES.chatGuid, tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid },
                SMALL_PNG
            )
        });
        assert.equal(response.statusCode, 500);
        assert.deepEqual(response.json(), {
            status: 500,
            message: "Server Error",
            error: {
                type: "idempotency_outcome_unknown",
                retryable: false,
                message: "the original send outcome is unknown; the same idempotency key was not dispatched again"
            }
        });
        const serialized = response.body;
        for (const canary of Object.values(UPLOAD_PRIVATE_CANARIES)) {
            assert.equal(serialized.includes(canary), false, `public outcome reflected private canary: ${canary}`);
        }
        assert.equal(transport.sends, 0, "the retained idempotency outcome prevents dispatch");
        assert.deepEqual(stagedUploadDirs(stagingDir), [], "the unused staged file is still cleaned up");
        assert.deepEqual(routeLogger.calls, [], "the intentional domain 500 is not logged as an unexpected error");
    } finally {
        await app.close();
        idempotency.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

/**
 * One stalled multipart upload with the given deadline. Returns false when the deadline ran out
 * before the route started staging the file; otherwise checks the timeout cleanup and returns true.
 */
async function stalledUploadTimesOut(uploadTimeoutMs: number): Promise<boolean> {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate(1);
    const routeLogger = new CapturingLogger();
    let stagingStarted = false;
    let foldersWhenStaging = 0;
    const app = await buildApp({
        transport,
        stagingDir,
        uploadGate,
        routeLogger,
        uploadTimeoutMs,
        // The route calls this right after it creates the staging folder.
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            stagingStarted = true;
            foldersWhenStaging = stagedUploadDirs(stagingDir).length;
            return await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
        }
    });
    let partial: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        partial = startPartialUpload(
            app,
            partialMultipartBody(
                {
                    chatGuid: UPLOAD_PRIVATE_CANARIES.chatGuid,
                    tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid,
                    subject: UPLOAD_PRIVATE_CANARIES.subject
                },
                {
                    name: UPLOAD_PRIVATE_CANARIES.filename,
                    mime: "application/octet-stream",
                    data: UPLOAD_PRIVATE_CANARIES.payload
                }
            )
        );

        const outcome = await within("the upload timeout response", partial.outcome, uploadTimeoutMs + 10_000);
        if (!stagingStarted) {
            // A busy machine used up the deadline before staging began; the caller tries again.
            // Only that timeout may lead to a retry, so any other reply still fails here.
            assert.equal(outcome.statusCode, 503, "an unstaged try can only end by timing out");
            assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "upload_timeout");
            return false;
        }
        assert.equal(foldersWhenStaging, 1, "the partial file was staged in one folder before its deadline");
        assert.equal(outcome.error, undefined);
        assert.equal(outcome.statusCode, 503);
        assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "upload_timeout");
        assert.equal(transport.sends, 0);
        assert.deepEqual(
            stagedUploadDirs(stagingDir),
            [],
            "the timeout response is not observable until its partial staging data is removed"
        );
        assert.equal(uploadGate.reservedBytes, 0);
        assert.equal(assertUploadLogsSafe(routeLogger, [stagingDir]), "warn:attachment upload timed out");

        // Do not reuse this try's deliberately short body deadline for a second full request:
        // under parallel suite load, that valid retry can time out on its own and falsely look like
        // a leaked slot. Acquiring the shared gate directly proves the timeout response was not
        // observable until the route returned its cross-process slot.
        const release = await uploadGate.tryAcquire(stagingDir);
        assert.ok(release, "the timeout path returns its gate slot");
        await release();
        return true;
    } finally {
        partial?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
}

test("a stalled multipart body times out, removes its partial file, and releases its slot", async () => {
    // Normally the fast 100 ms try is enough. A try that staged nothing is repeated once
    // with a 5 s deadline so the cleanup checks still run.
    const checked = (await stalledUploadTimesOut(100)) || (await stalledUploadTimesOut(5_000));
    assert.ok(checked, "the partial file was never staged before the upload deadline");
});

test("a client-aborted upload removes its partial file and does not leak the upload slot", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate(1);
    const routeLogger = new CapturingLogger();
    const app = await buildApp({
        transport,
        stagingDir,
        uploadGate,
        routeLogger,
        uploadTimeoutMs: 5_000
    });
    let rawAbortedEvents = 0;
    let rawIncompleteCloseEvents = 0;
    app.server.prependListener("request", (rawRequest: IncomingMessage) => {
        rawRequest.once("aborted", () => {
            rawAbortedEvents += 1;
        });
        rawRequest.once("close", () => {
            if (!rawRequest.complete) rawIncompleteCloseEvents += 1;
        });
    });
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const partial = startPartialUpload(
            app,
            partialMultipartBody(
                {
                    chatGuid: UPLOAD_PRIVATE_CANARIES.chatGuid,
                    tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid,
                    subject: UPLOAD_PRIVATE_CANARIES.subject
                },
                {
                    name: UPLOAD_PRIVATE_CANARIES.filename,
                    mime: "application/octet-stream",
                    data: UPLOAD_PRIVATE_CANARIES.payload
                }
            )
        );
        await waitUntil("the partial file to be staged", () => stagedUploadDirs(stagingDir).length === 1);
        partial.request.destroy(hostileUploadError("ECONNRESET", "intentional client abort"));
        const outcome = await within("the client request to abort", partial.outcome);
        assert.match(outcome.error?.message ?? "", new RegExp(UPLOAD_PRIVATE_CANARIES.errorMessage));
        try {
            await waitUntil(
                "aborted upload cleanup",
                () => stagedUploadDirs(stagingDir).length === 0 && uploadGate.reservedBytes === 0,
                5_000
            );
        } catch (error) {
            const ledger = path.join(stagingDir, STAGING_COORDINATION_DIRECTORY);
            const records = fs.existsSync(ledger) ? fs.readdirSync(ledger) : [];
            // eslint-disable-next-line preserve-caught-error -- This test boundary replaces timeout failures with cleanup diagnostics.
            throw new Error(
                `${error instanceof Error ? error.message : String(error)}; ` +
                    `staged=${JSON.stringify(stagedUploadDirs(stagingDir))} ` +
                    `reserved=${uploadGate.reservedBytes} records=${JSON.stringify(records)} ` +
                    `rawAborted=${rawAbortedEvents} rawIncompleteClose=${rawIncompleteCloseEvents}`
            );
        }
        assert.equal(rawAbortedEvents, 1, "the server observes the request aborted event");
        assert.equal(rawIncompleteCloseEvents, 1, "the server observes the incomplete request closing");
        assert.equal(transport.sends, 0);
        assert.equal(uploadGate.reservedBytes, 0);
        assert.equal(assertUploadLogsSafe(routeLogger, [stagingDir]), "warn:attachment upload aborted by the client");

        const next = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "after-client-abort" }, SMALL_PNG)
        });
        assert.equal(next.statusCode, 200, "the client-abort path returns its gate slot");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS upload (no tempGuid) relays base64 and returns BBD's logical correlation id", async () => {
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" }
    });
    const uploadGate = new UploadConcurrencyGate();
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir(), uploadGate });
    try {
        const res = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPGBYTES" }
            )
        });
        assert.equal(res.statusCode, 200);
        const correlation = parseRcsAttemptCorrelation(calls[0]?.body.tmpID);
        assert.ok(correlation?.attemptGuid);
        assert.equal(res.json().data.guid, correlation.tempGuid);
        assert.equal(res.json().data.viaPrivateApi, false);
        assert.equal(calls.length, 1);
        assert.match(calls[0]!.url, /\/send-media$/);
        assert.equal(calls[0]!.body.conversationID, "conv-1");
        assert.equal(calls[0]!.body.fileName, "pic.jpg");
        assert.equal(calls[0]!.body.mimeType, "image/jpeg");
        assert.equal(Buffer.from(String(calls[0]!.body.dataBase64), "base64").toString(), "JPGBYTES");
        assert.equal(uploadGate.reservedBytes, 0, "RCS success cleans its staged file before releasing bytes");
    } finally {
        await app.close();
    }
});

test("RCS multipart upload crosses the legacy JSON 1 MiB boundary", async () => {
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" }
    });
    const stagingDir = tmpDir();
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir,
        multipartFileSize: 2 * 1024 * 1024
    });
    const boundarySizes = [1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1];
    try {
        for (const [index, size] of boundarySizes.entries()) {
            const response = await app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID },
                    { name: `boundary-${size}.bin`, mime: "application/octet-stream", data: "X".repeat(size) }
                )
            });

            assert.equal(response.statusCode, 200, `${size}-byte multipart file is accepted: ${response.body}`);
            assert.equal(calls.length, index + 1);
            assert.equal(Buffer.from(String(calls[index]!.body.dataBase64), "base64").byteLength, size);
            assert.deepEqual(stagedUploadDirs(stagingDir), []);
        }
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS streamed upload forwards attachment text exactly through the shared byte limit", async () => {
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" }
    });
    const stagingDir = tmpDir();
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir });
    const exactLimitText = "é".repeat(ATTACHMENT_TEXT_MAX_UTF8_BYTES / 2);
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, text: exactLimitText },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });

        assert.equal(response.statusCode, 200);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.body.text, exactLimitText, "text is neither trimmed nor truncated");
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("streamed attachment text and reply metadata fail closed on unsupported transports", async () => {
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" }
    });
    const transport = new FakeTransport();
    const stagingDir = tmpDir();
    const app = await buildApp({ transport, rcs: { fetchImpl: impl }, stagingDir });
    const send = (fields: Record<string, string>) =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(fields, {
                name: "pic.jpg",
                mime: "image/jpeg",
                data: "JPG"
            })
        });
    try {
        const oversized = await send({
            chatGuid: RCS_UPLOAD_CHAT_GUID,
            text: "x".repeat(ATTACHMENT_TEXT_MAX_UTF8_BYTES + 1)
        });
        assert.equal(oversized.statusCode, 400);
        assert.equal(oversized.json().error.type, "attachment_text_too_large");

        const oversizedLegacySubject = await send({
            chatGuid: RCS_UPLOAD_CHAT_GUID,
            subject: "x".repeat(ATTACHMENT_TEXT_MAX_UTF8_BYTES + 1)
        });
        assert.equal(oversizedLegacySubject.statusCode, 400);
        assert.equal(oversizedLegacySubject.json().error.type, "attachment_text_too_large");

        const empty = await send({ chatGuid: RCS_UPLOAD_CHAT_GUID, text: "" });
        assert.equal(empty.statusCode, 400);
        assert.equal(empty.json().error.type, "invalid_attachment_text");

        const ambiguousCaption = await send({
            chatGuid: RCS_UPLOAD_CHAT_GUID,
            text: "new text",
            subject: "legacy caption"
        });
        assert.equal(ambiguousCaption.statusCode, 400);
        assert.equal(ambiguousCaption.json().error.type, "attachment_text_subject_conflict");

        const rcsReply = await send({
            chatGuid: RCS_UPLOAD_CHAT_GUID,
            selectedMessageGuid: "reply-target",
            partIndex: "2"
        });
        assert.equal(rcsReply.statusCode, 400);
        assert.equal(rcsReply.json().error.type, "rcs_reply_unsupported");

        const orphanPart = await send({ chatGuid: RCS_UPLOAD_CHAT_GUID, partIndex: "2" });
        assert.equal(orphanPart.statusCode, 400);
        assert.equal(orphanPart.json().error.type, "part_index_requires_selected_message_guid");

        const nonCanonicalPart = await send({
            chatGuid: RCS_UPLOAD_CHAT_GUID,
            selectedMessageGuid: "reply-target",
            partIndex: "02"
        });
        assert.equal(nonCanonicalPart.statusCode, 400);
        assert.equal(nonCanonicalPart.json().error.type, "invalid_part_index");

        const imessageText = await send({
            chatGuid: "iMessage;-;+1555",
            tempGuid: "caption-not-negotiated",
            text: "not negotiated"
        });
        assert.equal(imessageText.statusCode, 400);
        assert.equal(imessageText.json().error.type, "imessage_attachment_caption_unavailable");
        assert.equal(calls.length, 0, "no rejected RCS request reaches the sidecar");
        assert.deepEqual(stagedUploadDirs(stagingDir), [], "rejected requests release their staging paths");

        const imessageReply = await send({
            chatGuid: "iMessage;-;+1555",
            selectedMessageGuid: "reply-target",
            partIndex: "2"
        });
        assert.equal(imessageReply.statusCode, 400);
        assert.equal(imessageReply.json().error.type, "imessage_attachment_fields_unsupported");
        assert.equal(transport.sends, 0);

        const duplicateText = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: orderedMultipartBody([
                { type: "field", name: "chatGuid", value: RCS_UPLOAD_CHAT_GUID },
                { type: "field", name: "text", value: "first" },
                { type: "field", name: "text", value: "second" },
                { type: "file", name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            ])
        });
        assert.equal(duplicateText.statusCode, 400);
        assert.equal(duplicateText.json().error.type, "duplicate_attachment_field");

        assert.equal(calls.length, 0, "no rejected RCS request reaches the sidecar");
        assert.deepEqual(stagedUploadDirs(stagingDir), [], "rejected sends release their staging paths");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("streamed attachment text participates in the idempotency fingerprint", async () => {
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" }
    });
    const stagingDir = tmpDir();
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const send = (text: string) =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "same-logical-send", text },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });
    try {
        const first = await send("first caption");
        const changed = await send("changed caption");
        assert.equal(first.statusCode, 200);
        assert.equal(changed.statusCode, 409);
        assert.equal(changed.json().error.type, "idempotency_key_reused");
        assert.equal(calls.length, 1, "changed text cannot replay or redispatch under the same key");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS upload (no tempGuid) stays synchronous: a sidecar send failure surfaces as a 500", async () => {
    // Without a tempGuid there is no immediate-ack/background path — the relay is awaited inline,
    // so a sidecar rejection must throw and be caught into the 500 envelope (never a false 200).
    const { impl, calls } = stubSidecarFetch({ ok: false, status: 502 });
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPGBYTES" }
            )
        });
        assert.equal(res.statusCode, 500);
        assertGenericUploadFailure(res.json());
        assert.equal(calls.length, 1); // it really did dial the sidecar (synchronous relay)
    } finally {
        await app.close();
    }
});

test(
    "RCS preparation rejects an upload timeout that expires during reservation finish",
    { timeout: 5_000 },
    async () => {
        const stagingDir = tmpDir();
        const uploadTimedOut = deferred<void>();
        let finishActive = false;
        let finishCalls = 0;
        let abortedDuringFinish = false;
        const uploadGate = new HookedUploadGate({
            finishManifest: async () => {
                finishCalls += 1;
                finishActive = true;
                try {
                    await uploadTimedOut.promise;
                } finally {
                    finishActive = false;
                }
            }
        });
        let uploadSignal: AbortSignal | undefined;
        let rawReadCalls = 0;
        const { impl, calls } = stubSidecarFetch({
            ok: true,
            body: { status: "SUCCESS", tmpID: "replaced-by-stub", type: "RCS" }
        });
        const app = await buildApp({
            rcs: { fetchImpl: impl },
            stagingDir,
            uploadGate,
            uploadTimeoutMs: 250,
            stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
                uploadSignal = signal;
                const observeTimeout = (): void => {
                    abortedDuringFinish = finishActive;
                    uploadTimedOut.resolve(undefined);
                };
                if (signal.aborted) observeTimeout();
                else signal.addEventListener("abort", observeTimeout, { once: true });
                return await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
            },
            readStagedUploadFile: async () => {
                rawReadCalls += 1;
                return Buffer.from("JPG");
            }
        });

        try {
            const response = await within(
                "the post-finish upload-timeout response",
                app.inject({
                    method: "POST",
                    url: URL_,
                    headers: uploadHeaders(),
                    payload: multipartBody(
                        { chatGuid: RCS_UPLOAD_CHAT_GUID },
                        { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                    )
                }),
                3_000
            );
            assert.equal(finishCalls, 1, "the reservation finish boundary was exercised");
            assert.equal(abortedDuringFinish, true, "the upload timer expired while reservation finish was pending");
            assert.equal(uploadSignal?.aborted, true);
            assert.equal(rawReadCalls, 0, "expired upload authority cannot start raw RCS preparation");
            assert.equal(calls.length, 0, "expired upload authority cannot reach the sidecar");
            assert.equal(response.statusCode, 503);
            assert.equal(response.json().error.type, "upload_timeout");
            assert.equal(response.json().error.retryable, true);
            assert.equal(rawReadCalls, 0);
            assert.equal(calls.length, 0);
            assert.deepEqual(stagedUploadDirs(stagingDir), [], "the timed-out upload still cleans its staged file");
        } finally {
            uploadTimedOut.resolve(undefined);
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test(
    "RCS preparation timeout hands off staging cleanup without blocking a safe same-key retry",
    { timeout: 3_000 },
    async () => {
        const stagingDir = tmpDir();
        const uploadGate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1_024,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
        const idempotency = new IdempotencyCache<SendResult>();
        const firstRead = deferred<Buffer>();
        let firstReadSignal: AbortSignal | undefined;
        let readCalls = 0;
        const readStagedUploadFile: NonNullable<AttachmentUploadDeps["readStagedUploadFile"]> = async (
            _root,
            _stagingDirectory,
            _filePath,
            _expectedFile,
            _maxBytes,
            signal
        ) => {
            readCalls += 1;
            if (readCalls === 1) {
                firstReadSignal = signal;
                return firstRead.promise;
            }
            return Buffer.from("JPG");
        };
        const { impl, calls } = stubSidecarFetch({
            ok: true,
            body: { status: "SUCCESS", tmpID: "replaced-by-stub", type: "RCS" }
        });
        const app = await buildApp({
            rcs: { fetchImpl: impl, mediaPreparationTimeoutMs: 20 },
            stagingDir,
            uploadGate,
            rcsMediaDispatchGate,
            idempotency,
            readStagedUploadFile
        });
        const send = () =>
            app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-preparation-timeout" },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            });

        try {
            const first = await within("the preparation-timeout response", send());
            assert.equal(first.statusCode, 503);
            assert.equal(first.json().error.type, "media_preparation_timeout");
            assert.equal(first.json().error.retryable, true);
            assert.equal(
                first.json().error.message,
                "RCS media preparation timed out before dispatch; delivery was not attempted"
            );
            assert.ok(firstReadSignal);
            assert.equal(firstReadSignal.aborted, true, "the staged loader receives deadline cancellation");
            assert.equal(calls.length, 0, "the deadline wins before any sidecar request");
            assert.equal(stagedUploadDirs(stagingDir).length, 1, "raw I/O still owns its staged source");
            assert.equal(uploadGate.reservedBytes, 3, "staging bytes remain reserved for raw I/O");
            assert.equal(rcsMediaDispatchGate.active, 1, "media capacity remains charged to raw I/O");
            assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, base64EncodedByteLength(3));

            const busyRetry = await within("the retry through the released upload slot", send());
            assert.equal(busyRetry.statusCode, 503);
            assert.equal(
                busyRetry.json().error.type,
                "rcs_dispatch_busy",
                "the same key was evicted and reached the still-charged media gate"
            );
            assert.equal(stagedUploadDirs(stagingDir).length, 1, "the retry cleans only its own staged copy");
            assert.equal(uploadGate.reservedBytes, 3);
            assert.equal(readCalls, 1, "a busy media gate rejects before starting another raw read");

            firstRead.resolve(Buffer.from("JPG"));
            await waitUntil(
                "late raw settlement cleanup",
                () =>
                    stagedUploadDirs(stagingDir).length === 0 &&
                    uploadGate.reservedBytes === 0 &&
                    rcsMediaDispatchGate.active === 0
            );
            assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, 0);
            assert.equal(calls.length, 0, "late raw settlement cannot regain dispatch authority");

            const safeRetry = await within("the safe same-key retry", send());
            assert.equal(safeRetry.statusCode, 200);
            assert.equal(calls.length, 1, "the proven pre-dispatch failure leaves no unknown tombstone");
            assert.equal(readCalls, 2);
            assert.deepEqual(stagedUploadDirs(stagingDir), []);
            assert.equal(uploadGate.reservedBytes, 0);
            assert.equal(rcsMediaDispatchGate.active, 0);
        } finally {
            firstRead.resolve(Buffer.from("JPG"));
            await app.close();
            idempotency.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test(
    "RCS preparation timeout preserves durable outcome-unknown precedence when removal fails",
    { timeout: 3_000 },
    async () => {
        const stagingDir = tmpDir();
        const uploadGate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1_024,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
        const rawRead = deferred<Buffer>();
        let readCalls = 0;
        let removeCalls = 0;
        let durable: StoredIdempotencyEntry<SendResult> | undefined;
        const persistence: IdempotencyPersistence<SendResult> = {
            load: () => [],
            lookup: key => (durable?.key === key ? durable : undefined),
            reserve: (key, fingerprint, token) => {
                if (durable) return { kind: "existing", entry: durable };
                durable = { key, fingerprint, token, state: "reserved", expiresAt: null };
                return { kind: "reserved" };
            },
            settleProvisional: (key, token, value) => {
                assert.equal(durable?.key, key);
                assert.equal(durable?.token, token);
                durable = { ...durable, key, token, state: "provisional", expiresAt: null, value };
            },
            settleSuccess: (key, token, value, expiresAt) => {
                assert.equal(durable?.key, key);
                assert.equal(durable?.token, token);
                durable = { ...durable, key, token, state: "success", expiresAt, value };
            },
            settleFailure: (key, fingerprint, token) => {
                assert.equal(durable?.key, key);
                assert.equal(durable?.token, token);
                durable = { key, fingerprint, token, state: "failure", expiresAt: null };
            },
            remove: () => {
                removeCalls += 1;
                throw new Error("injected durable removal failure");
            }
        };
        const idempotency = new IdempotencyCache<SendResult>({ persistence });
        const { impl, calls } = stubSidecarFetch({
            ok: true,
            body: { status: "SUCCESS", tmpID: "replaced-by-stub", type: "RCS" }
        });
        const app = await buildApp({
            rcs: { fetchImpl: impl, mediaPreparationTimeoutMs: 20 },
            stagingDir,
            uploadGate,
            rcsMediaDispatchGate,
            idempotency,
            readStagedUploadFile: async () => {
                readCalls += 1;
                return rawRead.promise;
            }
        });
        const send = () =>
            app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-preparation-remove-failure" },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            });

        try {
            const first = await within("the durable outcome-unknown response", send());
            assert.equal(first.statusCode, 500);
            assert.deepEqual(first.json().error, {
                type: "idempotency_outcome_unknown",
                retryable: false,
                message: "the original send outcome is unknown; the same idempotency key was not dispatched again"
            });
            assert.equal(removeCalls, 1, "the proven timeout attempted durable reservation removal");
            assert.equal(durable?.state, "failure", "failed removal retains a durable unknown tombstone");
            assert.equal(calls.length, 0);
            assert.equal(stagedUploadDirs(stagingDir).length, 1, "raw preparation cleanup was still handed off");
            assert.equal(uploadGate.reservedBytes, 3);
            assert.equal(rcsMediaDispatchGate.active, 1);

            const replay = await within("the retained outcome-unknown replay", send());
            assert.equal(replay.statusCode, 500);
            assert.equal(replay.json().error.type, "idempotency_outcome_unknown");
            assert.equal(readCalls, 1, "the retained key cannot dispatch a second raw preparation");
            assert.equal(calls.length, 0);

            rawRead.resolve(Buffer.from("JPG"));
            await waitUntil(
                "durable-failure raw cleanup",
                () =>
                    stagedUploadDirs(stagingDir).length === 0 &&
                    uploadGate.reservedBytes === 0 &&
                    rcsMediaDispatchGate.active === 0
            );
            assert.equal(calls.length, 0, "late raw settlement cannot dispatch after the timeout");
        } finally {
            rawRead.resolve(Buffer.from("JPG"));
            await app.close();
            idempotency.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test(
    "RCS preparation lifecycle detach returns its original failure before raw cleanup",
    { timeout: 3_000 },
    async () => {
        const stagingDir = tmpDir();
        const uploadGate = new UploadConcurrencyGate({
            maxConcurrent: 1,
            maxReservedBytes: 1_024,
            maxStagingObjects: 8,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => 1024 * 1024
        });
        const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
        const rawRead = deferred<Buffer>();
        let rawReadSignal: AbortSignal | undefined;
        let readCalls = 0;
        let rcsSender!: RcsSender;
        const { impl, calls } = stubSidecarFetch({
            ok: true,
            body: { status: "SUCCESS", tmpID: "replaced-by-stub", type: "RCS" }
        });
        const app = await buildApp({
            rcs: { fetchImpl: impl },
            stagingDir,
            uploadGate,
            rcsMediaDispatchGate,
            captureRcsSender: sender => {
                rcsSender = sender;
            },
            readStagedUploadFile: async (_root, _directory, _file, _identity, _maxBytes, signal) => {
                readCalls += 1;
                rawReadSignal = signal;
                return rawRead.promise;
            }
        });

        try {
            const responsePromise = app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            });
            await waitUntil("the lifecycle-detach raw reader", () => readCalls === 1);
            await within("the RCS sender lifecycle stop", rcsSender.stop());

            const response = await within("the lifecycle-detach response", responsePromise);
            assert.equal(response.statusCode, 500);
            assertGenericUploadFailure(response.json());
            assert.equal(rawReadSignal?.aborted, true, "lifecycle cancellation reaches the raw reader");
            assert.equal(calls.length, 0, "the lifecycle failure occurred before sidecar dispatch");
            assert.equal(stagedUploadDirs(stagingDir).length, 1, "raw I/O still owns the staged source");
            assert.equal(uploadGate.reservedBytes, 3);
            assert.equal(rcsMediaDispatchGate.active, 1);

            rawRead.resolve(Buffer.from("JPG"));
            await waitUntil(
                "lifecycle-detach raw cleanup",
                () =>
                    stagedUploadDirs(stagingDir).length === 0 &&
                    uploadGate.reservedBytes === 0 &&
                    rcsMediaDispatchGate.active === 0
            );
            assert.equal(calls.length, 0, "late raw settlement cannot regain lifecycle authority");
        } finally {
            rawRead.resolve(Buffer.from("JPG"));
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
);

test("RCS preparation handoff rejects a replacement at the staged pathname", { timeout: 3_000 }, async () => {
    class TrackingUploadGate extends UploadConcurrencyGate {
        deferCalls = 0;

        override async deferReservationUntilCleanup(
            stagingPath: string,
            reservation: UploadStagingReservation
        ): Promise<void> {
            this.deferCalls += 1;
            await super.deferReservationUntilCleanup(stagingPath, reservation);
        }
    }

    const stagingDir = tmpDir();
    const uploadGate = new TrackingUploadGate({
        maxConcurrent: 1,
        maxReservedBytes: 1_024,
        maxStagingObjects: 8,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1024 * 1024
    });
    const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const routeLogger = new CapturingLogger();
    const rawRead = deferred<Buffer>();
    const { impl, calls } = stubSidecarFetch({
        ok: true,
        body: { status: "SUCCESS", tmpID: "replaced-by-stub", type: "RCS" }
    });
    const app = await buildApp({
        rcs: { fetchImpl: impl, mediaPreparationTimeoutMs: 20 },
        stagingDir,
        routeLogger,
        uploadGate,
        rcsMediaDispatchGate,
        readStagedUploadFile: async () => rawRead.promise
    });

    try {
        const response = await within(
            "the replacement-identity preparation timeout",
            app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            })
        );
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "media_preparation_timeout");

        const stagedName = stagedUploadDirs(stagingDir)[0];
        assert.ok(stagedName);
        const stagedPath = path.join(stagingDir, stagedName);
        const quarantinedPath = path.join(stagingDir, "quarantined-original-preparation");
        fs.renameSync(stagedPath, quarantinedPath);
        fs.mkdirSync(stagedPath, { mode: 0o700 });
        const replacementCanary = path.join(stagedPath, "replacement-canary");
        fs.writeFileSync(replacementCanary, "replacement", { mode: 0o600 });

        rawRead.resolve(Buffer.from("JPG"));
        await waitUntil("the rejected replacement cleanup", () =>
            routeLogger.calls.some(call => call.message.includes("preparation handoff failed"))
        );
        assert.equal(uploadGate.deferCalls, 0, "identity failure happens before the path-keyed deferral");
        assert.equal(uploadGate.reservedBytes, 3, "the original durable reservation remains charged");
        assert.equal(
            JSON.parse(fs.readFileSync(onlyReservationManifest(stagingDir), "utf8")).lifecycle,
            "receiving",
            "the replacement is never adopted as the deferred owner"
        );
        assert.equal(fs.readFileSync(replacementCanary, "utf8"), "replacement");
        assert.equal(fs.existsSync(quarantinedPath), true, "the original inode is also preserved for reconciliation");
        assert.equal(calls.length, 0, "late raw settlement cannot dispatch");
        assert.equal(rcsMediaDispatchGate.active, 0, "media capacity follows raw settlement, not cleanup success");
    } finally {
        rawRead.resolve(Buffer.from("JPG"));
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS upload with tempGuid retains an outcome-unknown tombstone after background failure", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: false, status: 502 });
    const reported: {
        tempGuid: string;
        chatGuid: string;
        errorCode: number;
        retryable?: boolean;
        attemptGuid?: string;
    }[] = [];
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir: tmpDir(),
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (tempGuid, chatGuid, errorCode, retryable, attemptGuid) =>
            void reported.push({
                tempGuid,
                chatGuid,
                errorCode,
                retryable,
                ...(attemptGuid ? { attemptGuid } : {})
            })
    });
    try {
        const res = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-7" },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });
        // Acked with the app's tempGuid even though the relay will fail — that's the contract.
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.guid, "tmp-7");

        // The failure lands asynchronously on the message-send-error channel, keyed by tempGuid.
        // The request reached the sidecar, so a 502 does not prove whether Google received it.
        for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
        const correlation = parseRcsAttemptCorrelation(calls[0]?.body.tmpID);
        assert.ok(correlation?.attemptGuid);
        assert.deepEqual(reported, [
            {
                tempGuid: "tmp-7",
                chatGuid: RCS_UPLOAD_CHAT_GUID,
                errorCode: 502,
                retryable: false,
                attemptGuid: correlation.attemptGuid
            }
        ]);

        const duplicate = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-7" },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });
        assert.equal(duplicate.statusCode, 500);
        assert.equal(duplicate.json().error.type, "idempotency_outcome_unknown");
        assert.equal(duplicate.json().error.retryable, false);
        assert.equal(calls.length, 1, "the retained tombstone prevents a same-tempGuid duplicate dispatch");
    } finally {
        await app.close();
    }
});

test("synchronous RCS upload retains an ambiguous failure instead of redispatching", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: false, status: 502 });
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir: tmpDir(),
        idempotency: new IdempotencyCache<SendResult>()
        // No async error callback: a tempGuid request deliberately stays synchronous.
    });
    const send = () =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-sync-unknown" },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });

    try {
        const first = await send();
        const replay = await send();
        assert.equal(first.statusCode, 500);
        assert.equal(first.json().error.type, "idempotency_outcome_unknown");
        assert.equal(first.json().error.retryable, false);
        assert.equal(replay.statusCode, 500);
        assert.equal(replay.json().error.type, "idempotency_outcome_unknown");
        assert.equal(calls.length, 1, "the same upload reaches the sidecar only once");
    } finally {
        await app.close();
    }
});

test("RCS immediate-ack capacity stays reserved until settlement without blocking iMessage uploads", async () => {
    const sidecar = controlledSidecarFetch();
    const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const stagingDir = tmpDir();
    const app = await buildApp({
        rcs: { fetchImpl: sidecar.impl },
        stagingDir,
        rcsMediaDispatchGate,
        narrowIMessageFixture: true,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: () => {}
    });
    const send = (chatGuid: string, tempGuid: string, data = "JPG") =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: chatGuid.startsWith("RCS;")
                ? multipartBody({ chatGuid, tempGuid }, { name: "pic.jpg", mime: "image/jpeg", data })
                : imageUploadBody({ chatGuid, tempGuid }, SMALL_PNG)
        });

    try {
        const first = await send(RCS_UPLOAD_CHAT_GUID, "tmp-capacity-1");
        assert.equal(first.statusCode, 200, "an admitted background send keeps immediate-ack behavior");
        assert.equal(sidecar.pending.length, 1);
        assert.equal(rcsMediaDispatchGate.active, 1);
        assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, base64EncodedByteLength(3));

        const busy = await send(RCS_UPLOAD_CHAT_GUID, "tmp-capacity-2");
        assert.equal(busy.statusCode, 503);
        assert.equal(busy.json().error.type, "rcs_dispatch_busy");
        assert.equal(busy.json().error.retryable, true);
        assert.equal(sidecar.pending.length, 1, "the rejected send is never handed to the sidecar");

        const synchronousBusy = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody({ chatGuid: RCS_UPLOAD_CHAT_GUID }, { name: "sync.jpg", mime: "image/jpeg", data: "JPG" })
        });
        assert.equal(synchronousBusy.statusCode, 503, "synchronous RCS sends share the same capacity budget");
        assert.equal(synchronousBusy.json().error.type, "rcs_dispatch_busy");
        assert.equal(sidecar.pending.length, 1);

        const imessage = await send("iMessage;-;+1555", "tmp-imessage");
        assert.equal(imessage.statusCode, 200, "the dedicated RCS gate does not occupy an iMessage upload slot");

        sidecar.pending[0]!.resolve(successfulRcsResponseForCall(sidecar.calls[0]));
        await waitUntil("successful RCS dispatch capacity release", () => rcsMediaDispatchGate.active === 0);
        assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, 0);

        const retry = await send(RCS_UPLOAD_CHAT_GUID, "tmp-capacity-2");
        assert.equal(retry.statusCode, 200, "capacity is reusable after the prior send settles");
        assert.equal(sidecar.pending.length, 2);
        sidecar.pending[1]!.resolve(successfulRcsResponseForCall(sidecar.calls[1]));
        await waitUntil("retried RCS dispatch capacity release", () => rcsMediaDispatchGate.active === 0);
    } finally {
        for (const [index, pending] of sidecar.pending.entries()) {
            pending.resolve(successfulRcsResponseForCall(sidecar.calls[index]));
        }
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS background failure reports and releases dispatch count and bytes for retry", async () => {
    const sidecar = controlledSidecarFetch();
    const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const reported: { errorCode: number; retryable?: boolean }[] = [];
    const stagingDir = tmpDir();
    const app = await buildApp({
        rcs: { fetchImpl: sidecar.impl },
        stagingDir,
        rcsMediaDispatchGate,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (_tempGuid, _chatGuid, errorCode, retryable) => void reported.push({ errorCode, retryable })
    });
    const send = (tempGuid: string) =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });

    try {
        assert.equal((await send("tmp-failure-1")).statusCode, 200);
        assert.equal(rcsMediaDispatchGate.active, 1);
        sidecar.pending[0]!.reject(new Error("injected sidecar disconnect"));
        await waitUntil(
            "failed RCS dispatch reporting and release",
            () => reported.length === 1 && rcsMediaDispatchGate.active === 0
        );
        assert.deepEqual(reported, [{ errorCode: 503, retryable: false }]);
        assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, 0);

        assert.equal((await send("tmp-failure-2")).statusCode, 200, "failure releases capacity for retry");
        sidecar.pending[1]!.resolve(successfulRcsResponseForCall(sidecar.calls[1]));
        await waitUntil("post-failure retry capacity release", () => rcsMediaDispatchGate.active === 0);
    } finally {
        for (const [index, pending] of sidecar.pending.entries()) {
            pending.resolve(successfulRcsResponseForCall(sidecar.calls[index]));
        }
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS background timeout reports 504 and releases dispatch count and bytes for retry", async () => {
    const sidecar = controlledSidecarFetch();
    const rcsMediaDispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const reported: { errorCode: number; retryable?: boolean }[] = [];
    const stagingDir = tmpDir();
    const app = await buildApp({
        rcs: { fetchImpl: sidecar.impl },
        stagingDir,
        rcsMediaDispatchGate,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (_tempGuid, _chatGuid, errorCode, retryable) => void reported.push({ errorCode, retryable })
    });
    const send = (tempGuid: string) =>
        app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid },
                { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
            )
        });

    try {
        assert.equal((await send("tmp-timeout-1")).statusCode, 200);
        assert.equal(rcsMediaDispatchGate.active, 1, "capacity remains charged while the sidecar request is pending");

        const timeout = new Error("injected sidecar timeout");
        timeout.name = "TimeoutError";
        sidecar.pending[0]!.reject(timeout);
        await waitUntil(
            "timed-out RCS dispatch reporting and release",
            () => reported.length === 1 && rcsMediaDispatchGate.active === 0
        );
        assert.deepEqual(reported, [{ errorCode: 504, retryable: false }]);
        assert.equal(rcsMediaDispatchGate.reservedEncodedBytes, 0);

        assert.equal((await send("tmp-timeout-2")).statusCode, 200, "timeout releases capacity for retry");
        sidecar.pending[1]!.resolve(successfulRcsResponseForCall(sidecar.calls[1]));
        await waitUntil("post-timeout retry capacity release", () => rcsMediaDispatchGate.active === 0);
    } finally {
        for (const [index, pending] of sidecar.pending.entries()) {
            pending.resolve(successfulRcsResponseForCall(sidecar.calls[index]));
        }
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("RCS uploads fail closed before staging when disabled, unwired, or not ready", async () => {
    const cases: Array<{
        name: string;
        wireSender: boolean;
        rcsActive: () => boolean;
        rcsReady?: () => boolean;
        type: "rcs_unavailable" | "bridge_unavailable";
        message: string;
    }> = [
        {
            name: "disabled",
            wireSender: true,
            rcsActive: () => false,
            type: "rcs_unavailable",
            message: "The RCS bridge is temporarily unavailable. Try again in a moment."
        },
        {
            name: "unwired",
            wireSender: false,
            rcsActive: () => true,
            type: "rcs_unavailable",
            message: "The RCS bridge is temporarily unavailable. Try again in a moment."
        },
        {
            name: "not-ready",
            wireSender: true,
            rcsActive: () => true,
            rcsReady: () => false,
            type: "bridge_unavailable",
            message: "the RCS bridge is restarting — retry shortly"
        }
    ];

    for (const fixture of cases) {
        const stagingDir = tmpDir();
        const transport = new FakeTransport();
        const runner = new FakeRunner();
        const uploadGate = new UploadConcurrencyGate();
        const { impl, calls } = stubSidecarFetch({
            ok: true,
            body: { status: "SUCCESS", tmpID: "t", type: "RCS" }
        });
        let stageCalls = 0;
        const app = await buildApp({
            transport,
            runner,
            stagingDir,
            uploadGate,
            rcs: fixture.wireSender ? { fetchImpl: impl } : undefined,
            rcsActive: fixture.rcsActive,
            rcsReady: fixture.rcsReady,
            stageFile: async () => {
                stageCalls += 1;
                throw new Error("RCS preflight reached attachment staging");
            }
        });
        try {
            const res = await app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: `tmp-${fixture.name}` },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            });
            assert.equal(res.statusCode, 503, fixture.name);
            assert.deepEqual(res.json(), {
                status: 503,
                message: "Service Unavailable",
                error: { type: fixture.type, retryable: true, message: fixture.message }
            });
            assert.equal(stageCalls, 0, `${fixture.name}: no file staging`);
            assert.equal(transport.sends, 0, `${fixture.name}: no Private API dispatch`);
            assert.equal(runner.runs, 0, `${fixture.name}: no AppleScript dispatch`);
            assert.equal(calls.length, 0, `${fixture.name}: no sidecar dispatch`);
            assert.deepEqual(stagedUploadDirs(stagingDir), [], `${fixture.name}: no staging directory`);
            assert.equal(uploadGate.reservedBytes, 0, `${fixture.name}: initial reservation released`);
        } finally {
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }
});

test("RCS media cap rejects while the file stream is still open with a stable permanent 413", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: true, body: { status: "SUCCESS", tmpID: "t", type: "RCS" } });
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate({ minFreeBytes: 0 });
    const limitObserved = deferred<void>();
    const stageStarted = deferred<number | undefined>();
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir,
        uploadGate,
        rcsMediaMaxBytes: 4,
        multipartFileSize: 1024 * 1024,
        stageFile: async (source, filePath, reservation, signal, maxFileBytes) => {
            stageStarted.resolve(maxFileBytes);
            assert.equal(source.destroyed, false, "Busboy source is live when staging begins");
            try {
                return await stageUploadFile(source, filePath, reservation, signal, maxFileBytes);
            } catch (error) {
                if (error instanceof UploadFileSizeLimitError) limitObserved.resolve();
                throw error;
            }
        }
    });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        upload = startPartialUpload(
            app,
            orderedMultipartBody(
                [
                    { type: "field", name: "chatGuid", value: RCS_UPLOAD_CHAT_GUID },
                    { type: "field", name: "tempGuid", value: "tmp-big" },
                    { type: "file", name: "big.jpg", mime: "image/jpeg", data: "X".repeat(64 * 1024) }
                ],
                false
            )
        );
        // A second transport chunk proves the parser is not merely retaining the tail while it
        // searches for a boundary. The request remains open and has no closing boundary yet.
        const secondWriteAccepted = upload.request.write(Buffer.alloc(64 * 1024, 0x58));
        if (!upload.initialWriteAccepted || !secondWriteAccepted) {
            await within(
                "client write backpressure to drain",
                new Promise<void>(resolve => upload!.request.once("drain", resolve)),
                2_000
            );
        }
        assert.equal(await within("RCS writer startup", stageStarted.promise, 2_000), 4);
        await waitUntil("client request bytes to flush", () => upload!.request.writableLength === 0);
        await within("writer to reject before multipart EOF", limitObserved.promise, 2_000);
        // Keep the request open: the server must return the permanent rejection without waiting
        // for an attacker-controlled client to finish the multipart body.
        const outcome = await within("streaming RCS 413", upload.outcome, 2_000);
        assert.equal(outcome.statusCode, 413);
        const body = JSON.parse(outcome.body ?? "{}") as { error?: { type?: string; retryable?: boolean } };
        assert.equal(body.error?.type, "media_too_large");
        assert.equal(body.error?.retryable, false);
        assert.equal(calls.length, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("attachment routing rejects malformed routing fields without dispatch", async () => {
    const transport = new FakeTransport();
    const stagingDir = tmpDir();
    const app = await buildApp({ transport, stagingDir });
    try {
        const fileFirst = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: orderedMultipartBody([
                { type: "file", name: "first.bin", mime: "application/octet-stream", data: "DATA" },
                { type: "field", name: "chatGuid", value: RCS_UPLOAD_CHAT_GUID }
            ])
        });
        assert.equal(fileFirst.statusCode, 400);
        assert.equal(fileFirst.json().error.type, "chat_guid_required_before_file");

        const duplicate = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: orderedMultipartBody([
                { type: "field", name: "chatGuid", value: "iMessage;-;+1555" },
                { type: "file", name: "data.bin", mime: "application/octet-stream", data: "DATA" },
                { type: "field", name: "chatGuid", value: RCS_UPLOAD_CHAT_GUID }
            ])
        });
        assert.equal(duplicate.statusCode, 400);
        assert.equal(duplicate.json().error.type, "duplicate_chat_guid");

        const invalidDisplayName = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: orderedMultipartBody([
                { type: "field", name: "chatGuid", value: "iMessage;-;+1555" },
                { type: "field", name: "tempGuid", value: "bad-display-name" },
                { type: "file", name: "data.bin", mime: "application/octet-stream", data: "DATA" },
                { type: "field", name: "name", value: "bad\0display-name.bin" }
            ])
        });
        assert.equal(invalidDisplayName.statusCode, 400);
        assert.equal(invalidDisplayName.json().error.type, "invalid_filename");

        const invalidTempGuid = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555", tempGuid: "é".repeat(129) },
                { name: "data.bin", mime: "application/octet-stream", data: "DATA" }
            )
        });
        assert.equal(invalidTempGuid.statusCode, 400);
        assert.equal(invalidTempGuid.json().error.type, "idempotency_key_invalid");

        const unboundGeneration = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555", clientAttemptGeneration: "1" },
                { name: "data.bin", mime: "application/octet-stream", data: "DATA" }
            )
        });
        assert.equal(unboundGeneration.statusCode, 400);
        assert.equal(unboundGeneration.json().error.type, "imessage_attachment_fields_unsupported");
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a same-tempGuid retry replays the first ack — the file is dispatched exactly once", async () => {
    // The app's outgoing queue re-uploads a failed/ack-lost send under the SAME tempGuid; the
    // idempotency cache must absorb the duplicate so the recipient never gets the picture twice.
    const transport = new FakeTransport();
    const app = await buildApp({ transport, stagingDir: tmpDir(), idempotency: new IdempotencyCache<SendResult>() });
    try {
        const send = () =>
            app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "tmp-idem" }, SMALL_PNG)
            });
        const first = await send();
        const second = await send();
        assert.equal(first.statusCode, 200);
        assert.equal(second.statusCode, 200);
        assert.equal(second.json().data.guid, first.json().data.guid); // replayed ack
        assert.equal(transport.sends, 1); // dispatched once — no duplicate to the recipient
    } finally {
        await app.close();
    }
});

test("multipart upload fails closed when idempotency capacity is exhausted", async () => {
    const transport = new FakeTransport();
    const stagingDir = tmpDir();
    const idempotency = new IdempotencyCache<SendResult>({ maxEntries: 1 });
    await idempotency.run("occupied", "occupied-fingerprint", async () => ({ guid: "existing", viaPrivateApi: true }));
    const app = await buildApp({ transport, stagingDir, idempotency });
    try {
        const response = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "new-upload" }, SMALL_PNG)
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "idempotency_capacity_exhausted");
        assert.equal(response.json().error.retryable, true);
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a proven pre-dispatch RCS refusal evicts the cached ack so a same-tempGuid retry can run", async () => {
    // ECONNREFUSED proves the sidecar never accepted the request. Unlike ambiguous HTTP/timeouts,
    // this result is safe to retry under the same tempGuid.
    let calls = 0;
    const impl = (async () => {
        calls++;
        const refused = new TypeError("fetch failed") as TypeError & { cause: { code: string } };
        refused.cause = { code: "ECONNREFUSED" };
        throw refused;
    }) as unknown as typeof fetch;
    const reported: Array<{ tempGuid: string; retryable?: boolean }> = [];
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir: tmpDir(),
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (tempGuid, _chatGuid, _errorCode, retryable) => void reported.push({ tempGuid, retryable })
    });
    try {
        const send = () =>
            app.inject({
                method: "POST",
                url: URL_,
                headers: uploadHeaders(),
                payload: multipartBody(
                    { chatGuid: RCS_UPLOAD_CHAT_GUID, tempGuid: "tmp-evict" },
                    { name: "pic.jpg", mime: "image/jpeg", data: "JPG" }
                )
            });
        const first = await send();
        assert.equal(first.statusCode, 200);
        // Wait for the background failure to land (it safely evicts, then reports).
        for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
        assert.deepEqual(reported, [{ tempGuid: "tmp-evict", retryable: true }]);
        assert.equal(calls, 1);

        const second = await send();
        assert.equal(second.statusCode, 200);
        for (let i = 0; i < 100 && reported.length < 2; i++) await new Promise(r => setImmediate(r));
        assert.equal(calls, 2, "the safe retry reaches the sidecar client again");
    } finally {
        await app.close();
    }
});

test("400s: not multipart, no file part, file before chatGuid, over-limit file", async () => {
    const app = await buildApp({ stagingDir: tmpDir() });
    try {
        const notMultipart = await app.inject({
            method: "POST",
            url: URL_,
            headers: { "content-type": "application/json", authorization: "Bearer pw" },
            payload: JSON.stringify({ chatGuid: "c" })
        });
        assert.equal(notMultipart.statusCode, 400);
        assert.match(notMultipart.json().error.message, /multipart/);

        const noFile = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody({ chatGuid: "iMessage;-;+1555" })
        });
        assert.equal(noFile.statusCode, 400);
        assert.match(noFile.json().error.message, /no file part/);

        const noChat = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody({}, { name: "a.bin", mime: "application/octet-stream", data: "X" })
        });
        assert.equal(noChat.statusCode, 400);
        assert.equal(noChat.json().error.type, "chat_guid_required_before_file");

        // Over the (test-sized 1 KiB) limit: busboy truncates instead of throwing → clean 400.
        const tooBig = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "big.bin", mime: "application/octet-stream", data: "x".repeat(2048) }
            )
        });
        assert.equal(tooBig.statusCode, 400);
        assert.match(tooBig.json().error.message, /maximum size/);
    } finally {
        await app.close();
    }
});

test("a malformed multipart body returns a stable 400 client error", async () => {
    const stagingDir = tmpDir();
    const app = await buildApp({ stagingDir });
    try {
        const malformed = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: partialMultipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "partial.bin", mime: "application/octet-stream", data: "PARTIAL" }
            )
        });
        assert.equal(malformed.statusCode, 400);
        assert.equal(malformed.json().error.type, "malformed_multipart");
        assert.deepEqual(stagedUploadDirs(stagingDir), []);

        const prototypeField = JSON.parse('{"__proto__":"blocked"}') as Record<string, string>;
        const rejectedPrototype = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(prototypeField)
        });
        assert.equal(rejectedPrototype.statusCode, 400);
        assert.equal(rejectedPrototype.json().error.type, "malformed_multipart");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a truncated next-part header cannot turn a completed file into a successful upload", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate();
    const fileStaged = deferred<void>();
    const app = await buildApp({
        stagingDir,
        transport,
        uploadGate,
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            const staged = await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
            fileStaged.resolve();
            return staged;
        }
    });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const throughNextBoundary = Buffer.concat([
            orderedMultipartBody(
                [
                    { type: "field", name: "chatGuid", value: "iMessage;-;+1555" },
                    { type: "file", name: "payload.bin", mime: "application/octet-stream", data: "PAYLOAD" }
                ],
                false
            ),
            Buffer.from(`--${BOUNDARY}\r\n`)
        ]);
        upload = startPartialUpload(app, throughNextBoundary);
        await within("the first file to finish staging", fileStaged.promise);
        upload.request.end('Content-Disposition: form-data; name="unfinished');

        const outcome = await within("malformed trailing-part response", upload.outcome);
        assert.equal(outcome.statusCode, 400, outcome.body);
        assert.equal(outcome.connection, "close");
        assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "malformed_multipart");
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);

        const retry = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "retry-after-parser" }, SMALL_PNG)
        });
        assert.equal(retry.statusCode, 200);
        assert.equal(transport.sends, 1);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("an invalid filename returns a closed stable 400 without exposing its staging path", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const uploadGate = new UploadConcurrencyGate();
    const app = await buildApp({ stagingDir, transport, uploadGate });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        upload = startPartialUpload(
            app,
            partialMultipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: "bad\0name.bin", mime: "application/octet-stream", data: "OPEN" }
            )
        );
        const outcome = await within("invalid-filename response before request EOF", upload.outcome);
        assert.equal(outcome.statusCode, 400, outcome.body);
        assert.equal(outcome.connection, "close");
        const body = JSON.parse(outcome.body ?? "{}");
        assert.equal(body.error.type, "invalid_filename");
        assert.equal(body.error.message, "upload filename is invalid");
        assert.equal((outcome.body ?? "").includes(fs.realpathSync(stagingDir)), false);
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
        await waitUntil("the server to close the unread request", () => upload?.request.destroyed === true);

        const oversized = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(
                { chatGuid: "iMessage;-;+1555" },
                { name: `${"a".repeat(256)}.bin`, mime: "application/octet-stream", data: "X" }
            )
        });
        assert.equal(oversized.statusCode, 400);
        assert.equal(oversized.json().error.type, "invalid_filename");

        const retry = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "retry-after-filename" }, SMALL_PNG)
        });
        assert.equal(retry.statusCode, 200);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("quoted multipart boundaries and closing delimiters split across chunks remain valid", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const app = await buildApp({ stagingDir, transport });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const body = imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "split-boundary" }, SMALL_PNG);
        const markerOffset = body.indexOf(Buffer.from(`\r\n--${BOUNDARY}--`));
        assert.ok(markerOffset >= 0);
        const splitAt = markerOffset + 7;
        upload = startPartialUpload(
            app,
            body.subarray(0, splitAt),
            `multipart/form-data; charset=utf-8; boundary="${BOUNDARY}"`
        );
        upload.request.end(body.subarray(splitAt));
        const outcome = await within("split closing-boundary response", upload.outcome);
        assert.equal(outcome.statusCode, 200, outcome.body);
        assert.equal(transport.sends, 1);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("too many multipart files returns a stable 413 client error", async () => {
    const stagingDir = tmpDir();
    const app = await buildApp({ stagingDir });
    try {
        const tooManyFiles = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBodyWithFiles({ chatGuid: "iMessage;-;+1555" }, [
                { name: "one.bin", mime: "application/octet-stream", data: "ONE" },
                { name: "two.bin", mime: "application/octet-stream", data: "TWO" }
            ])
        });
        assert.equal(tooManyFiles.statusCode, 413);
        assert.equal(tooManyFiles.json().error.type, "multipart_limit");
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("too many multipart fields returns a stable 413 client error", async () => {
    const stagingDir = tmpDir();
    const app = await buildApp({ stagingDir });
    try {
        const fields = Object.fromEntries(Array.from({ length: 21 }, (_unused, i) => [`field-${i}`, String(i)]));
        const tooManyFields = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders(),
            payload: multipartBody(fields, { name: "a.bin", mime: "application/octet-stream", data: "X" })
        });
        assert.equal(tooManyFields.statusCode, 413);
        assert.equal(tooManyFields.json().error.type, "multipart_limit");
        assert.deepEqual(stagedUploadDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("upload staging sweeper logs safe reconciliation and bounded cleanup outcomes", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    const reconciliationLogger = new CapturingLogger();
    const reconciliationError = hostileUploadError("EACCES", `${stagingDir}/${UPLOAD_PRIVATE_CANARIES.manifest}`);
    const reconciliationSweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 1,
        uploadGate: new HookedUploadGate({
            reconcile: () => {
                throw reconciliationError;
            }
        }),
        logger: reconciliationLogger
    });

    try {
        await reconciliationSweeper.runOnce();
        assert.equal(
            assertUploadLogsSafe(reconciliationLogger, [stagingDir]),
            "warn:upload staging check failed, so attachment sends may be refused; other services keep running; " +
                "code=EACCES"
        );

        const stalePath = path.join(stagingDir, `gator-upload-${UPLOAD_PRIVATE_CANARIES.filename}`);
        fs.mkdirSync(stalePath);
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(stalePath, old, old);
        const cleanupLogger = new CapturingLogger();
        const cleanupSweeper = new UploadStagingSweeper({
            directory: stagingDir,
            maxAgeMs: 1,
            uploadGate: new HookedUploadGate(),
            logger: cleanupLogger,
            removePath: async target => {
                assert.equal(target, stalePath);
                throw hostileUploadError("EIO", target);
            }
        });
        await cleanupSweeper.runOnce();
        assert.equal(fs.existsSync(stalePath), true, "a failed cleanup remains available for retry");
        assert.equal(
            assertUploadLogsSafe(cleanupLogger, [stagingDir, stalePath]),
            "warn:upload staging cleanup incomplete; failed_count=1; retry=pending"
        );
    } finally {
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("upload staging sweeper tick omits a hostile unavailable root path and raw error", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    let resolveTick!: () => void;
    const tickLogged = new Promise<void>(resolve => (resolveTick = resolve));
    const tickLogger = new CapturingLogger(call => {
        if (call.message.startsWith("upload staging check failed")) resolveTick();
    });
    const sweeper = new UploadStagingSweeper({
        directory: stagingDir,
        maxAgeMs: 1,
        intervalMs: 100,
        uploadGate: new HookedUploadGate(),
        logger: tickLogger
    });

    try {
        await sweeper.start();
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.writeFileSync(stagingDir, UPLOAD_PRIVATE_CANARIES.payload);
        await within("safe upload sweeper tick log", tickLogged, 2_000);
        await sweeper.stop();
        const lines = assertUploadLogsSafe(tickLogger, [stagingDir]);
        assert.match(
            lines,
            /^warn:upload staging check failed, so attachment sends may be refused; other services keep running; code=EEXIST errno=-17(?:\n|$)/
        );
    } finally {
        await sweeper.stop();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("attachment staging initialization failure logs no root, request, or credential data", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.writeFileSync(stagingDir, UPLOAD_PRIVATE_CANARIES.payload);
    const routeLogger = new CapturingLogger();
    const app = await buildApp({
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password
    });

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload: privateUploadBody()
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_check_failed");
        assert.equal(response.json().error.message, "upload staging directory is unavailable");
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir, PRIVATE_UPLOAD_URL]),
            "error:attachment staging initialization failed; code=EEXIST errno=-17"
        );
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("attachment staging creation identity failure logs only safe metadata", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    const routeLogger = new CapturingLogger();
    const uploadGate = new HookedUploadGate({
        onReserve: directory => {
            fs.rmSync(directory, { recursive: true, force: true });
            fs.mkdirSync(directory);
            fs.writeFileSync(path.join(directory, UPLOAD_PRIVATE_CANARIES.manifest), UPLOAD_PRIVATE_CANARIES.payload);
        }
    });
    const app = await buildApp({
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password,
        uploadGate
    });

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload: privateUploadBody()
        });
        assert.equal(response.statusCode, 500);
        const requestId = assertGenericUploadFailure(response.json(), [stagingDir, PRIVATE_UPLOAD_URL]);
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir, PRIVATE_UPLOAD_URL]),
            `error:http request failed; requestId=${requestId}; details=omitted`
        );
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("attachment upload cleanup, manifest, and slot failures retain behavior without leaking data", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    const routeLogger = new CapturingLogger();
    const uploadGate = new HookedUploadGate({
        releaseManifest: () => {
            throw hostileUploadError("EACCES", UPLOAD_PRIVATE_CANARIES.manifest);
        },
        releaseSlot: () => {
            throw hostileUploadError("EPERM", "private upload slot release");
        }
    });
    const app = await buildApp({
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password,
        uploadGate,
        stageFile: async (source, filePath) => {
            const stagedDirectory = path.dirname(filePath);
            fs.rmSync(stagedDirectory, { recursive: true, force: true });
            fs.mkdirSync(stagedDirectory);
            fs.writeFileSync(
                path.join(stagedDirectory, `identity-${UPLOAD_PRIVATE_CANARIES.filename}`),
                UPLOAD_PRIVATE_CANARIES.payload
            );
            const error = hostileUploadError("EIO", filePath);
            source.destroy(error);
            throw error;
        }
    });

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload: privateUploadBody()
        });
        assert.equal(response.statusCode, 500);
        const requestId = assertGenericUploadFailure(response.json(), [stagingDir, ...uploadGate.stagingPaths]);
        assert.equal(
            stagedUploadDirs(stagingDir).length,
            1,
            "identity-mismatched replacement data is preserved instead of recursively removed"
        );
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir, ...uploadGate.stagingPaths]),
            `error:http request failed; requestId=${requestId}; code=EIO\n` +
                "warn:attachment staging cleanup identity check failed; details=omitted\n" +
                "warn:attachment staging cleanup failed; reservation=retained; details=omitted\n" +
                "warn:attachment staging manifest release failed; reconciliation=pending; code=EACCES\n" +
                "warn:attachment upload slot release failed; reconciliation=pending; code=EPERM"
        );
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("unknown helper outcome and deferral-manifest failure logs omit helper and staging data", async () => {
    class HostileOutcomeTransport extends FakeTransport {
        override async send(req: TransportRequest): Promise<TransportResponse> {
            this.lastRequest = req;
            this.sends += 1;
            const cause = hostileUploadError("EACCES", "private helper acknowledgement");
            throw Object.assign(new PrivateApiTransportError("outcome_unknown", cause.message, cause), {
                code: "EACCES",
                path: UPLOAD_PRIVATE_CANARIES.errorPath,
                url: UPLOAD_PRIVATE_CANARIES.url,
                body: UPLOAD_PRIVATE_CANARIES.responseBody
            });
        }
    }

    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    const routeLogger = new CapturingLogger();
    const transport = new HostileOutcomeTransport();
    const uploadGate = new HookedUploadGate({
        deferManifest: stagingPath => {
            throw hostileUploadError("EIO", `${stagingPath}/${UPLOAD_PRIVATE_CANARIES.manifest}`);
        }
    });
    const app = await buildApp({
        transport,
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password,
        uploadGate
    });

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload: imageUploadBody(
                { chatGuid: UPLOAD_PRIVATE_CANARIES.chatGuid, tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid },
                SMALL_PNG,
                "private-photo.png"
            )
        });
        assert.equal(response.statusCode, 500);
        assert.equal(response.json().error.type, "idempotency_outcome_unknown");
        assert.equal(response.json().error.retryable, false);
        for (const canary of Object.values(UPLOAD_PRIVATE_CANARIES)) {
            assert.equal(response.body.includes(canary), false, `uncertain result exposed private data: ${canary}`);
        }
        assert.equal(transport.sends, 1);
        assert.equal(
            (transport.lastRequest?.data?.filePath as string | undefined)?.startsWith(fs.realpathSync(stagingDir)),
            true,
            "the helper still receives the verified private staging path"
        );
        assert.deepEqual(Object.keys(transport.lastRequest?.data ?? {}).sort(), ["chatGuid", "filePath"]);
        assert.equal(stagedUploadDirs(stagingDir).length, 1, "an outcome-unknown helper path remains retained");
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir, ...uploadGate.stagingPaths]),
            "warn:attachment staging deferral manifest update failed; code=EIO"
        );
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("RCS background and completion failures log no temp guid, media payload, or raw error", async () => {
    const parent = tmpDir();
    const stagingDir = path.join(parent, UPLOAD_PRIVATE_CANARIES.stagingPath);
    fs.mkdirSync(stagingDir);
    const sidecar = controlledSidecarFetch();
    const routeLogger = new CapturingLogger();
    const dispatchGate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 1_024 });
    const app = await buildApp({
        rcs: { fetchImpl: sidecar.impl },
        stagingDir,
        routeLogger,
        password: UPLOAD_PRIVATE_CANARIES.password,
        rcsMediaDispatchGate: dispatchGate,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: () => {
            throw hostileUploadError("EIO", "private RCS error callback");
        }
    });
    const payload = multipartBody(
        {
            chatGuid: rcsChatGuid(UPLOAD_PRIVATE_CANARIES.chatGuid, UPLOAD_PROVIDER_EPOCH),
            tempGuid: UPLOAD_PRIVATE_CANARIES.tempGuid,
            subject: UPLOAD_PRIVATE_CANARIES.subject,
            token: UPLOAD_PRIVATE_CANARIES.token
        },
        {
            name: UPLOAD_PRIVATE_CANARIES.filename,
            mime: "application/octet-stream",
            data: UPLOAD_PRIVATE_CANARIES.payload
        }
    );

    try {
        const response = await app.inject({
            method: "POST",
            url: PRIVATE_UPLOAD_URL,
            headers: uploadHeaders(UPLOAD_PRIVATE_CANARIES.password),
            payload
        });
        assert.equal(response.statusCode, 200, "the immediate acknowledgement remains unchanged");
        assert.equal(response.json().data.guid, UPLOAD_PRIVATE_CANARIES.tempGuid);
        assert.equal(sidecar.pending.length, 1);
        sidecar.pending[0]!.reject(hostileUploadError("ECONNRESET", "private RCS sidecar request"));
        await waitUntil(
            "safe RCS background failure logs",
            () => routeLogger.calls.length === 2 && dispatchGate.active === 0
        );
        const wireTmpId = sidecar.calls[0]?.body.tmpID;
        const correlation = parseRcsAttemptCorrelation(wireTmpId);
        assert.equal(correlation?.tempGuid, UPLOAD_PRIVATE_CANARIES.tempGuid);
        assert.ok(correlation?.attemptGuid, "the exact private attempt reaches the sidecar");
        assert.equal(
            Buffer.from(String(sidecar.calls[0]?.body.dataBase64), "base64").toString(),
            UPLOAD_PRIVATE_CANARIES.payload,
            "the private media payload still reaches the sidecar"
        );
        assert.equal(
            assertUploadLogsSafe(routeLogger, [stagingDir, PRIVATE_UPLOAD_URL, String(wireTmpId)]),
            "warn:attachment rcs background send failed; retryable=false; details=omitted\n" +
                "error:attachment rcs background completion failed; code=EIO"
        );
    } finally {
        for (const [index, pending] of sidecar.pending.entries()) {
            pending.resolve(successfulRcsResponseForCall(sidecar.calls[index]));
        }
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("attachment upload Logger calls have a reviewed one-string-argument AST inventory", () => {
    const sourcePath = new URL("../src/api/attachmentUploadRoutes.ts", import.meta.url);
    const source = fs.readFileSync(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(sourcePath.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const methods = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            /logger/.test(node.expression.expression.getText(sourceFile)) &&
            methods.has(node.expression.name.text)
        ) {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    assert.equal(calls.length, 18, "audit every Logger call in attachmentUploadRoutes");
    for (const call of calls) {
        assert.equal(call.arguments.length, 1, `${call.getText(sourceFile)} must receive exactly one argument`);
        assert.doesNotMatch(
            call.arguments[0]!.getText(sourceFile),
            /\.message|\.stack|String\(|tempGuid|filePath|tmpDir|stagingBase|request\.|fields\.|payload|\.url/,
            "Logger argument must not read paths, request data, private prose, URLs, or raw errors"
        );
    }
    assert.deepEqual(
        calls.map(call => call.arguments[0]!.getText(sourceFile)),
        [
            "`upload staging cleanup tick failed; retry=pending; ${formatSafeErrorMetadata(error)}`",
            "`upload staging cleanup incomplete; failed_count=${boundedUploadLogCount(failed)}; retry=pending`",
            "`upload staging check failed, so attachment sends may be refused; other services keep running; ${formatSafeErrorMetadata(error)}`",
            '"upload staging check passed; attachment sends resumed"',
            "`attachment RCS preparation cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`",
            "`attachment RCS preparation cleanup failed; reservation=retained; ${formatSafeErrorMetadata(error)}`",
            "`attachment RCS preparation handoff failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`",
            "`attachment staging initialization failed; ${formatSafeErrorMetadata(error)}`",
            "`attachment rcs background send failed; retryable=${retryable}; ${formatSafeErrorMetadata(error)}`",
            "`attachment rcs background completion failed; ${formatSafeErrorMetadata(error)}`",
            '"could not refresh attachment staging handoff time"',
            '"attachment upload timed out"',
            '"attachment upload aborted by the client"',
            "`attachment staging cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`",
            "`attachment staging cleanup failed; reservation=retained; ${formatSafeErrorMetadata(error)}`",
            "`attachment staging manifest release failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`",
            "`attachment staging deferral manifest update failed; ${formatSafeErrorMetadata(error)}`",
            "`attachment upload slot release failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`"
        ],
        "each retained log has fixed context plus reviewed bounded metadata"
    );
});

test("production-composed upload reuses one password/local-trust auth decision", async () => {
    const stagingDir = tmpDir();
    const rateLimiter = new CountingRateLimiter();
    const app = await buildApp({
        stagingDir,
        rateLimiter,
        localToken: "local-token",
        composePreBodyAuth: true,
        allowLocalAdmin: true
    });
    const payload = () => imageUploadBody({ chatGuid: "iMessage;-;+1555", tempGuid: "auth-proof" }, SMALL_PNG);
    try {
        const password = await app.inject({
            method: "POST",
            url: URL_,
            headers: { ...MULTIPART_HEADERS, authorization: "Bearer pw" },
            payload: payload()
        });
        assert.equal(password.statusCode, 200);
        assert.equal(rateLimiter.isLockedCalls, 1, "password auth checks the limiter exactly once");
        assert.equal(rateLimiter.resetCalls, 1, "password auth resets the limiter exactly once");

        const local = await app.inject({
            method: "POST",
            url: URL_,
            headers: { ...MULTIPART_HEADERS, "x-bbd-local-auth": "local-token" },
            payload: payload()
        });
        assert.equal(local.statusCode, 200);
        assert.equal(rateLimiter.isLockedCalls, 1, "local trust bypasses password auth in both layers");
        assert.equal(rateLimiter.resetCalls, 1);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("auth: missing credentials do not consume the two presented failures before lockout (audit F8)", async () => {
    // Missing credentials are rejected without touching the guess budget. Two explicitly presented
    // wrong values still receive 401 while recording failures; the next presented attempt is locked.
    const app = await buildApp({ stagingDir: tmpDir(), rateLimiter: new RateLimiter(2, 60_000) });
    try {
        const payload = () =>
            multipartBody({ chatGuid: "c" }, { name: "a.bin", mime: "application/octet-stream", data: "X" });
        // No credential at all → 401 (not a lockout yet).
        const missing = await app.inject({ method: "POST", url: URL_, headers: MULTIPART_HEADERS, payload: payload() });
        assert.equal(missing.statusCode, 401);
        const first = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders("wrong"),
            payload: payload()
        });
        assert.equal(first.statusCode, 401);
        const second = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders("wrong"),
            payload: payload()
        });
        assert.equal(second.statusCode, 401);
        const locked = await app.inject({
            method: "POST",
            url: URL_,
            headers: uploadHeaders("wrong"),
            payload: payload()
        });
        assert.equal(locked.statusCode, 403);
        assert.equal(locked.json().error.type, "rate_limit");
    } finally {
        await app.close();
    }
});

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import jpeg from "jpeg-js";
import fs from "node:fs";
import { request as httpRequest, type ClientRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { GROUP_ICON_MAX_BYTES, mountGroupIconRoute, type GroupIconRoutesDeps } from "../src/api/groupIconRoutes";
import {
    DecodingGroupIconImageValidator,
    GroupIconImageError,
    type GroupIconImageValidator,
    type ValidatedGroupIcon
} from "../src/api/groupIconImageValidator";
import { stageUploadFile, UploadConcurrencyGate, type UploadStagingReservation } from "../src/api/uploadStaging";
import { composeAttachmentWrites } from "../src/api/composeAttachmentWrites";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import type { MessageSender } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import { HelperIMessageGroupPhotoSender } from "../src/private-api/IMessageGroupPhotoSender";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { RateLimiter } from "../src/api/auth";
import type { AuthConfig } from "../src/api/execute";

const logger = createConsoleLogger("t", { level: "fatal" });
const GROUP_ICON_PRIVATE_CANARIES = [
    "PRIVATE-group-chat-guid-never-log",
    "PRIVATE-group-icon-name-never-log.png",
    "PRIVATE-group-icon-payload-never-log",
    "/Users/private/Library/Messages/Attachments/PRIVATE-group-icon-never-log.png",
    "https://private:password@example.test/icon?token=PRIVATE-token-never-log",
    "Bearer PRIVATE-group-icon-credential-never-log",
    "helper output contains PRIVATE-group-icon-prose-never-log",
    "SELECT PRIVATE_group_icon_sql_never_log FROM messages"
] as const;

interface GroupIconLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface GroupIconLogCapture {
    logger: Logger;
    entries: GroupIconLogEntry[];
    childBindings: Record<string, unknown>[];
}

function makeGroupIconLogCapture(): GroupIconLogCapture {
    const entries: GroupIconLogEntry[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
        };
    const captureLogger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child(bindings) {
            childBindings.push({ ...bindings });
            return captureLogger;
        }
    };
    return { logger: captureLogger, entries, childBindings };
}

function privateGroupIconError(code: "EACCES" | "EIO" | "ENOSPC"): Error {
    return Object.assign(new Error(GROUP_ICON_PRIVATE_CANARIES.join(" | ")), { code, errno: 5 });
}

function assertReviewedGroupIconLogs(
    capture: GroupIconLogCapture,
    expected: ReadonlyArray<{ level: LogLevel; message: string }>
): void {
    assert.deepEqual(capture.childBindings, []);
    assert.deepEqual(
        capture.entries,
        expected.map(entry => ({ ...entry, args: [] }))
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string");
        assert.equal(entry.message.includes("\n"), false, "reviewed logs stay on one line");
        assert.deepEqual(entry.args, [], "each Logger call receives exactly one string");
        for (const canary of GROUP_ICON_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into log: ${canary}`);
        }
    }
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-icon-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    sends = 0;
    response?: TransportResponse;
    protected acknowledgement(req: TransportRequest): TransportResponse {
        if (this.response) return this.response;
        const chatGuid = req.data?.chatGuid;
        const operation = req.action === "set-narrow-group-photo" ? "set" : "remove";
        return typeof chatGuid === "string"
            ? { identifier: chatGuid, extra: { operation } }
            : { error: "missing chat guid" };
    }
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends += 1;
        return this.acknowledgement(req);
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
        return this.acknowledgement(req);
    }
}

class CleanupFailureGate extends UploadConcurrencyGate {
    constructor(
        readonly releaseFailure: Error,
        readonly slotFailure: Error
    ) {
        super(1);
    }

    override async tryAcquire(directory: string): Promise<(() => Promise<void>) | null> {
        const release = await super.tryAcquire(directory);
        if (!release) return null;
        return async () => {
            await release();
            throw this.slotFailure;
        };
    }

    override async reserveStaging(
        directory: string,
        declaredContentLength?: number
    ): Promise<UploadStagingReservation> {
        const reservation = await super.reserveStaging(directory, declaredContentLength);
        const releaseFailure = this.releaseFailure;
        return {
            get reservedBytes() {
                return reservation.reservedBytes;
            },
            get writtenBytes() {
                return reservation.writtenBytes;
            },
            prepareWrite: async byteLength => await reservation.prepareWrite(byteLength),
            noteWritten: byteLength => reservation.noteWritten(byteLength),
            finish: async () => await reservation.finish(),
            async release() {
                await reservation.release();
                throw releaseFailure;
            }
        };
    }
}

class FailOnceTransport extends FakeTransport {
    constructor(readonly failureMessage = "boom") {
        super();
    }

    override async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends += 1;
        return this.sends === 1 ? { error: this.failureMessage } : this.acknowledgement(req);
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

class CountingUploadGate extends UploadConcurrencyGate {
    tryAcquireCalls = 0;

    override async tryAcquire(directory: string): Promise<(() => Promise<void>) | null> {
        this.tryAcquireCalls += 1;
        return await super.tryAcquire(directory);
    }
}

interface BuildOpts {
    transport?: FakeTransport;
    stagingDir?: string;
    auth?: AuthConfig;
    composePreBodyAuth?: boolean;
    allowLocalAdmin?: boolean;
    uploadGate?: UploadConcurrencyGate;
    uploadTimeoutMs?: number;
    groupIconMaxBytes?: number;
    imageValidator?: GroupIconImageValidator;
    stageFile?: GroupIconRoutesDeps["stageFile"];
    routeLogger?: Logger;
    idempotency?: IdempotencyCache<unknown>;
    chatReader?: GroupIconRoutesDeps["chatReader"];
    /** Keep accepted staging in place when a test is specifically exercising handoff retention. */
    retainDeferred?: boolean;
    /** The multipart plugin's file limit (1 KiB here; production's is far above the route's own cap). */
    multipartFileSize?: number;
}

const TEST_IMAGE_RESULT: ValidatedGroupIcon = {
    type: "png",
    extension: "png",
    mimeType: "image/png",
    width: 1,
    height: 1
};
/** Unrelated route tests exercise upload lifecycle without paying a decoder cost for placeholder bytes. */
const acceptTestImage: GroupIconImageValidator = {
    validate: async () => TEST_IMAGE_RESULT
};

async function buildApp(opts: BuildOpts = {}): Promise<{ app: FastifyInstance; transport: FakeTransport }> {
    const app = Fastify();
    app.register(fastifyMultipart, {
        throwFileSizeLimit: false,
        limits: { fileSize: opts.multipartFileSize ?? 1024, files: 1, fields: 20 }
    });
    const transport = opts.transport ?? new FakeTransport();
    const groupPhoto = new HelperIMessageGroupPhotoSender(transport, true);
    const ledgerDirectory = opts.idempotency ? undefined : tmpDir();
    const idempotency =
        opts.idempotency ??
        new IdempotencyCache<unknown>({
            persistence: new SqliteIdempotencyStore(
                path.join(ledgerDirectory!, "group-photo-idempotency.db"),
                () => true
            )
        });
    const uploadGate = opts.uploadGate ?? new UploadConcurrencyGate();
    if (!opts.retainDeferred) {
        const deferReservation = uploadGate.deferReservationUntilCleanup.bind(uploadGate);
        uploadGate.deferReservationUntilCleanup = async (stagingPath, reservation) => {
            await deferReservation(stagingPath, reservation);
            fs.rmSync(stagingPath, { recursive: true, force: true });
            await uploadGate.noteStagingPathCleaned(stagingPath);
        };
    }
    if (ledgerDirectory) {
        app.addHook("onClose", async () => {
            idempotency.close();
            fs.rmSync(ledgerDirectory, { recursive: true, force: true });
        });
    }
    const auth = opts.auth ?? { password: "pw" };
    if (opts.composePreBodyAuth) {
        mountFastify(app, new OperationRegistry(), { logger, auth, allowLocalAdmin: opts.allowLocalAdmin });
    }
    mountGroupIconRoute(app, {
        groupPhoto,
        chatReader:
            opts.chatReader ??
            ({
                getChatByGuid: guid => ({ ROWID: 1, guid, service_name: "iMessage", style: 43 }),
                getParticipants: () =>
                    new Map([
                        [
                            1,
                            [
                                { id: "+15550000001", service: "iMessage" },
                                { id: "+15550000002", service: "iMessage" }
                            ]
                        ]
                    ])
            } satisfies GroupIconRoutesDeps["chatReader"]),
        idempotency,
        auth,
        logger: opts.routeLogger ?? logger,
        uploadGate,
        uploadTimeoutMs: opts.uploadTimeoutMs,
        groupIconMaxBytes: opts.groupIconMaxBytes,
        imageValidator: opts.imageValidator ?? acceptTestImage,
        stageFile: opts.stageFile,
        imessageStagingDir: opts.stagingDir
    });
    await app.ready();
    return { app, transport };
}

const BOUNDARY = "----bbd-icon-boundary";
const VALID_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg==",
    "base64"
);
const VALID_JPEG = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAIAAgMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APuv9m/wH4a1L9nj4XXd34d0m6u7jwtpcs089jE8kjtaRFmZiuSSSSSeua6+KOHsmpZ9j6dPB0lFVqqSVOCSSnKyStsfP1MlyvHzeMxmFp1KtR80pShGUpSlrKUpNNuTbbbbbbd2f//Z",
    "base64"
);

/** Hand-rolled multipart body: text fields first, then the `icon` file, matching the retained contract. */
function multipartBody(
    fields: Record<string, string>,
    file?: { name: string; mime: string; data: string | Buffer },
    includeDefaultTempGuid = true
): Buffer {
    const body: Buffer[] = [];
    const routedFields =
        includeDefaultTempGuid && fields.tempGuid === undefined
            ? { tempGuid: `group-photo-test-${++multipartTempGuid}`, ...fields }
            : fields;
    for (const [k, v] of Object.entries(routedFields)) {
        body.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    }
    if (file) {
        body.push(
            Buffer.from(
                `--${BOUNDARY}\r\nContent-Disposition: form-data; name="icon"; filename="${file.name}"\r\n` +
                    `Content-Type: ${file.mime}\r\n\r\n`
            )
        );
        body.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data));
        body.push(Buffer.from("\r\n"));
    }
    body.push(Buffer.from(`--${BOUNDARY}--\r\n`));
    return Buffer.concat(body);
}

let multipartTempGuid = 0;

/** Multipart prefix with an open file part for malformed, stalled, and aborted requests. */
function partialMultipartBody(
    fields: Record<string, string>,
    file: { name: string; mime: string; data: string | Buffer }
): Buffer {
    const complete = multipartBody(fields, file);
    const closing = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
    return complete.subarray(0, complete.length - closing.length);
}

function stagedIconDirs(stagingDir: string): string[] {
    try {
        return fs.readdirSync(stagingDir).filter(name => name.startsWith("gator-icon-"));
    } catch {
        return [];
    }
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

interface PartialUploadOutcome {
    statusCode?: number;
    body?: string;
    connection?: string;
    error?: Error;
}

function startPartialUpload(
    app: FastifyInstance,
    payload = partialMultipartBody({}, { name: "partial.png", mime: "image/png", data: "PARTIAL" }),
    guid = "c"
): { request: ClientRequest; outcome: Promise<PartialUploadOutcome> } {
    const address = app.server.address();
    assert.ok(address && typeof address === "object", "app must be listening before a partial upload starts");
    let request!: ClientRequest;
    const outcome = new Promise<PartialUploadOutcome>(resolve => {
        request = httpRequest(
            {
                host: "127.0.0.1",
                port: address.port,
                method: "POST",
                path: url(guid),
                headers: { ...MULTIPART_HEADERS, "transfer-encoding": "chunked" }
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
    request.write(payload);
    return { request, outcome };
}

/** Send a complete request without Content-Length so reservation grows with streamed file bytes. */
function sendChunkedUpload(app: FastifyInstance, fileData: string): Promise<PartialUploadOutcome> {
    const address = app.server.address();
    assert.ok(address && typeof address === "object", "app must be listening before a chunked upload starts");
    return new Promise(resolve => {
        const request = httpRequest(
            {
                host: "127.0.0.1",
                port: address.port,
                method: "POST",
                path: url("c"),
                headers: { ...MULTIPART_HEADERS, "transfer-encoding": "chunked" }
            },
            response => {
                const chunks: Buffer[] = [];
                response.on("data", chunk => chunks.push(Buffer.from(chunk)));
                response.on("end", () =>
                    resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") })
                );
            }
        );
        request.on("error", error => resolve({ error }));
        request.end(multipartBody({}, { name: "chunked.png", mime: "image/png", data: fileData }));
    });
}

const MULTIPART_HEADERS = {
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    authorization: "Bearer pw"
};
const url = (guid: string) => {
    const routedGuid = /^(?:rcs;|iMessage;\+;)/iu.test(guid) ? guid : `iMessage;+;${guid}`;
    return `/api/v1/chat/${encodeURIComponent(routedGuid)}/icon`;
};

test("SET group icon staging-root failure logs safe metadata without retaining its private path", async () => {
    const parent = tmpDir();
    const stagingPath = path.join(parent, GROUP_ICON_PRIVATE_CANARIES[1]);
    fs.writeFileSync(stagingPath, GROUP_ICON_PRIVATE_CANARIES[2]);
    const capture = makeGroupIconLogCapture();
    const { app, transport } = await buildApp({ stagingDir: stagingPath, routeLogger: capture.logger });
    try {
        const response = await app.inject({
            method: "POST",
            url: url(GROUP_ICON_PRIVATE_CANARIES[0]),
            headers: MULTIPART_HEADERS,
            payload: multipartBody(
                {},
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            )
        });

        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "staging_check_failed");
        assert.equal(response.json().error.message, "upload staging directory is unavailable");
        assert.equal(transport.sends, 0);
        assertReviewedGroupIconLogs(capture, [
            {
                level: "error",
                message: "group icon staging initialization failed; code=EEXIST errno=-17"
            }
        ]);
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("SET group icon sends the dedicated command by path and retains accepted staging for the sweeper", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({ stagingDir, uploadGate, retainDeferred: true });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("chat1"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "pic.png", mime: "image/png", data: "PNGBYTES" })
        });
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.json().data, { updated: true, guid: "iMessage;+;chat1", operation: "set" });
        assert.equal(transport.lastRequest?.action, "set-narrow-group-photo");
        const data = transport.lastRequest?.data as Record<string, unknown>;
        assert.equal(data.chatGuid, "iMessage;+;chat1");
        const sentPath = String(data.filePath);
        assert.ok(
            sentPath.startsWith(`${fs.realpathSync(stagingDir)}${path.sep}`),
            `helper path ${sentPath} is inside the staging dir`
        );
        assert.equal(fs.existsSync(sentPath), true, "the accepted handoff stays readable for imagent");
        assert.equal(stagedIconDirs(stagingDir).length, 1);
        assert.equal(uploadGate.reservedBytes, Buffer.byteLength("PNGBYTES"));
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon replays one durable acknowledgement after the idempotency ledger reopens", async () => {
    const stagingDir = tmpDir();
    const ledgerDirectory = tmpDir();
    const tempGuid = "durable-group-photo-attempt";
    const request = () => ({
        method: "POST" as const,
        url: url("durable-replay-group"),
        headers: MULTIPART_HEADERS,
        payload: multipartBody({ tempGuid }, { name: "same.png", mime: "image/png", data: "SAME-GROUP-PHOTO" })
    });

    const firstLedger = composeSendIdempotency({ directory: ledgerDirectory, ttlMs: 5 * 60_000 });
    const firstTransport = new FakeTransport();
    const first = await buildApp({
        stagingDir,
        transport: firstTransport,
        idempotency: firstLedger.send
    });
    try {
        const response = await first.app.inject(request());
        assert.equal(response.statusCode, 200);
        assert.equal(firstTransport.sends, 1);
    } finally {
        await first.app.close();
        firstLedger.close();
    }

    const reopenedLedger = composeSendIdempotency({ directory: ledgerDirectory, ttlMs: 5 * 60_000 });
    const replayTransport = new FakeTransport();
    const replay = await buildApp({
        stagingDir,
        transport: replayTransport,
        idempotency: reopenedLedger.send
    });
    try {
        const response = await replay.app.inject(request());
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.json().data, {
            updated: true,
            guid: "iMessage;+;durable-replay-group",
            operation: "set"
        });
        assert.equal(replayTransport.sends, 0, "the reopened durable success skips helper dispatch");
    } finally {
        await replay.app.close();
        reopenedLedger.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.rmSync(ledgerDirectory, { recursive: true, force: true });
    }
});

test("SET group icon proves a unique iMessage group roster before accepting upload bytes", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new CountingUploadGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        chatReader: {
            getChatByGuid: guid => ({ ROWID: 7, guid, service_name: "iMessage", style: 43 }),
            getParticipants: () =>
                new Map([
                    [
                        7,
                        [
                            { id: "+15550000001", service: "iMessage" },
                            { id: "+15550000001", service: "iMessage" }
                        ]
                    ]
                ])
        }
    });
    try {
        const response = await app.inject({
            method: "POST",
            url: url("ambiguous-roster"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" })
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "imessage_group_photo_unavailable");
        assert.equal(uploadGate.tryAcquireCalls, 0, "participant proof runs before upload admission");
        assert.equal(transport.sends, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon authenticates before classifying an RCS target", async () => {
    const parent = tmpDir();
    const unusableStagingRoot = path.join(parent, GROUP_ICON_PRIVATE_CANARIES[1]);
    fs.writeFileSync(unusableStagingRoot, GROUP_ICON_PRIVATE_CANARIES[2]);
    const uploadGate = new CountingUploadGate();
    const capture = makeGroupIconLogCapture();
    const { app, transport } = await buildApp({
        stagingDir: unusableStagingRoot,
        uploadGate,
        routeLogger: capture.logger
    });
    try {
        const response = await app.inject({
            method: "POST",
            url: url(`RCS;-;${GROUP_ICON_PRIVATE_CANARIES[0]}`),
            headers: { "content-type": "application/json" },
            // Malformed on purpose: auth must win before Fastify attempts body parsing.
            payload: `{"private":"${GROUP_ICON_PRIVATE_CANARIES[2]}`
        });

        assert.equal(response.statusCode, 401);
        assert.equal(response.headers.connection, "close");
        assert.deepEqual(response.json(), { status: 401, message: "Unauthorized" });
        assert.equal(uploadGate.tryAcquireCalls, 0);
        assert.equal(transport.sends, 0);
        assert.equal(fs.readFileSync(unusableStagingRoot, "utf8"), GROUP_ICON_PRIVATE_CANARIES[2]);
        assertReviewedGroupIconLogs(capture, []);
        for (const canary of GROUP_ICON_PRIVATE_CANARIES) {
            assert.equal(response.body.includes(canary), false, `private canary leaked into response: ${canary}`);
        }
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("SET group icon rejects uppercase and lowercase RCS targets before body or upload work", async () => {
    const parent = tmpDir();
    const unusableStagingRoot = path.join(parent, GROUP_ICON_PRIVATE_CANARIES[1]);
    fs.writeFileSync(unusableStagingRoot, GROUP_ICON_PRIVATE_CANARIES[2]);
    const uploadGate = new CountingUploadGate();
    const capture = makeGroupIconLogCapture();
    const { app, transport } = await buildApp({
        stagingDir: unusableStagingRoot,
        uploadGate,
        routeLogger: capture.logger
    });
    try {
        for (const prefix of ["RCS;-;", "rcs;-;"]) {
            const response = await app.inject({
                method: "POST",
                url: url(`${prefix}${GROUP_ICON_PRIVATE_CANARIES[0]}`),
                headers: {
                    authorization: "Bearer pw",
                    "content-type": "application/json"
                },
                // A handler-level guard would lose to Fastify's malformed-JSON 400.
                payload: `{"private":"${GROUP_ICON_PRIVATE_CANARIES[2]}`
            });

            assert.equal(response.statusCode, 400);
            assert.equal(response.headers.connection, "close");
            assert.deepEqual(response.json(), {
                status: 400,
                message: "Bad Request",
                error: {
                    type: "unsupported_rcs_action",
                    retryable: false,
                    message: "This action is not supported for RCS."
                }
            });
            for (const canary of GROUP_ICON_PRIVATE_CANARIES) {
                assert.equal(response.body.includes(canary), false, `private canary leaked into response: ${canary}`);
            }
        }

        assert.equal(uploadGate.tryAcquireCalls, 0, "RCS rejection precedes upload admission");
        assert.equal(transport.sends, 0, "RCS rejection never reaches the iMessage helper");
        assert.equal(fs.readFileSync(unusableStagingRoot, "utf8"), GROUP_ICON_PRIVATE_CANARIES[2]);
        assert.deepEqual(stagedIconDirs(parent), [], "RCS rejection creates no staging directory");
        assertReviewedGroupIconLogs(capture, []);
    } finally {
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("SET group icon closes an authenticated open RCS upload before EOF or upload work", async () => {
    const parent = tmpDir();
    const unusableStagingRoot = path.join(parent, GROUP_ICON_PRIVATE_CANARIES[1]);
    fs.writeFileSync(unusableStagingRoot, GROUP_ICON_PRIVATE_CANARIES[2]);
    const uploadGate = new CountingUploadGate();
    const capture = makeGroupIconLogCapture();
    const { app, transport } = await buildApp({
        stagingDir: unusableStagingRoot,
        uploadGate,
        routeLogger: capture.logger
    });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        upload = startPartialUpload(
            app,
            partialMultipartBody(
                {},
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            ),
            `rcs;-;${GROUP_ICON_PRIVATE_CANARIES[0]}`
        );
        assert.equal(upload.request.writableEnded, false, "the authenticated multipart request remains open");

        const outcome = await within("the pre-EOF RCS group-icon rejection", upload.outcome);
        assert.equal(outcome.error, undefined);
        assert.equal(outcome.statusCode, 400, outcome.body);
        assert.equal(outcome.connection, "close");
        assert.equal(upload.request.writableEnded, false, "the response arrived before client EOF");
        assert.deepEqual(JSON.parse(outcome.body ?? "{}"), {
            status: 400,
            message: "Bad Request",
            error: {
                type: "unsupported_rcs_action",
                retryable: false,
                message: "This action is not supported for RCS."
            }
        });
        for (const canary of GROUP_ICON_PRIVATE_CANARIES) {
            assert.equal(
                (outcome.body ?? "").includes(canary),
                false,
                `private canary leaked into response: ${canary}`
            );
        }
        await waitUntil("the server to close the unread RCS icon request", () => upload?.request.destroyed === true);
        assert.equal(uploadGate.tryAcquireCalls, 0, "RCS rejection precedes upload admission");
        assert.equal(transport.sends, 0, "RCS rejection never reaches the iMessage helper");
        assert.equal(fs.readFileSync(unusableStagingRoot, "utf8"), GROUP_ICON_PRIVATE_CANARIES[2]);
        assert.deepEqual(stagedIconDirs(parent), [], "RCS rejection creates no staging directory");
        assertReviewedGroupIconLogs(capture, []);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("SET group icon contains deferred-reservation and slot release failures without changing a successful response", async () => {
    const stagingDir = tmpDir();
    const capture = makeGroupIconLogCapture();
    const uploadGate = new CleanupFailureGate(privateGroupIconError("ENOSPC"), privateGroupIconError("EIO"));
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        routeLogger: capture.logger
    });
    try {
        const response = await app.inject({
            method: "POST",
            url: url(GROUP_ICON_PRIVATE_CANARIES[0]),
            headers: MULTIPART_HEADERS,
            payload: multipartBody(
                {},
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            )
        });

        assert.equal(response.statusCode, 200);
        assert.equal(response.json().data.updated, true);
        assert.equal(transport.sends, 1);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
        assertReviewedGroupIconLogs(capture, [
            {
                level: "warn",
                message: "group icon staging deferral failed; folder=retained; code=ENOSPC errno=5"
            },
            {
                level: "warn",
                message: "group icon upload slot release failed; code=EIO errno=5"
            }
        ]);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon fully decodes JPEG/PNG magic and gives the helper a canonical extension", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        imageValidator: new DecodingGroupIconImageValidator()
    });
    const send = (name: string, mime: string, data: Buffer) =>
        app.inject({
            method: "POST",
            url: url("iMessage;-;chat1"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name, mime, data })
        });

    try {
        const png = await send("misleading.svg", "image/svg+xml", VALID_PNG);
        assert.equal(png.statusCode, 200, "verified byte content, not the claimed MIME, decides the type");
        const pngPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.equal(path.basename(pngPath), "group-icon.png");
        assert.equal(fs.existsSync(pngPath), false);

        const jpeg = await send("misleading.png", "image/png", VALID_JPEG);
        assert.equal(jpeg.statusCode, 200);
        const jpegPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.equal(path.basename(jpegPath), "group-icon.jpg");
        assert.equal(fs.existsSync(jpegPath), false);

        assert.equal(transport.sends, 2);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon rejects active, animated, and non-image formats before helper dispatch", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        imageValidator: new DecodingGroupIconImageValidator()
    });
    const interlacedPng = Buffer.from(VALID_PNG);
    interlacedPng[28] = 1;
    const highDepthPng = Buffer.from(VALID_PNG);
    highDepthPng[24] = 16;
    const animationControlChunk = Buffer.alloc(20);
    animationControlChunk.writeUInt32BE(8, 0);
    animationControlChunk.write("acTL", 4, "ascii");
    animationControlChunk.writeUInt32BE(2, 8);
    const animatedPng = Buffer.concat([VALID_PNG.subarray(0, 33), animationControlChunk, VALID_PNG.subarray(33)]);
    const rejected = [
        { name: "active.svg", mime: "image/svg+xml", data: Buffer.from('<svg onload="alert(1)"/>') },
        { name: "animated.gif", mime: "image/gif", data: Buffer.from("GIF89a") },
        { name: "animated.png", mime: "image/png", data: animatedPng },
        {
            name: "camera.heic",
            mime: "image/heic",
            data: Buffer.from("00000018667479706865696300000000686569636d696631", "hex")
        },
        { name: "spoofed.png", mime: "image/png", data: Buffer.from("not an image") },
        { name: "interlaced.png", mime: "image/png", data: interlacedPng },
        { name: "high-depth.png", mime: "image/png", data: highDepthPng }
    ];

    try {
        for (const image of rejected) {
            const response = await app.inject({
                method: "POST",
                url: url("c"),
                headers: MULTIPART_HEADERS,
                payload: multipartBody({}, image)
            });
            assert.equal(response.statusCode, 400);
            assert.equal(response.json().error.type, "unsupported_group_icon_type");
            assert.equal(response.json().error.retryable, false);
            assert.deepEqual(stagedIconDirs(stagingDir), []);
            assert.equal(uploadGate.reservedBytes, 0);
        }
        assert.equal(transport.sends, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon rejects corrupt JPEG/PNG bytes that have valid image magic", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        imageValidator: new DecodingGroupIconImageValidator()
    });
    // Preserve valid signatures, dimensions, chunk framing, and final markers so only a REAL decode
    // catches these mutations (header sniffing alone would accept both).
    const corruptPng = Buffer.from(VALID_PNG);
    const idatTypeOffset = corruptPng.indexOf(Buffer.from("IDAT"));
    assert.notEqual(idatTypeOffset, -1);
    const idatDataOffset = idatTypeOffset + 4;
    corruptPng[idatDataOffset] = corruptPng[idatDataOffset]! ^ 0xff;
    const corruptJpeg = Buffer.from(VALID_JPEG);
    const scanMarkerOffset = corruptJpeg.indexOf(Buffer.from([0xff, 0xda]));
    assert.notEqual(scanMarkerOffset, -1);
    const scanDataOffset = scanMarkerOffset + 2 + corruptJpeg.readUInt16BE(scanMarkerOffset + 2);
    corruptJpeg.fill(0xff, scanDataOffset, corruptJpeg.length - 2);
    const pngPolyglot = Buffer.concat([VALID_PNG, Buffer.from("<svg/>")]);
    const jpegPolyglot = Buffer.concat([VALID_JPEG, Buffer.from("<svg/>"), Buffer.from([0xff, 0xd9])]);
    const truncatedPng = VALID_PNG.subarray(0, VALID_PNG.length - 12);
    const truncatedJpeg = VALID_JPEG.subarray(0, VALID_JPEG.length - 2);
    const corruptImages = [corruptPng, corruptJpeg, pngPolyglot, jpegPolyglot, truncatedPng, truncatedJpeg];

    try {
        for (const data of corruptImages) {
            const response = await app.inject({
                method: "POST",
                url: url("c"),
                headers: MULTIPART_HEADERS,
                payload: multipartBody({}, { name: "corrupt.bin", mime: "application/octet-stream", data })
            });
            assert.equal(response.statusCode, 400);
            assert.equal(response.json().error.type, "invalid_group_icon");
            assert.equal(response.json().error.retryable, false);
            assert.deepEqual(stagedIconDirs(stagingDir), []);
            assert.equal(uploadGate.reservedBytes, 0);
        }
        assert.equal(transport.sends, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon rejects excessive dimensions before decompression and releases staging", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        imageValidator: new DecodingGroupIconImageValidator()
    });
    const pngDimensionBomb = Buffer.from(VALID_PNG);
    pngDimensionBomb.writeUInt32BE(5_000, 16);
    pngDimensionBomb.writeUInt32BE(4_000, 20);
    const jpegDimensionBomb = Buffer.from(VALID_JPEG);
    const jpegFrameOffset = jpegDimensionBomb.indexOf(Buffer.from([0xff, 0xc0]));
    assert.notEqual(jpegFrameOffset, -1);
    jpegDimensionBomb.writeUInt16BE(4_000, jpegFrameOffset + 5);
    jpegDimensionBomb.writeUInt16BE(5_000, jpegFrameOffset + 7);

    try {
        for (const data of [pngDimensionBomb, jpegDimensionBomb]) {
            const response = await app.inject({
                method: "POST",
                url: url("c"),
                headers: MULTIPART_HEADERS,
                payload: multipartBody({}, { name: "huge.bin", mime: "application/octet-stream", data })
            });
            assert.equal(response.statusCode, 413);
            assert.equal(response.json().error.type, "group_icon_dimensions_too_large");
            assert.equal(response.json().error.retryable, false);
            assert.deepEqual(stagedIconDirs(stagingDir), []);
            assert.equal(uploadGate.reservedBytes, 0);
        }
        assert.equal(transport.sends, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

/** SOI, a baseline frame of `width` x `height` claiming `channels` full-size channels, one empty scan, EOI. */
function jpegClaimingChannels(width: number, height: number, channels: number): Buffer {
    const frame = Buffer.alloc(10 + 3 * channels);
    frame.writeUInt16BE(0xffc0, 0);
    frame.writeUInt16BE(8 + 3 * channels, 2);
    frame[4] = 8;
    frame.writeUInt16BE(height, 5);
    frame.writeUInt16BE(width, 7);
    frame[9] = channels;
    for (let channel = 0; channel < channels; channel += 1) {
        frame[10 + 3 * channel] = channel;
        frame[11 + 3 * channel] = 0x11;
    }
    const scan = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x00, 0x00, 0x00, 0x3f, 0x00, 0x00]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), frame, scan, Buffer.from([0xff, 0xd9])]);
}

test("a JPEG claiming a channel count jpeg-js cannot draw is refused before the decoder runs", async () => {
    // A 790-byte file claiming 255 full-size channels once made jpeg-js set aside over 1 GiB first.
    const decode = mock.method(jpeg, "decode");
    const corrupt = (error: unknown) => error instanceof GroupIconImageError && error.type === "invalid_group_icon";
    try {
        const validator = new DecodingGroupIconImageValidator();
        for (const channels of [0, 2, 5, 255]) {
            await assert.rejects(validator.validate(jpegClaimingChannels(4_000, 4_000, channels)), corrupt);
        }
        // The size check still answers first, as before.
        await assert.rejects(
            validator.validate(jpegClaimingChannels(4_001, 4_000, 255)),
            (error: unknown) => error instanceof GroupIconImageError && error.type === "group_icon_dimensions_too_large"
        );
        assert.equal(decode.mock.callCount(), 0);

        // The same file claiming three channels does reach the decoder, which refuses its empty scan.
        await assert.rejects(validator.validate(jpegClaimingChannels(16, 16, 3)), corrupt);
        assert.equal(decode.mock.callCount(), 1);
    } finally {
        decode.mock.restore();
    }
});

test("an explicit JPEG memory limit wins over the one worked out from the pixel cap (link previews keep 64 MiB)", async () => {
    // jpeg-js writes 4:4:4, so this 2,000 x 2,000 picture (4 MP, the preview pixel cap) needs about
    // 80 MiB of the decoder's memory limit: inside the 4 MP default, over the previews' 64 MiB.
    const width = 2_000;
    const height = 2_000;
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = i & 0xff;
        rgba[i + 1] = (i >> 8) & 0xff;
        rgba[i + 2] = (i >> 16) & 0xff;
        rgba[i + 3] = 0xff;
    }
    const picture = jpeg.encode({ data: rgba, width, height }, 50).data;
    const limits = { maxInputBytes: 20 * 1024 * 1024, maxPixels: 4_000_000, maxDimension: 4_096 };

    const derived = await new DecodingGroupIconImageValidator(limits).validate(picture);
    assert.equal(derived.type, "jpeg");
    await assert.rejects(
        new DecodingGroupIconImageValidator({ ...limits, jpegMemoryLimitMb: 64 }).validate(picture),
        (error: unknown) => error instanceof GroupIconImageError && error.type === "invalid_group_icon"
    );
    assert.throws(() => new DecodingGroupIconImageValidator({ jpegMemoryLimitMb: 0 }), RangeError);
});

test("SET group icon accepts a 16-megapixel JPEG and refuses one just over the pixel cap", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        multipartFileSize: GROUP_ICON_MAX_BYTES,
        imageValidator: new DecodingGroupIconImageValidator()
    });
    // jpeg-js writes every channel at full resolution (4:4:4), so decoding the 16 MP picture needs
    // 321 MiB of the decoder's memory limit; the old fixed 192 MiB refused it as corrupt.
    const width = 4_000;
    const rgba = Buffer.alloc(width * 4_001 * 4);
    for (let y = 0; y < 4_001; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const offset = (y * width + x) * 4;
            rgba[offset] = x & 0xff;
            rgba[offset + 1] = y & 0xff;
            rgba[offset + 2] = (x + y) & 0xff;
            rgba[offset + 3] = 0xff;
        }
    }
    const jpegOfHeight = (height: number) => jpeg.encode({ data: rgba, width, height }, 50).data;
    const send = (data: Buffer) =>
        app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "photo.jpg", mime: "image/jpeg", data })
        });

    try {
        const atCap = await send(jpegOfHeight(4_000)); // 4,000 x 4,000: exactly 16,000,000 pixels
        assert.equal(atCap.statusCode, 200, atCap.body);
        const jpegPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.equal(path.basename(jpegPath), "group-icon.jpg");

        const overCap = await send(jpegOfHeight(4_001)); // one more row: 16,004,000 pixels
        assert.equal(overCap.statusCode, 413);
        assert.equal(overCap.json().error.type, "group_icon_dimensions_too_large");
        assert.equal(overCap.json().error.retryable, false);

        assert.equal(transport.sends, 1);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a path-traversal filename stays inside staging and is replaced by the verified extension", async () => {
    const stagingDir = tmpDir();
    const { app, transport } = await buildApp({ stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "../../evil.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 200);
        // The helper request captured the (already-cleaned-up) staged path; assert on its shape.
        const sentPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.ok(
            sentPath.startsWith(`${fs.realpathSync(stagingDir)}${path.sep}`),
            "file did not escape the staging dir"
        );
        assert.equal(path.basename(sentPath), "group-icon.png");
    } finally {
        await app.close();
    }
});

test(
    "group-icon validation rejects a final-file symlink replacement without reading the canary",
    {
        skip: process.platform === "darwin" ? false : "macOS staging hardening test"
    },
    async () => {
        const stagingDir = tmpDir();
        const canaryDir = tmpDir();
        const canary = path.join(canaryDir, "secret.txt");
        fs.writeFileSync(canary, "never-decode-this");
        let validateCalls = 0;
        const { app, transport } = await buildApp({
            stagingDir,
            imageValidator: {
                validate: async () => {
                    validateCalls += 1;
                    return TEST_IMAGE_RESULT;
                }
            },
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
                url: url("c"),
                headers: MULTIPART_HEADERS,
                payload: multipartBody({}, { name: "icon.png", mime: "image/png", data: VALID_PNG })
            });
            assert.equal(response.statusCode, 500);
            assert.equal(validateCalls, 0);
            assert.equal(transport.sends, 0);
            assert.equal(fs.readFileSync(canary, "utf8"), "never-decode-this");
        } finally {
            await app.close();
            fs.rmSync(stagingDir, { recursive: true, force: true });
            fs.rmSync(canaryDir, { recursive: true, force: true });
        }
    }
);

test("SET group icon rejects a request with no file part (400)", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({})
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /no file part/);
    } finally {
        await app.close();
    }
});

test("SET group icon rejects a non-multipart body (400)", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: { "content-type": "application/json", authorization: "Bearer pw" },
            payload: JSON.stringify({})
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /multipart/);
    } finally {
        await app.close();
    }
});

test("SET group icon: over-limit file → 400", async () => {
    const stagingDir = tmpDir();
    const { app } = await buildApp({
        stagingDir,
        uploadGate: new UploadConcurrencyGate(1)
    });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "big.png", mime: "image/png", data: "x".repeat(2048) })
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /maximum size/);
        assert.deepEqual(stagedIconDirs(stagingDir), [], "the 400 response waits for oversized-file cleanup");

        const retry = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "ok.png", mime: "image/png", data: "OK" })
        });
        assert.equal(retry.statusCode, 200, "an immediate retry sees the released upload slot");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: malformed multipart → 400 with immediate cleanup", async () => {
    const stagingDir = tmpDir();
    const { app } = await buildApp({ stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: partialMultipartBody({}, { name: "bad.png", mime: "image/png", data: "PARTIAL" })
        });
        assert.equal(res.statusCode, 400);
        assert.equal(res.json().error.type, "malformed_multipart");
        assert.deepEqual(stagedIconDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon rejects a truncated part header after a cleanly-ended file", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    let markFileStaged!: () => void;
    const fileStaged = new Promise<void>(resolve => {
        markFileStaged = resolve;
    });
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            const staged = await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
            markFileStaged();
            return staged;
        }
    });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const complete = multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" });
        const closing = Buffer.from(`--${BOUNDARY}--\r\n`);
        const throughNextBoundary = Buffer.concat([
            complete.subarray(0, complete.length - closing.length),
            Buffer.from(`--${BOUNDARY}\r\n`)
        ]);
        upload = startPartialUpload(app, throughNextBoundary);
        await within("group icon file staging", fileStaged);
        upload.request.end('Content-Disposition: form-data; name="unfinished');

        const outcome = await within("group icon malformed trailing-part response", upload.outcome);
        assert.equal(outcome.statusCode, 400, outcome.body);
        assert.equal(outcome.connection, "close");
        assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "malformed_multipart");
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);

        const retry = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "retry.png", mime: "image/png", data: "OK" })
        });
        assert.equal(retry.statusCode, 200);
        assert.equal(transport.sends, 1);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon closes an open request with an invalid filename and a stable 400", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({ stagingDir, uploadGate });
    let upload: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        upload = startPartialUpload(
            app,
            partialMultipartBody({}, { name: "bad\0icon.png", mime: "image/png", data: "OPEN" })
        );
        const outcome = await within("invalid group-icon filename response", upload.outcome);
        assert.equal(outcome.statusCode, 400, outcome.body);
        assert.equal(outcome.connection, "close");
        const body = JSON.parse(outcome.body ?? "{}");
        assert.equal(body.error.type, "invalid_filename");
        assert.equal(body.error.message, "upload filename is invalid");
        assert.equal((outcome.body ?? "").includes(fs.realpathSync(stagingDir)), false);
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
        await waitUntil("the server to close the unread icon request", () => upload?.request.destroyed === true);

        const retry = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "retry.png", mime: "image/png", data: "OK" })
        });
        assert.equal(retry.statusCode, 200);
        assert.equal(transport.sends, 1);
    } finally {
        upload?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: a second field or a second file returns a stable 413 multipart_limit", async () => {
    const stagingDir = tmpDir();
    const { app, transport } = await buildApp({ stagingDir });
    try {
        const tooManyFields = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ extra: "x" }, { name: "icon.png", mime: "image/png", data: "ICON" })
        });
        assert.equal(tooManyFields.statusCode, 413);
        assert.equal(tooManyFields.headers.connection, "close");
        assert.deepEqual(tooManyFields.json(), {
            status: 413,
            message: "Payload Too Large",
            error: { type: "multipart_limit", retryable: false, message: "multipart upload exceeds the fields limit" }
        });

        const iconPart = (filename: string): string =>
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="icon"; filename="${filename}"\r\n` +
            "Content-Type: image/png\r\n\r\nICON\r\n";
        const tooManyFiles = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload:
                `--${BOUNDARY}\r\nContent-Disposition: form-data; name="tempGuid"\r\n\r\ntwo-icons\r\n` +
                iconPart("one.png") +
                iconPart("two.png") +
                `--${BOUNDARY}--\r\n`
        });
        assert.equal(tooManyFiles.statusCode, 413);
        assert.equal(tooManyFiles.headers.connection, "close");
        assert.deepEqual(tooManyFiles.json(), {
            status: 413,
            message: "Payload Too Large",
            error: { type: "multipart_limit", retryable: false, message: "multipart upload exceeds the files limit" }
        });

        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: low staging free space fails before writing and recovers cleanly", async () => {
    const stagingDir = tmpDir();
    let availableBytes = 50;
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 1_024,
        minFreeBytes: 100,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => availableBytes
    });
    const { app, transport } = await buildApp({ stagingDir, uploadGate });
    const send = () =>
        app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" })
        });
    try {
        const lowSpace = await send();
        assert.equal(lowSpace.statusCode, 503);
        assert.equal(lowSpace.json().error.type, "staging_space_low");
        assert.equal(lowSpace.json().error.retryable, true);
        assert.equal(lowSpace.headers.connection, "close");
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);

        availableBytes = 10_000;
        assert.equal((await send()).statusCode, 200);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: a competing byte reservation returns retryable staging_quota_exceeded", async () => {
    const stagingDir = tmpDir();
    const payload = multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" });
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 2,
        maxReservedBytes: payload.length,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const blocker = await uploadGate.reserveStaging(stagingDir, 1);
    const { app, transport } = await buildApp({ stagingDir, uploadGate });
    const send = () => app.inject({ method: "POST", url: url("c"), headers: MULTIPART_HEADERS, payload });
    try {
        const busy = await send();
        assert.equal(busy.statusCode, 503);
        assert.equal(busy.json().error.type, "staging_quota_exceeded");
        assert.equal(busy.json().error.retryable, true);
        assert.equal(busy.headers.connection, "close");
        assert.equal(transport.sends, 0);
        assert.equal(uploadGate.reservedBytes, 1);

        await blocker.release();
        assert.equal((await send()).statusCode, 200);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await blocker.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon reclaims an old attachment reservation before using the shared quota", async () => {
    const stagingDir = tmpDir();
    const payload = multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" });
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: payload.length,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const oldAttachmentDir = path.join(stagingDir, "gator-upload-old");
    fs.mkdirSync(oldAttachmentDir);
    fs.writeFileSync(path.join(oldAttachmentDir, "old.bin"), "X");
    const old = new Date(Date.now() - 16 * 60 * 1000);
    fs.utimesSync(oldAttachmentDir, old, old);
    const oldReservation = await uploadGate.reserveStaging(stagingDir, 1);
    await uploadGate.deferReservationUntilCleanup(oldAttachmentDir, oldReservation);

    const { app } = await buildApp({ stagingDir, uploadGate, uploadTimeoutMs: 5_000 });
    try {
        const response = await app.inject({ method: "POST", url: url("c"), headers: MULTIPART_HEADERS, payload });
        assert.equal(response.statusCode, 200);
        assert.equal(fs.existsSync(oldAttachmentDir), false);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await oldReservation.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: unknown-length streaming cannot cross the shared staging quota", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 8,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    const { app, transport } = await buildApp({ stagingDir, uploadGate });
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const tooLarge = await within("chunked quota response", sendChunkedUpload(app, "123456789"));
            assert.equal(tooLarge.error, undefined);
            assert.equal(tooLarge.statusCode, 413, tooLarge.body);
            assert.equal(JSON.parse(tooLarge.body ?? "{}").error.type, "staging_request_too_large");
            assert.deepEqual(stagedIconDirs(stagingDir), []);
            assert.equal(uploadGate.reservedBytes, 0);

            const retry = await within("chunked retry response", sendChunkedUpload(app, "OK"));
            assert.equal(retry.statusCode, 200);
            assert.equal(uploadGate.reservedBytes, 0);
        }
        assert.equal(transport.sends, 3, "only the three within-quota retries dispatch");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: image-specific byte cap returns a permanent 413 and releases staging", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate();
    const { app, transport } = await buildApp({ stagingDir, uploadGate, groupIconMaxBytes: 4 });
    const send = (data: string) =>
        app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "icon.png", mime: "image/png", data })
        });
    try {
        const tooLarge = await send("12345");
        assert.equal(tooLarge.statusCode, 413);
        assert.equal(tooLarge.json().error.type, "group_icon_too_large");
        assert.equal(tooLarge.json().error.retryable, false);
        assert.equal(transport.sends, 0);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);

        assert.equal((await send("1234")).statusCode, 200);
        assert.equal(uploadGate.reservedBytes, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon shares a bounded upload slot and releases it after success", async () => {
    const stagingDir = tmpDir();
    const transport = new BlockingTransport();
    const { app } = await buildApp({
        stagingDir,
        transport,
        uploadGate: new UploadConcurrencyGate(1)
    });
    const send = () =>
        app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" })
        });
    try {
        const firstPromise = send();
        await within("first group-icon dispatch", transport.started);

        const busy = await send();
        assert.equal(busy.statusCode, 503);
        assert.equal(busy.json().error.type, "upload_busy");
        assert.equal(busy.headers.connection, "close");
        assert.equal(transport.sends, 1);

        transport.release();
        assert.equal((await firstPromise).statusCode, 200);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal((await send()).statusCode, 200, "the completed request releases its shared slot");
    } finally {
        transport.release();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the composed stager, attachment route and group-photo route share one upload gate", async () => {
    const stagingDir = tmpDir();
    const ledgerDirectory = tmpDir();
    const attachmentWrites = composeAttachmentWrites({
        stagingDirectory: stagingDir,
        uploadConcurrency: 1,
        uploadTimeoutMs: 60_000,
        logger
    });
    const idempotency = new IdempotencyCache<unknown>({
        persistence: new SqliteIdempotencyStore(path.join(ledgerDirectory, "group-photo-idempotency.db"), () => true)
    });
    const transport = new FakeTransport();
    const app = Fastify();
    app.register(fastifyMultipart, { throwFileSizeLimit: false, limits: { fileSize: 1024, files: 1, fields: 20 } });
    attachmentWrites.mountRoutes(app, {
        mintRcsTmpId: () => undefined,
        rcsCopyStored: () => false,
        // Never used: the attachment route answers before reading the body while the only slot is taken.
        sender: {} as unknown as MessageSender,
        rcsSender: null,
        rcsActive: () => false,
        idempotency,
        auth: { password: "pw" },
        groupPhoto: new HelperIMessageGroupPhotoSender(transport, true),
        chatReader: {
            getChatByGuid: guid => ({ ROWID: 1, guid, service_name: "iMessage", style: 43 }),
            getParticipants: () =>
                new Map([
                    [
                        1,
                        [
                            { id: "+15550000001", service: "iMessage" },
                            { id: "+15550000002", service: "iMessage" }
                        ]
                    ]
                ])
        }
    });
    const sendIcon = () =>
        app.inject({
            method: "POST",
            url: url("shared-gate"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "icon.png", mime: "image/png", data: VALID_PNG })
        });
    try {
        await app.ready();
        // The stager takes the only slot, as a contact card or a scheduled photo would.
        const held = await attachmentWrites.stager.stage("held.jpg", Buffer.from("held-photo"));
        try {
            const attachment = await app.inject({
                method: "POST",
                url: "/api/v1/message/attachment/upload",
                headers: MULTIPART_HEADERS,
                payload: multipartBody({}, { name: "photo.png", mime: "image/png", data: VALID_PNG })
            });
            assert.equal(attachment.statusCode, 503);
            assert.equal(attachment.json().error.type, "upload_busy");
            const busyIcon = await sendIcon();
            assert.equal(busyIcon.statusCode, 503);
            assert.equal(busyIcon.json().error.type, "upload_busy");
            assert.equal(transport.sends, 0);
        } finally {
            await held.discard();
        }

        const icon = await sendIcon();
        assert.equal(icon.statusCode, 200, "the slot the stager gave back is the one the group-photo route takes");
        assert.equal(transport.sends, 1);
    } finally {
        await app.close();
        idempotency.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.rmSync(ledgerDirectory, { recursive: true, force: true });
    }
});

test("the composed sweeper frees a handed-off upload's space on the gate the stager uses", async t => {
    const stagingDir = tmpDir();
    const attachmentWrites = composeAttachmentWrites({
        stagingDirectory: stagingDir,
        uploadConcurrency: 1,
        uploadTimeoutMs: 60_000,
        logger
    });
    // These spies still run the real methods, and each recorded call keeps the gate it ran on.
    const deferCalls = t.mock.method(UploadConcurrencyGate.prototype, "deferReservationUntilCleanup");
    const missingCalls = t.mock.method(UploadConcurrencyGate.prototype, "releaseMissingDeferredPaths");
    try {
        // A sent JSON attachment is prepared, then preserved for Messages, so its bytes stay reserved.
        const lease = await attachmentWrites.stager.stage("handed-off.jpg", Buffer.from("handed-off"));
        await lease.prepareForHandoff();
        await lease.preserve();
        assert.equal(deferCalls.mock.callCount(), 1);
        const gate = deferCalls.mock.calls[0]?.this;
        assert.ok(gate instanceof UploadConcurrencyGate);
        assert.equal(gate.stagingObjectCount, 1);
        assert.equal(gate.reservedBytes, Buffer.byteLength("handed-off"));

        // Only the sweeper can notice a handed-off folder that a person deleted by hand.
        fs.rmSync(path.dirname(lease.filePath), { recursive: true, force: true });
        // start() runs one sweep before it sets its timer.
        await attachmentWrites.sweeperService.start();
        await attachmentWrites.sweeperService.stop?.();

        assert.ok(missingCalls.mock.callCount() >= 1, "the composed sweeper looked for deleted folders");
        for (const call of missingCalls.mock.calls) {
            assert.strictEqual(call.this, gate, "the sweeper checks the gate the stager handed the upload to");
        }
        assert.equal(gate.stagingObjectCount, 0);
        assert.equal(gate.reservedBytes, 0, "the sweeper gave the handed-off space back");
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

/**
 * One stalled group-icon upload with the given deadline. Returns false when the deadline ran out
 * before the route started staging the file; otherwise checks the timeout cleanup and returns true.
 */
async function stalledIconUploadTimesOut(uploadTimeoutMs: number): Promise<boolean> {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate(1);
    const capture = makeGroupIconLogCapture();
    let stagingStarted = false;
    let foldersWhenStaging = 0;
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        uploadTimeoutMs,
        routeLogger: capture.logger,
        // The route calls this right after it creates the staging folder.
        stageFile: async (source, filePath, reservation, signal, maxFileBytes, parserFailure) => {
            stagingStarted = true;
            foldersWhenStaging = stagedIconDirs(stagingDir).length;
            return await stageUploadFile(source, filePath, reservation, signal, maxFileBytes, parserFailure);
        }
    });
    let partial: ReturnType<typeof startPartialUpload> | undefined;
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        partial = startPartialUpload(
            app,
            partialMultipartBody(
                {},
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            )
        );

        const outcome = await within("the group-icon timeout response", partial.outcome, uploadTimeoutMs + 10_000);
        if (!stagingStarted) {
            // A busy machine used up the deadline before staging began; the caller tries again.
            // Only that timeout may lead to a retry, so any other reply still fails here.
            assert.equal(outcome.statusCode, 503, "an unstaged try can only end by timing out");
            assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "upload_timeout");
            return false;
        }
        assert.equal(foldersWhenStaging, 1, "the partial icon was staged in one folder before its deadline");
        assert.equal(outcome.error, undefined);
        assert.equal(outcome.statusCode, 503);
        assert.equal(JSON.parse(outcome.body ?? "{}").error.type, "upload_timeout");
        assert.deepEqual(stagedIconDirs(stagingDir), []);
        assert.equal(uploadGate.reservedBytes, 0);
        assert.equal(transport.sends, 0);

        // Probe the shared gate directly. A second upload would inherit this try's deadline,
        // so its own timeout would not establish whether the first slot was released.
        const releaseRetrySlot = await uploadGate.tryAcquire(stagingDir);
        assert.ok(releaseRetrySlot, "the timeout path releases its upload slot before replying");
        await releaseRetrySlot();
        assertReviewedGroupIconLogs(capture, [
            {
                level: "warn",
                message: "group icon upload timed out"
            }
        ]);
        return true;
    } finally {
        partial?.request.destroy();
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
}

test("SET group icon: a stalled body times out, cleans up, and releases its slot", async () => {
    // Normally the fast 100 ms try is enough. A try that staged nothing is repeated once
    // with a 5 s deadline so the cleanup checks still run.
    const checked = (await stalledIconUploadTimesOut(100)) || (await stalledIconUploadTimesOut(5_000));
    assert.ok(checked, "the partial group icon was never staged before the upload deadline");
});

test("SET group icon: a client abort removes the partial file and does not leak its slot", async () => {
    const stagingDir = tmpDir();
    const uploadGate = new UploadConcurrencyGate(1);
    const capture = makeGroupIconLogCapture();
    const { app, transport } = await buildApp({
        stagingDir,
        uploadGate,
        uploadTimeoutMs: 5_000,
        routeLogger: capture.logger
    });
    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const partial = startPartialUpload(
            app,
            partialMultipartBody(
                {},
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            )
        );
        await waitUntil("the partial group icon to be staged", () => stagedIconDirs(stagingDir).length === 1);
        partial.request.destroy(new Error(GROUP_ICON_PRIVATE_CANARIES.join(" | ")));
        const outcome = await within("the group-icon client request to abort", partial.outcome);
        assert.equal(outcome.error?.message, GROUP_ICON_PRIVATE_CANARIES.join(" | "));
        // The route deletes the folder before it releases the reservation and then the slot, and an
        // upload sent without a declared size can still hold 0 bytes then, so wait for the count as well.
        await waitUntil(
            "group-icon abort cleanup",
            () =>
                stagedIconDirs(stagingDir).length === 0 &&
                uploadGate.reservedBytes === 0 &&
                uploadGate.stagingObjectCount === 0,
            5_000
        );
        assert.equal(transport.sends, 0);
        assert.equal(uploadGate.reservedBytes, 0);

        const retry = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "ok.png", mime: "image/png", data: "OK" })
        });
        assert.equal(retry.statusCode, 200, "the aborted request releases its upload slot");
        assertReviewedGroupIconLogs(capture, [
            {
                level: "warn",
                message: "group icon upload aborted by the client"
            }
        ]);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon reuses the production pre-body password/local-trust decision", async () => {
    const stagingDir = tmpDir();
    const rateLimiter = new CountingRateLimiter();
    const { app } = await buildApp({
        stagingDir,
        auth: { password: "pw", localToken: "local-token", rateLimiter },
        composePreBodyAuth: true,
        allowLocalAdmin: true
    });
    const payload = () => multipartBody({}, { name: "icon.png", mime: "image/png", data: "ICON" });
    try {
        const password = await app.inject({
            method: "POST",
            url: url("c"),
            headers: { ...MULTIPART_HEADERS, authorization: "Bearer pw" },
            payload: payload()
        });
        assert.equal(password.statusCode, 200);
        assert.equal(rateLimiter.isLockedCalls, 1, "the composed password path checks the limiter once");
        assert.equal(rateLimiter.resetCalls, 1, "the route reuses the onRequest auth result");

        const local = await app.inject({
            method: "POST",
            url: url("c"),
            headers: { "content-type": MULTIPART_HEADERS["content-type"], "x-bbd-local-auth": "local-token" },
            payload: payload()
        });
        assert.equal(local.statusCode, 200);
        assert.equal(rateLimiter.isLockedCalls, 1, "local trust bypasses password auth in both layers");
        assert.equal(rateLimiter.resetCalls, 1);
        assert.deepEqual(stagedIconDirs(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("SET group icon: 401 without a password", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: "/api/v1/chat/c/icon",
            headers: { "content-type": MULTIPART_HEADERS["content-type"] },
            payload: multipartBody({}, { name: "x.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers.connection, "close");
    } finally {
        await app.close();
    }
});

test("SET group icon: 403 when the rate limiter has locked the client", async () => {
    // Pre-seed a limiter to the locked state for the loopback key `app.inject` presents,
    // so auth short-circuits to FORBIDDEN before any upload work — the distinct 403 branch.
    const rateLimiter = new RateLimiter(1, 60_000);
    rateLimiter.recordFailure("127.0.0.1"); // count reaches maxFailures(1) → locked
    const { app } = await buildApp({ stagingDir: tmpDir(), auth: { password: "pw", rateLimiter } });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"), // even WITH the correct password, a locked key is refused
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "x.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 403);
        assert.equal(res.json().error.type, "rate_limit");
        assert.equal(res.headers.connection, "close");
    } finally {
        await app.close();
    }
});

test("SET group icon: an ambiguous helper failure is terminal, retained, and never redispatched", async () => {
    const stagingDir = tmpDir();
    const transport = new FailOnceTransport(GROUP_ICON_PRIVATE_CANARIES.join(" | "));
    const uploadGate = new UploadConcurrencyGate(1);
    const capture = makeGroupIconLogCapture();
    const { app } = await buildApp({
        stagingDir,
        transport,
        uploadGate,
        routeLogger: capture.logger,
        retainDeferred: true
    });
    try {
        const payload = () =>
            multipartBody(
                { tempGuid: "unknown-group-photo-attempt" },
                {
                    name: GROUP_ICON_PRIVATE_CANARIES[1],
                    mime: "image/png",
                    data: GROUP_ICON_PRIVATE_CANARIES[2]
                }
            );
        const res = await app.inject({
            method: "POST",
            url: url(GROUP_ICON_PRIVATE_CANARIES[0]),
            headers: MULTIPART_HEADERS,
            payload: payload()
        });
        assert.equal(res.statusCode, 409);
        assert.equal(res.json().error.type, "imessage_group_photo_outcome_unknown");
        assert.equal(res.json().error.retryable, false);
        assert.equal(stagedIconDirs(stagingDir).length, 1, "uncertain imagent handoff remains readable");
        assert.equal(uploadGate.reservedBytes, Buffer.byteLength(GROUP_ICON_PRIVATE_CANARIES[2]));
        for (const canary of GROUP_ICON_PRIVATE_CANARIES) assert.equal(res.body.includes(canary), false);

        const retry = await app.inject({
            method: "POST",
            url: url(GROUP_ICON_PRIVATE_CANARIES[0]),
            headers: MULTIPART_HEADERS,
            payload: payload()
        });
        assert.equal(retry.statusCode, 409);
        assert.equal(retry.json().error.type, "imessage_group_photo_outcome_unknown");
        assert.equal(transport.sends, 1, "the same key is tombstoned after an uncertain dispatch");
        assert.equal(stagedIconDirs(stagingDir).length, 1, "the replay upload is cleaned immediately");
        assertReviewedGroupIconLogs(capture, []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

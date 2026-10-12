import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import {
    mountAttachmentUploadRoute,
    UploadConcurrencyGate,
    UploadStagingError,
    type UploadStagingReservation
} from "../../src/api/attachmentUploadRoutes";
import { base64EncodedByteLength, RcsMediaDispatchGate } from "../../src/rcs/rcsMediaDispatchGate";
import { createConsoleLogger } from "../../src/core/logger";
import { MessageSender } from "../../src/messaging/MessageSender";
import { IdempotencyCache } from "../../src/messaging/IdempotencyCache";
import { AppleScriptFallback, type AppleScriptRunner } from "../../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../../src/private-api/PrivateApiTransport";
import { RcsSender } from "../../src/rcs/RcsSender";
import { rcsChatGuid } from "../../src/rcs/rcsProviderIdentity";

const UPLOAD_PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const RCS_UPLOAD_CHAT_GUID = rcsChatGuid("memory-test", UPLOAD_PROVIDER_EPOCH);

const mode = process.env.BBD_SEC02_FIXTURE_MODE ?? "memory";
const logger = createConsoleLogger("sec02-process-fixture", { level: "fatal" });

function sendIpc(message: unknown): void {
    process.send?.(message);
}

function waitForIpc(command: string): Promise<void> {
    return new Promise(resolve => {
        const listener = (message: unknown): void => {
            if (message !== null && typeof message === "object" && (message as { command?: unknown }).command === command) {
                process.off("message", listener);
                resolve();
            }
        };
        process.on("message", listener);
    });
}

async function runCoordinationFixture(): Promise<void> {
    const stagingDir = process.env.BBD_SEC02_STAGING_DIR;
    if (!stagingDir) throw new Error("BBD_SEC02_STAGING_DIR is required");
    if (mode === "coord-lock-crash") {
        const crashGate = new UploadConcurrencyGate({
            maxReservedBytes: 100,
            minFreeBytes: 0,
            statDiskAvailableBytes: async () => {
                sendIpc({ type: "ready", pid: process.pid });
                await new Promise<void>(() => {});
                return 10_000;
            }
        });
        // The parent SIGKILLs this process while statDiskAvailableBytes is pending. Its inherited
        // FileHandle then closes in the kernel, which must release the advisory capacity lock.
        await crashGate.reserveStaging(stagingDir, 1);
        return;
    }
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 100,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    let reservation: UploadStagingReservation | undefined;
    let releaseSlot: (() => Promise<void>) | null | undefined;

    if (mode === "coord-chunked") reservation = await gate.reserveStaging(stagingDir);
    sendIpc({ type: "ready", pid: process.pid });
    await waitForIpc("go");
    try {
        if (mode === "coord-known") reservation = await gate.reserveStaging(stagingDir, 60);
        else if (mode === "coord-chunked") await reservation!.prepareWrite(60);
        else if (mode === "coord-slot") releaseSlot = await gate.tryAcquire(stagingDir);
        else throw new Error(`unknown coordination fixture mode: ${mode}`);
        sendIpc({ type: "result", admitted: mode === "coord-slot" ? releaseSlot !== null : true });
    } catch (error) {
        sendIpc({
            type: "result",
            admitted: false,
            errorType: error instanceof UploadStagingError ? error.type : "unexpected",
            message: error instanceof Error ? error.message : String(error)
        });
    }
    await waitForIpc("release");
    await reservation?.release();
    await releaseSlot?.();
}

async function runLifecycleFixture(): Promise<void> {
    const stagingDir = process.env.BBD_SEC02_STAGING_DIR;
    if (!stagingDir) throw new Error("BBD_SEC02_STAGING_DIR is required");
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 1,
        maxReservedBytes: 10,
        maxStagingObjects: 1,
        minFreeBytes: 0,
        reservationChunkBytes: 1,
        statDiskAvailableBytes: async () => 10_000
    });
    let stagingPath: string | undefined;
    if (mode === "lifecycle-slot") {
        const release = await gate.tryAcquire(stagingDir);
        if (!release) throw new Error("lifecycle fixture could not acquire its slot");
    } else {
        const reservation = await gate.reserveStaging(stagingDir, 10);
        if (mode === "lifecycle-receiving" || mode === "lifecycle-deferred") {
            stagingPath = path.join(stagingDir, `gator-upload-${mode}`);
            fs.mkdirSync(stagingPath, { mode: 0o700 });
            fs.writeFileSync(path.join(stagingPath, "payload"), Buffer.alloc(10), { mode: 0o600 });
            await reservation.setStagingPath(stagingPath);
            reservation.noteWritten(10);
            await reservation.finish();
            if (mode === "lifecycle-deferred") await reservation.markDeferred();
        } else if (mode !== "lifecycle-pathless") {
            throw new Error(`unknown lifecycle fixture mode: ${mode}`);
        }
    }
    sendIpc({ type: "ready", pid: process.pid, stagingPath });
    // The parent intentionally SIGKILLs this process; keep the IPC channel and manifest alive.
    await waitForIpc("never");
}

class UnusedTransport implements PrivateApiTransport {
    connected = true;
    async send(_request: TransportRequest): Promise<TransportResponse> {
        throw new Error("the RCS process fixture must not enter the iMessage transport");
    }
    isConnected(): boolean {
        return true;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class UnusedRunner implements AppleScriptRunner {
    async run(): Promise<string> {
        throw new Error("the RCS process fixture must not enter AppleScript");
    }
}

interface HeldSidecarRequest {
    request: IncomingMessage;
    response: ServerResponse;
}

interface MemorySnapshot {
    rss: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
    managed: number;
}

const BOUNDARY = "----sec02-process-boundary";

function multipartPieces(tempGuid: string, fileName: string): { prefix: Buffer; suffix: Buffer } {
    const prefix = Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="chatGuid"\r\n\r\n${RCS_UPLOAD_CHAT_GUID}\r\n` +
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="tempGuid"\r\n\r\n${tempGuid}\r\n` +
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${fileName}"\r\n` +
        "Content-Type: application/octet-stream\r\n\r\n"
    );
    return { prefix, suffix: Buffer.from(`\r\n--${BOUNDARY}--\r\n`) };
}

function sendMultipart(port: number, filePath: string, tempGuid: string): Promise<{ status: number; body: string }> {
    const { prefix, suffix } = multipartPieces(tempGuid, path.basename(filePath));
    const contentLength = prefix.length + fs.statSync(filePath).size + suffix.length;
    return new Promise((resolve, reject) => {
        const request = httpRequest({
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/api/v1/message/attachment/upload",
            headers: {
                Authorization: "Bearer pw",
                "Content-Type": `multipart/form-data; boundary=${BOUNDARY}`,
                "Content-Length": String(contentLength)
            }
        });
        request.once("error", reject);
        request.once("response", response => {
            const chunks: Buffer[] = [];
            response.on("data", chunk => chunks.push(Buffer.from(chunk)));
            response.once("end", () => resolve({
                status: response.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8")
            }));
        });
        request.write(prefix);
        const source = fs.createReadStream(filePath);
        source.once("error", reject);
        source.once("end", () => request.end(suffix));
        source.pipe(request, { end: false });
    });
}

async function waitUntil(description: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${description}`);
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function settledMemorySnapshot(): Promise<MemorySnapshot> {
    global.gc?.();
    await new Promise(resolve => setTimeout(resolve, 25));
    global.gc?.();
    await new Promise(resolve => setTimeout(resolve, 10));
    const memory = process.memoryUsage();
    return {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
        // heapUsed covers V8 strings/objects, while external covers live native allocations
        // referenced by JavaScript. Both respond to collection, unlike retained RSS arenas.
        managed: memory.heapUsed + memory.external
    };
}

function average(values: number[]): number {
    if (values.length === 0) throw new Error("cannot average an empty memory sample set");
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function lateWaveGrowth(values: number[]): number {
    if (values.length < 4 || values.length % 2 !== 0) {
        throw new Error("memory plateau checks require an even sample set of at least four waves");
    }
    const midpoint = values.length / 2;
    return average(values.slice(midpoint)) - average(values.slice(0, midpoint));
}

async function runMemoryFixture(): Promise<void> {
    const mediaCap = 8 * 1024 * 1024;
    const mediaBytes = mediaCap - 256 * 1024;
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-sec02-memory-"));
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-sec02-source-"));
    const mediaPath = path.join(sourceDir, "source.bin");
    const handle = fs.openSync(mediaPath, "w", 0o600);
    fs.ftruncateSync(handle, mediaBytes);
    fs.closeSync(handle);
    const warmupPath = path.join(sourceDir, "warmup.bin");
    fs.writeFileSync(warmupPath, Buffer.alloc(64 * 1024), { mode: 0o600 });

    const held: HeldSidecarRequest[] = [];
    const sidecar = createServer((request, response) => {
        request.pause();
        held.push({ request, response });
    });
    await new Promise<void>((resolve, reject) => {
        sidecar.once("error", reject);
        sidecar.listen(0, "127.0.0.1", resolve);
    });
    const sidecarAddress = sidecar.address();
    if (!sidecarAddress || typeof sidecarAddress === "string") throw new Error("sidecar did not bind a TCP port");

    const rcsDispatchGate = new RcsMediaDispatchGate({
        maxConcurrent: 2,
        maxEncodedBytes: 2 * base64EncodedByteLength(mediaCap)
    });
    // Production permits an immediate RCS acknowledgement only when a tempGuid is protected by
    // the send ledger. Mirror that wiring here; omitting it forces the route onto its synchronous
    // safety path and deadlocks this deliberately held-response fixture.
    const idempotency = new IdempotencyCache<unknown>();
    const uploadGate = new UploadConcurrencyGate({
        maxConcurrent: 3,
        maxReservedBytes: 4 * mediaCap,
        minFreeBytes: 0
    });
    const rcsSender = new RcsSender({
        source: () => ({ baseUrl: () => `http://127.0.0.1:${sidecarAddress.port}`, secret: "fixture-secret" }),
        logger
    });
    const sender = new MessageSender(
        new UnusedTransport(),
        new AppleScriptFallback(new UnusedRunner(), logger),
        logger
    );
    const app = Fastify();
    await app.register(fastifyMultipart, {
        throwFileSizeLimit: false,
        limits: { fileSize: mediaCap, files: 1, fields: 20 }
    });
    mountAttachmentUploadRoute(app, {
        sender,
        rcsSender,
        rcsProviderEpoch: () => UPLOAD_PROVIDER_EPOCH,
        rcsActive: () => true,
        rcsReady: () => true,
        rcsMediaMaxBytes: mediaCap,
        onRcsSendError: () => {},
        auth: { password: "pw" },
        logger,
        idempotency,
        uploadGate,
        rcsMediaDispatchGate: rcsDispatchGate,
        imessageStagingDir: stagingDir
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const appAddress = app.server.address();
    if (!appAddress || typeof appAddress === "string") throw new Error("upload app did not bind a TCP port");

    const releaseHeld = async (): Promise<void> => {
        const batch = held.splice(0);
        await Promise.all(batch.map(({ request, response }, index) => new Promise<void>(resolve => {
            request.once("end", () => {
                response.writeHead(200, { "Content-Type": "application/json" });
                response.end(JSON.stringify({ status: "SUCCESS", tmpID: `settled-${index}`, type: "RCS" }));
                resolve();
            });
            request.resume();
        })));
    };

    const exerciseHeldWave = async (filePath: string, waveId: string): Promise<void> => {
        const expectedHeldEncodedBytes = 2 * base64EncodedByteLength(fs.statSync(filePath).size);
        const [first, second] = await Promise.all([
            sendMultipart(appAddress.port, filePath, `${waveId}-a`),
            sendMultipart(appAddress.port, filePath, `${waveId}-b`)
        ]);
        if (first.status !== 200 || second.status !== 200) {
            throw new Error(
                `RCS wave ${waveId} was not admitted: ` +
                `${first.status} ${first.body} / ${second.status} ${second.body}`
            );
        }
        await waitUntil("two held sidecar sends", () => held.length === 2);
        if (rcsDispatchGate.active !== 2) throw new Error("two held RCS payloads were not charged");
        if (rcsDispatchGate.reservedEncodedBytes !== expectedHeldEncodedBytes) {
            throw new Error(
                `held RCS payload accounting was ${rcsDispatchGate.reservedEncodedBytes}; ` +
                `expected ${expectedHeldEncodedBytes}`
            );
        }

        const rejected = await sendMultipart(appAddress.port, filePath, `${waveId}-busy`);
        if (rejected.status !== 503 || !rejected.body.includes("rcs_dispatch_busy")) {
            throw new Error(`third RCS upload escaped the dispatch bound: ${rejected.status} ${rejected.body}`);
        }
        if (rcsDispatchGate.active !== 2 || rcsDispatchGate.reservedEncodedBytes !== expectedHeldEncodedBytes) {
            throw new Error("rejected RCS upload changed the active dispatch accounting");
        }

        await releaseHeld();
        await waitUntil("RCS dispatch recovery", () => rcsDispatchGate.active === 0);
        if (rcsDispatchGate.reservedEncodedBytes !== 0) {
            throw new Error(`settled RCS payload accounting retained ${rcsDispatchGate.reservedEncodedBytes} bytes`);
        }
    };

    let baselineRss: number;
    let baselineHighWaterRss: number;
    let peakRss = 0;
    let baselineManagedBytes: number;
    const controlSnapshots: MemorySnapshot[] = [];
    const warmupSnapshots: MemorySnapshot[] = [];
    const fullSnapshots: MemorySnapshot[] = [];
    const settledRss: number[] = [];
    let sampler: NodeJS.Timeout | undefined;

    try {
        // Prime route parsing, serialization, Undici, and the held TCP sidecar before collecting a
        // tiny-payload control. The control has the same socket and concurrency lifecycle as the
        // full load, but cannot retain a meaningful amount of media data.
        await exerciseHeldWave(warmupPath, "tiny-warmup");
        sampler = setInterval(() => {
            peakRss = Math.max(peakRss, process.memoryUsage().rss);
        }, 2);

        for (let wave = 0; wave < 4; wave += 1) {
            await exerciseHeldWave(warmupPath, `control-${wave}`);
            controlSnapshots.push(await settledMemorySnapshot());
        }

        // Full-size warmups force V8, Buffer, JSON, and Undici allocation paths to reach their
        // reusable high-water state. They are deliberately excluded from the plateau comparison.
        for (let wave = 0; wave < 2; wave += 1) {
            await exerciseHeldWave(mediaPath, `full-warmup-${wave}`);
            warmupSnapshots.push(await settledMemorySnapshot());
        }
        const baseline = await settledMemorySnapshot();
        baselineRss = baseline.rss;
        baselineManagedBytes = baseline.managed;
        baselineHighWaterRss = process.resourceUsage().maxRSS * 1024;
        peakRss = Math.max(peakRss, baselineRss, baselineHighWaterRss);

        for (let wave = 0; wave < 4; wave += 1) {
            await exerciseHeldWave(mediaPath, `wave-${wave}`);
            const snapshot = await settledMemorySnapshot();
            fullSnapshots.push(snapshot);
            settledRss.push(snapshot.rss);
        }
    } finally {
        if (sampler) clearInterval(sampler);
        await releaseHeld();
        await app.close();
        await closeServer(sidecar);
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.rmSync(sourceDir, { recursive: true, force: true });
    }

    const ending = await settledMemorySnapshot();
    const endingRss = ending.rss;
    const endingManagedBytes = ending.managed;
    // The kernel high-water mark observes synchronous base64/JSON allocation peaks that a timer on
    // this same event loop could miss. Node reports resourceUsage().maxRSS in KiB on Unix. RSS is
    // diagnostic here: native allocators may retain freed arenas, so it is not a leak invariant.
    const kernelPeakRss = process.resourceUsage().maxRSS * 1024;
    peakRss = Math.max(peakRss, kernelPeakRss);
    const peakDelta = peakRss - Math.max(baselineRss, baselineHighWaterRss);
    const plateauGrowth = (settledRss.at(-1) ?? endingRss) - (settledRss[0] ?? endingRss);

    const controlManagedBytes = controlSnapshots.map(snapshot => snapshot.managed);
    const settledManagedBytes = fullSnapshots.map(snapshot => snapshot.managed);
    const controlManagedGrowth = lateWaveGrowth(controlManagedBytes);
    const fullManagedGrowth = lateWaveGrowth(settledManagedBytes);
    const managedExcessBytes = fullSnapshots.map(
        (snapshot, index) => snapshot.managed - controlSnapshots[index]!.managed
    );
    const managedGrowth = lateWaveGrowth(managedExcessBytes);
    // After two full-sized warmups, a later pair of waves may retain at most the normal drift shown
    // by matched tiny controls plus one encoded payload. Subtracting each same-numbered control
    // wave removes ordinary per-wave runtime drift. Accumulating a held pair per wave exceeds this
    // payload-scaled allowance; unrelated RSS arena/JIT retention cannot make it fail.
    const payloadRetentionAllowance = base64EncodedByteLength(mediaBytes);
    const maxManagedGrowth = payloadRetentionAllowance;
    if (managedGrowth > maxManagedGrowth) {
        throw new Error(
            `late-wave managed memory above its matched control grew ${managedGrowth} bytes; ` +
            `one encoded payload allows ${maxManagedGrowth}`
        );
    }
    process.stdout.write(
        JSON.stringify({
            baselineRss,
            baselineHighWaterRss,
            peakRss,
            kernelPeakRss,
            endingRss,
            peakDelta,
            baselineManagedBytes,
            endingManagedBytes,
            mediaCap,
            controlWaves: controlSnapshots.length,
            warmupWaves: warmupSnapshots.length,
            waves: 4,
            controlSnapshots,
            warmupSnapshots,
            fullSnapshots,
            settledRss,
            plateauGrowth,
            controlManagedBytes,
            settledManagedBytes,
            managedExcessBytes,
            controlManagedGrowth,
            fullManagedGrowth,
            managedGrowth,
            payloadRetentionAllowance,
            maxManagedGrowth
        }) + "\n"
    );
}

try {
    if (mode.startsWith("coord-")) await runCoordinationFixture();
    else if (mode.startsWith("lifecycle-")) await runLifecycleFixture();
    else await runMemoryFixture();
} catch (error) {
    process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + "\n");
    process.exitCode = 1;
}

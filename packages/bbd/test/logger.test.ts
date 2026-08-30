import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsoleLogger, sanitizeLogText } from "../src/core/logger";
import { createFileLogSink } from "../src/core/fileLogSink";
import { LogBuffer } from "../src/core/logBuffer";

function capture() {
    const lines: string[] = [];
    const logger = createConsoleLogger("t", { sink: (_l, line) => lines.push(line) });
    return { logger, lines };
}

test("logger redacts secret-keyed values in structured args (audit F26)", () => {
    const { logger, lines } = capture();
    logger.info("config dump", {
        password: "super-secret",
        zrok_token: "tok-123",
        serverAddress: "https://example.com",
        notifications: {
            fcm: { serviceAccount: { private_key: "PEM-DATA", project_id: "p" } },
            webpush: { vapidPrivateKey: "PRIV", vapidPublicKey: "PUB" }
        },
        authorization: "Bearer abc"
    });
    const line = lines[0]!;
    // Secrets gone.
    assert.ok(!line.includes("super-secret"), "password value redacted");
    assert.ok(!line.includes("tok-123"), "zrok token redacted");
    assert.ok(!line.includes("PEM-DATA"), "fcm private_key redacted");
    assert.ok(!line.includes("PRIV"), "vapid private key redacted");
    assert.ok(!line.includes("Bearer abc"), "authorization redacted");
    assert.ok(line.includes("[redacted]"), "redaction placeholder present");
    // Non-secret fields preserved.
    assert.ok(line.includes("scheme=https host=example.com"), "safe server host kept");
    assert.ok(line.includes("PUB"), "vapid PUBLIC key kept");
    assert.ok(line.includes('"project_id":"p"'), "non-secret nested field kept");
});

test("logger redaction is cycle-safe and scrubs already-flattened strings", () => {
    const { logger, lines } = capture();
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj; // cycle
    logger.warn("cyclic", obj);
    assert.ok(lines[0]!.includes("[circular]"), "cycle handled without throwing");

    // Interpolated text is sanitized before it reaches any sink.
    logger.info("token=plain-text-secret");
    assert.ok(!lines[1]!.includes("plain-text-secret"), "string interpolation is scrubbed");
    assert.ok(lines[1]!.includes("token=[redacted]"), "the useful key remains visible");
});

test("logger sanitizes Error stacks without discarding useful error context", () => {
    const { logger, lines } = capture();
    logger.error("boom", new Error("password=err-secret-123"));
    const line = lines[0]!;
    assert.ok(!line.includes("err-secret-123"), "Error secret removed");
    assert.ok(line.includes("Error: password=[redacted]"), "error type and redacted field remain useful");
    assert.ok(line.includes("at TestContext"), "safe stack-frame context remains available");
});

test("credential and private-content canaries never reach memory, live, or disk log sinks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-log-canary-"));
    try {
        const buffer = new LogBuffer(50, () => 1_800_000_000_000);
        const disk = createFileLogSink(dir);
        const live: string[] = [];
        buffer.onPush = entry => {
            live.push(entry.line);
            disk.write(entry);
        };
        const logger = createConsoleLogger("canary", { level: "trace", sink: buffer.sink() });

        const canaries = [
            "PASSWORD-CANARY-4b1d",
            "BEARER-CANARY-6ea2",
            "BASIC-CANARY-dXNlcjpwYXNz",
            "QUERY-CANARY-0d51",
            "COOKIE-CANARY-9e30",
            "GOOGLE-COOKIE-CANARY-a3f2",
            "UNIX-PATH-CANARY-42ad",
            "WINDOWS-PATH-CANARY-99cb",
            "WEBHOOK-CANARY-a44c",
            "PRIVATE-MESSAGE-CANARY-744e",
            "SOCKET-QUERY-CANARY-26bf"
        ] as const;

        logger.info(`password=${canaries[0]} operation=pairing`);
        logger.warn(`Authorization: Bearer ${canaries[1]}`);
        logger.warn(`Proxy-Authorization: Basic ${canaries[2]}`);
        logger.info(`callback https://alice:pw@example.test/private?password=${canaries[3]}&safe=diagnostic`);
        logger.info(`socket wss://local:pw@socket.example.test/socket.io?token=${canaries[10]}&transport=websocket`);
        logger.info(`Cookie: session=${canaries[4]}; safe=diagnostic`);
        logger.info(`__Secure-1PSID=${canaries[5]}`);
        logger.error(`read failed at /Users/alice/Library/Messages/${canaries[6]}/attachment.jpg`);
        logger.error(`read failed at C:\\Users\\Alice\\Messages\\${canaries[7]}\\attachment.jpg`);
        logger.info(`webhook_secret=${canaries[8]} endpoint=delivery`);
        logger.info("received private content", { message: canaries[9], event: "new-message" });

        const surfaces = [buffer.text(), live.join("\n"), fs.readFileSync(path.join(dir, "bbd.log"), "utf8")];
        for (const surface of surfaces) {
            for (const canary of canaries) assert.ok(!surface.includes(canary), `${canary} was removed`);
            assert.ok(surface.includes("[redacted]"), "redaction is visible rather than silently dropping logs");
            assert.ok(surface.includes("operation=pairing"), "safe operation context is retained");
            assert.ok(surface.includes("scheme=https host=example.test"), "safe HTTP host is retained");
            assert.ok(surface.includes("scheme=wss host=socket.example.test"), "safe socket host is retained");
            assert.ok(surface.includes('event":"new-message'), "safe structured context is retained");
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("sanitization is idempotent across the logger, buffer, and file-sink boundaries", () => {
    const raw =
        "password=PASSWORD-IDEMPOTENCE-CANARY Bearer AUTH-IDEMPOTENCE-CANARY " +
        "__Secure-1PSID=COOKIE-IDEMPOTENCE-CANARY /Users/alice/private/message.txt " +
        "wss://alice:secret@socket.example.test/private?token=SOCKET-IDEMPOTENCE-CANARY&transport=websocket";
    const once = sanitizeLogText(raw);
    assert.equal(sanitizeLogText(once), once);
    assert.equal(sanitizeLogText(sanitizeLogText(once)), once);
    for (const canary of [
        "PASSWORD-IDEMPOTENCE-CANARY",
        "AUTH-IDEMPOTENCE-CANARY",
        "COOKIE-IDEMPOTENCE-CANARY",
        "SOCKET-IDEMPOTENCE-CANARY"
    ]) {
        assert.ok(!once.includes(canary));
    }
    assert.equal(once.match(/<url /g)?.length, 1, "one URL produces exactly one stable safe label");
});

test("logger suppresses below-threshold levels", () => {
    const lines: string[] = [];
    const logger = createConsoleLogger("t", { level: "warn", sink: (_l, line) => lines.push(line) });
    // trace/debug/info are all below the `warn` threshold → no sink lines.
    logger.trace("t");
    logger.debug("d");
    logger.info("i");
    assert.equal(lines.length, 0, "below-threshold calls emit nothing");
    // At/above threshold still emits (proves the gate is level-selective, not muting everything).
    logger.warn("w");
    logger.error("e");
    assert.equal(lines.length, 2, "at/above-threshold calls emit");
    assert.ok(lines[0]!.includes("[warn]"), "warn emitted");
    assert.ok(lines[1]!.includes("[error]"), "error emitted");
});

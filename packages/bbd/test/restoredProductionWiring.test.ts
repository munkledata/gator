import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { HELPER_PROTOCOL_VERSION } from "@bluebubbles/protocol";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { Supervisor } from "../src/core/lifecycle";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { HelperLaunchMaterial, HelperProcessRunner } from "../src/host-platform/HelperInjector";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import type { SendResult } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { composePrivateApiRuntime } from "../src/private-api/composePrivateApiRuntime";
import { IMESSAGE_RESTORED_FEATURES } from "../src/private-api/IMessageRestoredFeatures";
import { encodeFrame, FrameDecoder } from "../src/private-api/framing";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";

/**
 * FP-006 with the PRODUCTION wiring: the verified helper digest (what daemon-entry builds from
 * BBD_MESSAGES_HELPER_PATH / BBD_MESSAGES_HELPER_SHA256) and the owner setting go into the real
 * composePrivateApiRuntime, whose real gate, real authenticated socket transport and real senders
 * feed server-info and the operation routes, exactly as composeBackendOperationRuntime wires them.
 */

const GROUP = "any;+;chat123456";

async function waitFor(check: () => boolean, message: string, attempts = 400): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(message);
}

/** A fake Messages helper: authenticates like the reviewed helper and answers each fixed command. */
async function fakeHelper(launch: HelperLaunchMaterial): Promise<{ socket: net.Socket; actions: string[] }> {
    const actions: string[] = [];
    const socket = await new Promise<net.Socket>((resolve, reject) => {
        const connection = net.connect(launch.socketPath, () => {
            connection.write(
                encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: launch.secret, process: "messages" })
            );
        });
        const decoder = new FrameDecoder();
        connection.on("data", chunk => {
            for (const value of decoder.push(chunk)) {
                const frame = value as Record<string, unknown>;
                if (frame["event"] === "handshake-ok") {
                    resolve(connection);
                    continue;
                }
                const transactionId = frame["transactionId"];
                const action = frame["action"];
                const data = (frame["data"] ?? {}) as Record<string, unknown>;
                if (typeof transactionId !== "string" || typeof action !== "string") continue;
                actions.push(action);
                if (action === "mark-narrow-group-read" || action === "mark-narrow-group-unread") {
                    connection.write(
                        encodeFrame({ transactionId, identifier: data["chatGuid"], chatGuid: data["chatGuid"] })
                    );
                } else if (action === "rename-narrow-group") {
                    connection.write(
                        encodeFrame({ transactionId, identifier: data["chatGuid"], displayName: data["newName"] })
                    );
                } else {
                    connection.write(
                        encodeFrame({ transactionId, error: "unexpected", dispatchState: "not_dispatched" })
                    );
                }
            }
        });
        connection.once("error", reject);
        connection.once("close", () => reject(new Error("the helper socket closed before handshake-ok")));
    });
    return { socket, actions };
}

function collectWarnings(): { logger: Logger; warnings: string[] } {
    const warnings: string[] = [];
    const base = createConsoleLogger("fp006-production-wiring", { level: "fatal" });
    const logger: Logger = Object.assign(Object.create(base) as Logger, {
        warn: (message: string) => {
            warnings.push(message);
        },
        child: () => logger
    });
    return { logger, warnings };
}

async function production(options: { listDigest: boolean; ownerEnabled: () => boolean }) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-fp006-wiring-"));
    const helperPath = path.join(root, "MessagesHelper.dylib");
    fs.writeFileSync(helperPath, "reviewed FP-006 Messages helper bytes");
    const sha256 = createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex");
    let launch: HelperLaunchMaterial | undefined;
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => `/System/Applications/${appName}.app/Contents/MacOS/${appName}`,
        killApp: async () => undefined,
        hideApp: async () => undefined,
        spawnInjected: (_binaryPath, material, signal) => {
            launch = material;
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    const { logger, warnings } = collectWarnings();
    // A synthetic chat.db with exactly one iMessage group, GROUP. The route checks and the M1 group
    // guard on the Messages socket both read it.
    const chatReader = {
        getChatByGuid: (guid: string) =>
            guid === GROUP ? { ROWID: 1, guid, service_name: "iMessage", style: 43 } : undefined,
        getParticipants: () => new Map<number, Record<string, unknown>[]>()
    };
    const runtime = composePrivateApiRuntime({
        messagesContainer: path.join(root, "Messages"),
        faceTimeContainer: path.join(root, "FaceTime"),
        privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
        attachmentStager: new FakeAttachmentStager(),
        attachmentStagingDirectory: path.join(root, "staging"),
        // Exactly the shape daemon-entry builds from the Electron-verified environment.
        verifiedMessagesHelper: { path: helperPath, sha256 },
        helperProcessRunner: runner,
        imessageRestoredFeaturesEnabled: options.ownerEnabled,
        imessageGroupTargetReader: chatReader,
        // Omitted means the production list, which is empty until the owner pins a build.
        ...(options.listDigest ? { fp006HelperSha256s: new Set([sha256]) } : {}),
        logger
    });
    const supervisor = new Supervisor(
        [runtime.services.messagesTransport, runtime.services.faceTimeNarrowTransport, runtime.services.injector],
        createConsoleLogger("fp006-supervisor", { level: "fatal" })
    );
    const idempotency = new IdempotencyCache<SendResult>({
        persistence: new SqliteIdempotencyStore<SendResult>(path.join(root, "ledger.sqlite"))
    });
    // The same runtime members composeBackendOperationRuntime hands to the operation surface.
    const operations = buildActionOperations({
        sender: runtime.sender,
        chatReader,
        idempotency,
        imessageReadState: runtime.imessageReadStateSender,
        imessageGroupRename: runtime.imessageGroupRenameSender
    } as Parameters<typeof buildActionOperations>[0]);
    const run = (name: string, input: Record<string, unknown>) =>
        executeOperation(
            operations.find(operation => operation.name === name)!,
            { input, credential: "pw" },
            { logger: createConsoleLogger("t", { level: "fatal" }) },
            { password: "pw" }
        );
    const store = new InMemoryConfigStore();
    const serverInfo = buildCoreOperations({
        configStore: store,
        configService: {
            snapshot: () => ({
                authority: { generation: "00000000-0000-4000-8000-000000000002", revision: 0 },
                config: structuredClone(store.getConfig())
            })
        },
        version: "2.0.38",
        now: () => 1_800_000_000_000,
        supportsIMessageRestoredFeature: runtime.supportsIMessageRestoredFeature
    } as Parameters<typeof buildCoreOperations>[0]).find(operation => operation.name === "server-info")!;
    const flags = async (): Promise<Record<string, unknown>> => {
        const data = (
            await executeOperation(
                serverInfo,
                { input: {}, credential: "pw" },
                { logger: createConsoleLogger("t", { level: "fatal" }) },
                { password: "pw" }
            )
        ).data as Record<string, unknown>;
        return Object.fromEntries(IMESSAGE_RESTORED_FEATURES.map(feature => [feature, data[feature]]));
    };
    const allFlags = (value: boolean) =>
        Object.fromEntries(IMESSAGE_RESTORED_FEATURES.map(feature => [feature, value]));
    const started = await supervisor.start();
    if (!started.ok) assert.fail("the helper services did not start");
    await waitFor(() => launch !== undefined, "the helper launch was not scheduled");
    const close = async () => {
        await supervisor.stop();
        idempotency.close();
        fs.rmSync(root, { recursive: true, force: true });
    };
    return { runtime, launch: launch!, run, flags, allFlags, warnings, close };
}

test("production wiring: a listed digest, the owner setting and a live helper open FP-006; disconnecting closes it", async () => {
    const p = await production({ listDigest: true, ownerEnabled: () => true });
    try {
        assert.deepEqual(await p.flags(), p.allFlags(false), "nothing is open before the helper authenticates");
        const helper = await fakeHelper(p.launch);
        await waitFor(() => p.runtime.imessageAvailability.isConnected(), "the helper did not authenticate");
        assert.deepEqual(await p.flags(), p.allFlags(true));
        assert.equal(p.runtime.imessageRestoredFeatures.acceptsAnyGroupPrefix(), true);

        const read = await p.run("mark-chat-read", { guid: GROUP });
        assert.equal(read.status, 200, JSON.stringify(read));
        const rename = await p.run("rename-imessage-group", { guid: GROUP, displayName: "Weekend", tempGuid: "w1" });
        assert.equal(rename.status, 200, JSON.stringify(rename));
        assert.deepEqual(helper.actions, ["mark-narrow-group-read", "rename-narrow-group"]);

        helper.socket.destroy();
        await waitFor(() => !p.runtime.imessageAvailability.isConnected(), "the helper did not disconnect");
        assert.deepEqual(await p.flags(), p.allFlags(false), "a disconnected helper closes every switch");
        assert.equal(p.runtime.imessageRestoredFeatures.acceptsAnyGroupPrefix(), false);
        const afterRead = await p.run("mark-chat-read", { guid: GROUP });
        assert.equal(afterRead.status, 400);
        assert.equal(afterRead.error?.type, "imessage_read_state_invalid_target");
        assert.deepEqual(p.warnings, []);
    } finally {
        await p.close();
    }
});

test("production wiring: with the owner setting off a listed, connected helper stays closed", async () => {
    const p = await production({ listDigest: true, ownerEnabled: () => false });
    try {
        const helper = await fakeHelper(p.launch);
        await waitFor(() => p.runtime.imessageAvailability.isConnected(), "the helper did not authenticate");
        assert.deepEqual(await p.flags(), p.allFlags(false));
        assert.equal(p.runtime.imessageRestoredFeatures.acceptsAnyGroupPrefix(), false);
        const read = await p.run("mark-chat-read", { guid: GROUP });
        assert.equal(read.status, 400);
        assert.equal(read.error?.type, "imessage_read_state_invalid_target");
        const rename = await p.run("rename-imessage-group", { guid: GROUP, displayName: "Weekend", tempGuid: "w2" });
        assert.equal(rename.status, 400);
        assert.equal(rename.error?.type, "imessage_group_rename_invalid_target");
        assert.deepEqual(helper.actions, [], "the helper received nothing");
        assert.deepEqual(p.warnings, [], "no warning while the owner setting is off");
        helper.socket.destroy();
    } finally {
        await p.close();
    }
});

test("production wiring: the empty production digest list keeps everything closed and warns once when switched on", async () => {
    const p = await production({ listDigest: false, ownerEnabled: () => true });
    try {
        const helper = await fakeHelper(p.launch);
        await waitFor(() => p.runtime.imessageAvailability.isConnected(), "the helper did not authenticate");
        assert.deepEqual(await p.flags(), p.allFlags(false));
        assert.deepEqual(await p.flags(), p.allFlags(false));
        const read = await p.run("mark-chat-read", { guid: GROUP });
        assert.equal(read.status, 400);
        assert.equal(read.error?.type, "imessage_read_state_invalid_target");
        assert.deepEqual(helper.actions, [], "the helper received nothing");
        assert.equal(p.warnings.length, 1, "exactly one warning however often the switches are read");
        assert.match(p.warnings[0]!, /not a listed FP-006 build/);
        assert.doesNotMatch(p.warnings[0]!, /[0-9a-f]{64}/, "the warning names no digest");
        helper.socket.destroy();
    } finally {
        await p.close();
    }
});

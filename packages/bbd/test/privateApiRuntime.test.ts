import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { HELPER_PROTOCOL_VERSION } from "@bluebubbles/protocol";
import { LifecycleShutdownIncompleteError, Supervisor } from "../src/core/lifecycle";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { HelperLaunchMaterial, HelperProcessRunner } from "../src/host-platform/HelperInjector";
import {
    FaceTimeCallAnswerUnavailableError,
    FaceTimeCallLeaveUnavailableError
} from "../src/private-api/FaceTimeCallController";
import { FaceTimeCallStartUnavailableError } from "../src/private-api/FaceTimeCallStarter";
import { FaceTimeLinkUnavailableError } from "../src/private-api/FaceTimeLinkCreator";
import { PrivateApiTransportError } from "../src/private-api/PrivateApiTransport";
import { composePrivateApiRuntime } from "../src/private-api/composePrivateApiRuntime";
import { encodeFrame, FrameDecoder } from "../src/private-api/framing";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";

const silent = createConsoleLogger("private-api-runtime-test", { level: "fatal" });
const VALID_FACETIME_LINK =
    "https://facetime.apple.com/join#v=1&p=5rYoTVvAEe6LSjJziwUUiw&k=h9yNjziqokL3lLK-JEq-1_uae-KCvqKvayGsrkdNmGg";

async function waitFor(check: () => boolean, message: string, attempts = 150): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(message);
}

/** A logger that keeps info and warning lines; every other level stays quiet like `silent`. */
function collectLogs(): { logger: Logger; infos: string[]; warnings: string[] } {
    const infos: string[] = [];
    const warnings: string[] = [];
    const logger: Logger = {
        trace: () => undefined,
        debug: () => undefined,
        info: message => {
            infos.push(message);
        },
        warn: message => {
            warnings.push(message);
        },
        error: () => undefined,
        fatal: () => undefined,
        child: () => logger
    };
    return { logger, infos, warnings };
}

test("a verified read-only helper never connects mutation transports", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-pa-runtime-"));
    const helperPath = path.join(root, "MessagesHelper.dylib");
    fs.writeFileSync(helperPath, "reviewed read-only helper bytes");
    const helperSha256 = createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex");
    const runnerCalls: string[] = [];
    let capturedLaunch: HelperLaunchMaterial | undefined;
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => {
            runnerCalls.push(`resolve:${appName}`);
            return `/System/Applications/${appName}.app/Contents/MacOS/${appName}`;
        },
        killApp: async appName => {
            runnerCalls.push(`kill:${appName}`);
        },
        hideApp: async appName => {
            runnerCalls.push(`hide:${appName}`);
        },
        spawnInjected: (_binaryPath, launch, signal) => {
            capturedLaunch = launch;
            runnerCalls.push("spawn");
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    const appleScriptCalls: Array<{ script: string; args: readonly string[] }> = [];

    try {
        const runtime = composePrivateApiRuntime({
            messagesContainer: path.join(root, "Messages"),
            faceTimeContainer: path.join(root, "FaceTime"),
            privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
            attachmentStager: new FakeAttachmentStager(),
            verifiedMessagesHelper: { path: helperPath, sha256: helperSha256 },
            helperProcessRunner: runner,
            appleScriptRunner: {
                run: async (script, args) => {
                    appleScriptCalls.push({ script, args });
                    return "";
                }
            },
            logger: silent
        });

        assert.deepEqual(runtime.imessageAvailabilityStatus(), {
            artifactAvailable: true,
            listening: false,
            connected: false
        });
        assert.equal(runtime.messagesTransport.isConnected(), false);
        assert.equal(runtime.faceTimeLinkCreator.isConnected(), false);
        assert.equal(runtime.faceTimeCallStarter.isConnected(), false);
        assert.equal(runtime.faceTimeCallAnswerer.isConnected(), false);
        assert.equal(runtime.faceTimeCallLeaver.isConnected(), false);
        assert.equal(
            runtime.supportsFaceTimeLinkCreation(),
            false,
            "FaceTime link creation has an independent default-off gate"
        );
        assert.equal(runtime.supportsFaceTimeCallStart(), false, "FaceTime call start defaults off independently");
        assert.equal(runtime.supportsFaceTimeCallAnswer(), false, "FaceTime call answer defaults off independently");
        assert.equal(runtime.supportsFaceTimeCallLeave(), false, "FaceTime call leave defaults off independently");
        assert.equal(runtime.imessageAvailability.isConnected(), false);
        assert.equal(runtime.imessageAccountStatus.isConnected(), false);
        assert.equal(
            runtime.supportsIMessageAccountStatus(),
            false,
            "account status is off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageAliasChange(),
            false,
            "alias change is off until the helper authenticates"
        );
        assert.equal(runtime.supportsIMessageReadState(), false, "read state is off until the helper authenticates");
        assert.equal(runtime.supportsIMessageEdit(), false, "editing is off until the helper authenticates");
        assert.equal(runtime.supportsIMessageUnsend(), false, "unsend is off until the helper authenticates");
        assert.equal(
            runtime.supportsIMessagePlainText(),
            false,
            "canonical-GUID plain sends are off until the helper authenticates"
        );
        assert.equal(runtime.imessageTextSender.isConnected(), false);
        assert.equal(
            runtime.supportsIMessageRemoteDelete(),
            false,
            "whole-message remote deletion is off until the helper authenticates"
        );
        assert.equal(runtime.supportsIMessageEffects(), false, "effects are off until the helper authenticates");
        assert.equal(runtime.supportsIMessageMentions(), false, "mentions are off until the helper authenticates");
        assert.equal(
            runtime.supportsIMessageFormattedMessages(),
            false,
            "formatted messages are off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageGroupRename(),
            false,
            "group rename is off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageGroupPhoto(),
            false,
            "group photos are off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageGroupParticipantAdd(),
            false,
            "group participant addition is off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageGroupParticipantRemove(),
            false,
            "group participant removal is off until the helper authenticates"
        );
        assert.equal(runtime.supportsIMessageGroupLeave(), false, "group leave is off until the helper authenticates");
        assert.equal(runtime.supportsIMessageTyping(), false, "typing is off until the helper authenticates");
        assert.equal(runtime.supportsIMessageNewChat(), false, "new chat is off until the helper authenticates");
        assert.equal(
            runtime.supportsIMessageAttachmentUpload(),
            false,
            "attachments are off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageVoiceUpload(),
            false,
            "voice messages are off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessagePdfAttachmentUpload(),
            false,
            "PDFs are off until the helper authenticates"
        );
        assert.equal(
            runtime.supportsIMessageAttachmentCaptionUpload(),
            false,
            "captions are off until the helper authenticates"
        );
        assert.equal(runtime.supportsIMessageReactions(), false, "reactions are off until the helper authenticates");
        assert.equal(
            runtime.supportsIMessageScheduledAttachment(),
            false,
            "scheduled files are off until the helper authenticates"
        );
        assert.equal(runtime.supportsIMessageContact(), false, "contact cards are off until the helper authenticates");
        assert.equal(runtime.supportsIMessageReplies(), false, "replies are off until the helper authenticates");
        assert.equal(runtime.supportsIMessageLocation(), false, "location is off until the helper authenticates");
        assert.equal(runtime.sender.canSendNarrowAttachment(), false);
        assert.equal(runtime.sender.canSendNarrowVoice(), false);
        assert.equal(runtime.sender.canSendNarrowContact(), false);
        assert.equal(runtime.sender.canSendNarrowReply(), false);
        assert.equal(runtime.sender.canSendNarrowLocation(), false);
        await assert.rejects(
            runtime.messagesTransport.send({ action: "send-message", data: { message: "must not dispatch" } }),
            error =>
                error instanceof PrivateApiTransportError &&
                error.dispatchState === "not_dispatched" &&
                error.message === "Private API mutations are unavailable"
        );
        await assert.rejects(
            runtime.faceTimeLinkCreator.createLink({}),
            error => error instanceof FaceTimeLinkUnavailableError
        );
        await assert.rejects(
            runtime.faceTimeCallStarter.startCall({ address: "+15551234567", video: true }),
            error => error instanceof FaceTimeCallStartUnavailableError
        );
        await assert.rejects(
            runtime.faceTimeCallAnswerer.answerCall({ callUuid: "01234567-89ab-cdef-0123-456789abcdef" }),
            FaceTimeCallAnswerUnavailableError
        );
        await assert.rejects(
            runtime.faceTimeCallLeaver.leaveCall({ callUuid: "01234567-89ab-cdef-0123-456789abcdef" }),
            FaceTimeCallLeaveUnavailableError
        );

        const fallback = await runtime.sender.sendText({
            chatGuid: "iMessage;-;+15551234567",
            text: "plain-text fallback"
        });
        assert.deepEqual(fallback, { viaPrivateApi: false });
        await assert.rejects(
            runtime.sender.createChat({
                addresses: ["+15551234567"],
                message: "must not dispatch",
                tempGuid: "default-off"
            }),
            /temporarily unavailable/
        );
        assert.equal(appleScriptCalls.length, 1);
        assert.deepEqual(appleScriptCalls[0]!.args, ["iMessage;-;+15551234567", "plain-text fallback"]);
        assert.deepEqual(runnerCalls, [], "composition alone performs no process side effects");

        await runtime.services.messagesTransport.start();
        try {
            const handshakePath = path.join(
                root,
                "Messages",
                "Library",
                "Application Support",
                "bluebubbles-helper",
                "handshake.json"
            );
            // The helper learns the socket path from its launch environment, so no file is written.
            assert.equal(fs.existsSync(handshakePath), false, "no rendezvous file is published");

            await runtime.services.injector.start();
            await waitFor(() => capturedLaunch !== undefined, "the read-only helper launch was not scheduled");
            assert.equal(capturedLaunch!.dylibPath, helperPath);
            assert.equal(capturedLaunch!.expectedSha256, helperSha256);
            assert.equal(capturedLaunch!.socketPath, path.join(root, "Messages", "bb-pa.sock"));
            assert.match(capturedLaunch!.secret, /^[0-9a-f]{48}$/);
        } finally {
            await runtime.services.injector.stop?.();
            await runtime.services.messagesTransport.stop?.();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("narrow FaceTime source gates cannot advertise without an admitted FaceTime transport", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-ft-link-runtime-"));
    try {
        const runtime = composePrivateApiRuntime({
            messagesContainer: path.join(root, "Messages"),
            faceTimeContainer: path.join(root, "FaceTime"),
            privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
            attachmentStager: new FakeAttachmentStager(),
            enableFaceTimeLinkCreation: true,
            enableFaceTimeCallStart: true,
            enableFaceTimeCallAnswer: true,
            enableFaceTimeCallLeave: true,
            logger: silent
        });

        assert.equal(runtime.faceTimeLinkCreator.isConnected(), false);
        assert.equal(runtime.supportsFaceTimeLinkCreation(), false);
        assert.equal(runtime.supportsFaceTimeCallStart(), false);
        assert.equal(runtime.supportsFaceTimeCallAnswer(), false);
        assert.equal(runtime.supportsFaceTimeCallLeave(), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a FaceTime helper handoff remains inert while its independent source gate is off", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-ft-link-gate-"));
    const helperPath = path.join(root, "FaceTimeNarrowHelper.dylib");
    fs.writeFileSync(helperPath, "unadmitted source-only helper bytes");
    const helperSha256 = createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex");
    let processCalls = 0;
    const runner: HelperProcessRunner = {
        resolveAppBinary: () => {
            processCalls++;
            return null;
        },
        killApp: async () => {
            processCalls++;
        },
        hideApp: async () => {
            processCalls++;
        },
        spawnInjected: async () => {
            processCalls++;
        }
    };
    try {
        const runtime = composePrivateApiRuntime({
            messagesContainer: path.join(root, "Messages"),
            faceTimeContainer: path.join(root, "FaceTime"),
            privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
            attachmentStager: new FakeAttachmentStager(),
            verifiedFaceTimeNarrowHelper: { path: helperPath, sha256: helperSha256 },
            helperProcessRunner: runner,
            logger: silent
        });

        await runtime.services.faceTimeNarrowTransport.start();
        await runtime.services.injector.start();
        assert.equal(runtime.supportsFaceTimeLinkCreation(), false);
        assert.equal(runtime.supportsFaceTimeCallStart(), false);
        assert.equal(runtime.supportsFaceTimeCallAnswer(), false);
        assert.equal(runtime.supportsFaceTimeCallLeave(), false);
        assert.equal(processCalls, 0, "the disabled source gate creates no FaceTime target or process work");
        assert.equal(fs.existsSync(path.join(root, "FaceTime", "bb-pa-ft.sock")), false);
        assert.equal(
            fs.existsSync(
                path.join(root, "FaceTime", "Library", "Application Support", "bluebubbles-helper", "handshake-ft.json")
            ),
            false
        );
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, true);
        assert.equal((await runtime.services.injector.health?.())?.ok, true);
        await runtime.services.injector.stop?.();
        await runtime.services.faceTimeNarrowTransport.stop?.();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("call-control gates own the narrow FaceTime lifecycle without enabling link or call start", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-ft-call-gate-"));
    const helperPath = path.join(root, "FaceTimeNarrowHelper.dylib");
    fs.writeFileSync(helperPath, "future reviewed narrow FaceTime helper bytes");
    const helperSha256 = createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex");
    let capturedLaunch: HelperLaunchMaterial | undefined;
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => `/System/Applications/${appName}.app/Contents/MacOS/${appName}`,
        killApp: async () => undefined,
        hideApp: async () => undefined,
        spawnInjected: (_binaryPath, launch, signal) => {
            capturedLaunch = launch;
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    const runtime = composePrivateApiRuntime({
        messagesContainer: path.join(root, "Messages"),
        faceTimeContainer: path.join(root, "FaceTime"),
        privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
        attachmentStager: new FakeAttachmentStager(),
        verifiedFaceTimeNarrowHelper: { path: helperPath, sha256: helperSha256 },
        enableFaceTimeCallAnswer: true,
        enableFaceTimeCallLeave: true,
        helperProcessRunner: runner,
        logger: silent
    });

    try {
        await runtime.services.faceTimeNarrowTransport.start();
        await runtime.services.injector.start();
        await waitFor(() => capturedLaunch !== undefined, "the call-only FaceTime helper launch was not scheduled");
        assert.equal(runtime.supportsFaceTimeLinkCreation(), false, "the link gate remains independently closed");
        assert.equal(runtime.supportsFaceTimeCallStart(), false, "the call-start gate remains independently closed");
        assert.equal(runtime.supportsFaceTimeCallAnswer(), false, "capability requires helper authentication");
        assert.equal(runtime.supportsFaceTimeCallLeave(), false, "capability requires helper authentication");
        assert.equal(capturedLaunch!.dylibPath, helperPath);
        assert.equal(capturedLaunch!.expectedSha256, helperSha256);
        assert.equal(fs.existsSync(path.join(root, "FaceTime", "bb-pa-ft.sock")), true);
    } finally {
        await runtime.services.injector.stop?.();
        await runtime.services.faceTimeNarrowTransport.stop?.();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the dedicated narrow FaceTime helper cannot lend authority to the broad transport", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-ft-link-boundary-"));
    const helperPath = path.join(root, "FaceTimeNarrowHelper.dylib");
    const faceTimeSocketPath = path.join(root, "FaceTime", "bb-pa-ft.sock");
    const faceTimeHandshakePath = path.join(
        root,
        "FaceTime",
        "Library",
        "Application Support",
        "bluebubbles-helper",
        "handshake-ft.json"
    );
    const faceTimeReceiptPath = path.join(root, "receipts", "facetime.json");
    fs.writeFileSync(helperPath, "reviewed FaceTime link-only helper bytes");
    const helperSha256 = createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex");
    let capturedBinaryPath: string | undefined;
    let capturedLaunch: HelperLaunchMaterial | undefined;
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => `/System/Applications/${appName}.app/Contents/MacOS/${appName}`,
        killApp: async () => undefined,
        hideApp: async () => undefined,
        spawnInjected: (binaryPath, launch, signal) => {
            capturedBinaryPath = binaryPath;
            capturedLaunch = launch;
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    const runtime = composePrivateApiRuntime({
        messagesContainer: path.join(root, "Messages"),
        faceTimeContainer: path.join(root, "FaceTime"),
        privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
        attachmentStager: new FakeAttachmentStager(),
        verifiedFaceTimeNarrowHelper: { path: helperPath, sha256: helperSha256 },
        enableFaceTimeLinkCreation: true,
        enableFaceTimeCallStart: true,
        enableFaceTimeCallAnswer: true,
        enableFaceTimeCallLeave: true,
        helperProcessRunner: runner,
        logger: silent
    });
    let helperSocket: net.Socket | undefined;
    let receivedLinkRequest: Record<string, unknown> | undefined;

    try {
        assert.equal(runtime.messagesTransport.isConnected(), false, "the broad Messages transport stays closed");
        assert.equal(runtime.supportsFaceTimeLinkCreation(), false, "an artifact alone is not a live capability");
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, false);
        await runtime.services.faceTimeNarrowTransport.start();
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, false);

        assert.equal(fs.existsSync(faceTimeHandshakePath), false, "no rendezvous file is published");
        const receiptText = fs.readFileSync(faceTimeReceiptPath, "utf8");
        assert.equal((JSON.parse(receiptText) as Record<string, unknown>)["role"], "facetime");
        assert.equal(receiptText.includes(faceTimeSocketPath), false);

        await runtime.services.injector.start();
        await waitFor(() => capturedLaunch !== undefined, "the FaceTime-only helper launch was not scheduled");
        assert.equal((await runtime.services.injector.health?.())?.ok, true);
        assert.equal(capturedBinaryPath, "/System/Applications/FaceTime.app/Contents/MacOS/FaceTime");
        assert.equal(capturedLaunch!.dylibPath, helperPath);
        assert.equal(capturedLaunch!.expectedSha256, helperSha256);
        assert.equal(capturedLaunch!.socketPath, faceTimeSocketPath);
        assert.match(capturedLaunch!.secret, /^[0-9a-f]{48}$/);
        assert.equal(receiptText.includes(capturedLaunch!.secret), false);

        helperSocket = await new Promise<net.Socket>((resolve, reject) => {
            const socket = net.connect(capturedLaunch!.socketPath, () => {
                socket.write(
                    encodeFrame({
                        protocolVersion: HELPER_PROTOCOL_VERSION,
                        secret: capturedLaunch!.secret,
                        process: "facetime"
                    })
                );
            });
            const decoder = new FrameDecoder();
            socket.on("data", chunk => {
                for (const value of decoder.push(chunk)) {
                    const message = value as Record<string, unknown>;
                    if (message["event"] === "handshake-ok") {
                        resolve(socket);
                        continue;
                    }
                    receivedLinkRequest = message;
                    socket.write(
                        encodeFrame({
                            transactionId: message["transactionId"],
                            data: { link: VALID_FACETIME_LINK }
                        })
                    );
                }
            });
            socket.once("error", reject);
        });

        await waitFor(() => runtime.supportsFaceTimeLinkCreation(), "the FaceTime link helper did not authenticate");
        assert.equal(runtime.supportsFaceTimeCallStart(), true);
        assert.equal(runtime.supportsFaceTimeCallAnswer(), true);
        assert.equal(runtime.supportsFaceTimeCallLeave(), true);
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, true);
        assert.deepEqual(await runtime.faceTimeLinkCreator.createLink({}), { link: VALID_FACETIME_LINK });
        assert.equal(receivedLinkRequest?.["action"], "create-narrow-facetime-link");
        assert.deepEqual(receivedLinkRequest?.["data"], {});
        await assert.rejects(
            runtime.messagesTransport.send({ action: "start-facetime", data: { addresses: ["+15551234567"] } }),
            error =>
                error instanceof PrivateApiTransportError &&
                error.dispatchState === "not_dispatched" &&
                error.message === "Private API mutations are unavailable"
        );

        helperSocket.destroy();
        helperSocket = undefined;
        await runtime.services.injector.stop?.();
        await runtime.services.faceTimeNarrowTransport.stop?.();
        assert.equal(fs.existsSync(faceTimeSocketPath), false);
        assert.equal(fs.existsSync(faceTimeHandshakePath), false);
        assert.equal(fs.existsSync(faceTimeReceiptPath), false);
    } finally {
        helperSocket?.destroy();
        await Promise.resolve(runtime.services.injector.stop?.()).catch(() => undefined);
        await Promise.resolve(runtime.services.faceTimeNarrowTransport.stop?.()).catch(() => undefined);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a leftover helper socket Gator cannot prove it created disables only that helper", async t => {
    const cases = [
        { helper: "Messages", socketName: "bb-pa.sock", healthName: "imessage-availability-helper" },
        { helper: "FaceTime", socketName: "bb-pa-ft.sock", healthName: "facetime-narrow-helper" }
    ] as const;
    for (const { helper, socketName, healthName } of cases) {
        await t.test(helper, async () => {
            const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-pa-leftover-"));
            const helperPath = path.join(root, `${helper}Helper.dylib`);
            fs.writeFileSync(helperPath, `reviewed ${helper} helper bytes`);
            const verifiedHelper = {
                path: helperPath,
                sha256: createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex")
            };
            // A live listener at the helper's fixed path that this Gator never created: a crash
            // leftover, a Time Machine restore, or a socket planted by another process. With no
            // ownership receipt, Gator must never connect to it, launch a helper at it, or delete it.
            const leftoverSocketPath = path.join(root, helper, socketName);
            fs.mkdirSync(path.dirname(leftoverSocketPath), { recursive: true, mode: 0o700 });
            let leftoverConnections = 0;
            const leftover = net.createServer(socket => {
                leftoverConnections++;
                socket.destroy();
            });
            await new Promise<void>((resolve, reject) => {
                leftover.once("error", reject);
                leftover.listen(leftoverSocketPath, () => resolve());
            });
            fs.chmodSync(leftoverSocketPath, 0o600);
            const runnerCalls: string[] = [];
            const runner: HelperProcessRunner = {
                resolveAppBinary: appName => {
                    runnerCalls.push(`resolve:${appName}`);
                    return `/System/Applications/${appName}.app/Contents/MacOS/${appName}`;
                },
                killApp: async appName => {
                    runnerCalls.push(`kill:${appName}`);
                },
                hideApp: async appName => {
                    runnerCalls.push(`hide:${appName}`);
                },
                spawnInjected: async () => {
                    runnerCalls.push("spawn");
                }
            };
            const { logger, warnings } = collectLogs();
            const runtime = composePrivateApiRuntime({
                messagesContainer: path.join(root, "Messages"),
                faceTimeContainer: path.join(root, "FaceTime"),
                privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
                attachmentStager: new FakeAttachmentStager(),
                ...(helper === "Messages"
                    ? { verifiedMessagesHelper: verifiedHelper }
                    : { verifiedFaceTimeNarrowHelper: verifiedHelper, enableFaceTimeCallAnswer: true }),
                helperProcessRunner: runner,
                // Retry almost at once, so the test also covers every retry and the final give-up.
                helperListenerRetryDelaysMs: [1, 1],
                logger
            });
            // The real backend's supervised order: both helper listeners and the injector start first,
            // then HTTP and every later service, stood in for here by one service that records its start.
            let laterServicesStarted = false;
            const supervisor = new Supervisor(
                [
                    runtime.services.messagesTransport,
                    runtime.services.faceTimeNarrowTransport,
                    runtime.services.injector,
                    {
                        name: "http-and-later-services",
                        start: () => {
                            laterServicesStarted = true;
                        }
                    }
                ],
                silent
            );

            try {
                const started = await supervisor.start();
                if (!started.ok) assert.fail(`a leftover helper file stopped the whole server: ${started.error.name}`);
                assert.equal(laterServicesStarted, true, "HTTP and every later service still start");

                const health = await supervisor.health();
                assert.equal(health[healthName]?.ok, false);
                assert.deepEqual(health[healthName]?.classification, { state: "degraded", requirement: "optional" });
                assert.match(
                    health[healthName]?.detail ?? "",
                    /is off: leftover helper files have no matching Gator ownership record/
                );
                assert.equal(health["private-api-helper-injector"]?.ok, true, "the injector is idle, not broken");
                if (helper === "Messages") {
                    assert.deepEqual(runtime.imessageAvailabilityStatus(), {
                        artifactAvailable: true,
                        listening: false,
                        connected: false
                    });
                }

                // Only the first failure and the final give-up are logged, not each retry.
                await waitFor(() => warnings.length === 2, "the retries did not give up");
                assert.match(warnings[0]!, new RegExp(`^${helper} helper is off for now: leftover helper files`));
                assert.match(
                    warnings[1]!,
                    new RegExp(`^${helper} helper disabled for this run: leftover helper files`)
                );
                assert.equal(warnings[1]!.includes(socketName), true, "the give-up line names the file to remove");
                for (const line of warnings) {
                    assert.equal(line.includes(root), false, "no line carries a private runtime path");
                }

                await supervisor.stopStrict();
                assert.equal(warnings.length, 2, "nothing more is logged");
                assert.deepEqual(runnerCalls, [], `${helper} is never killed or launched toward an unowned socket`);
                assert.equal(leftoverConnections, 0, "Gator never connects to the leftover socket, even on retries");
                assert.equal(fs.lstatSync(leftoverSocketPath).isSocket(), true, "Gator never deletes the leftover");
            } finally {
                await supervisor.stop();
                await new Promise<void>(resolve => leftover.close(() => resolve()));
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("a strict stop clears the Messages socket and its receipt, or fails", async t => {
    // A privacy erase starts only after a strict stop succeeds, and the erase itself never deletes
    // the shared helper socket. So the helper's own stop must remove its socket and receipt, or fail.
    for (const ending of ["own socket", "unreadable receipt"] as const) {
        await t.test(ending, async () => {
            const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-pa-strict-"));
            const helperPath = path.join(root, "MessagesHelper.dylib");
            fs.writeFileSync(helperPath, "reviewed Messages helper bytes");
            const socketPath = path.join(root, "Messages", "bb-pa.sock");
            const receiptPath = path.join(root, "receipts", "messages.json");
            const faceTimeReceiptPath = path.join(root, "receipts", "facetime.json");
            const runner: HelperProcessRunner = {
                resolveAppBinary: appName => `/System/Applications/${appName}.app/Contents/MacOS/${appName}`,
                killApp: async () => undefined,
                hideApp: async () => undefined,
                // The fake app keeps running until shutdown aborts it.
                spawnInjected: (_binaryPath, _launch, signal) =>
                    new Promise<void>(resolve => {
                        if (signal?.aborted) resolve();
                        else signal?.addEventListener("abort", () => resolve(), { once: true });
                    })
            };
            const runtime = composePrivateApiRuntime({
                messagesContainer: path.join(root, "Messages"),
                faceTimeContainer: path.join(root, "FaceTime"),
                privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
                attachmentStager: new FakeAttachmentStager(),
                verifiedMessagesHelper: {
                    path: helperPath,
                    sha256: createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex")
                },
                helperProcessRunner: runner,
                logger: silent
            });
            // The real backend's supervised order for the helper services.
            const supervisor = new Supervisor(
                [
                    runtime.services.messagesTransport,
                    runtime.services.faceTimeNarrowTransport,
                    runtime.services.injector
                ],
                silent
            );

            try {
                const started = await supervisor.start();
                if (!started.ok) assert.fail(`the helper services did not start: ${started.error.name}`);
                assert.equal(fs.lstatSync(socketPath).isSocket(), true);
                assert.equal(fs.existsSync(receiptPath), true);
                assert.equal(fs.existsSync(faceTimeReceiptPath), false, "no FaceTime listener runs, so no receipt");

                if (ending === "own socket") {
                    await supervisor.stopStrict();
                    assert.equal(fs.existsSync(socketPath), false, "the stop removes Gator's own socket");
                    assert.equal(fs.existsSync(receiptPath), false, "and then its receipt");
                } else {
                    // Gator reads back only an owner-only receipt, so this stop cannot finish its cleanup.
                    fs.chmodSync(receiptPath, 0o644);
                    await assert.rejects(supervisor.stopStrict(), LifecycleShutdownIncompleteError);
                    assert.equal(fs.existsSync(receiptPath), true, "the receipt stays, so no erase would start");
                }
                assert.equal(fs.existsSync(faceTimeReceiptPath), false);
            } finally {
                await supervisor.stop();
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

/**
 * Messages helper services whose first listener start fails with an ordinary error (not leftover
 * helper files): a plain file sits where the Messages container's Library folder belongs. Deleting
 * `blocker` lets a later retry succeed. The fake app keeps running until shutdown aborts it.
 */
function blockedMessagesListener(retryDelaysMs: readonly number[]) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-pa-retry-"));
    const helperPath = path.join(root, "MessagesHelper.dylib");
    fs.writeFileSync(helperPath, "reviewed Messages helper bytes");
    const blocker = path.join(root, "Messages", "Library");
    fs.mkdirSync(path.dirname(blocker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(blocker, "");
    const runnerCalls: string[] = [];
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => {
            runnerCalls.push(`resolve:${appName}`);
            return `/System/Applications/${appName}.app/Contents/MacOS/${appName}`;
        },
        killApp: async appName => {
            runnerCalls.push(`kill:${appName}`);
        },
        hideApp: async appName => {
            runnerCalls.push(`hide:${appName}`);
        },
        spawnInjected: (_binaryPath, _launch, signal) => {
            runnerCalls.push("spawn");
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    const { logger, infos, warnings } = collectLogs();
    const runtime = composePrivateApiRuntime({
        messagesContainer: path.join(root, "Messages"),
        faceTimeContainer: path.join(root, "FaceTime"),
        privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
        attachmentStager: new FakeAttachmentStager(),
        verifiedMessagesHelper: {
            path: helperPath,
            sha256: createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex")
        },
        helperProcessRunner: runner,
        helperListenerRetryDelaysMs: retryDelaysMs,
        logger
    });
    // The real backend's supervised order for the helper services.
    const supervisor = new Supervisor(
        [runtime.services.messagesTransport, runtime.services.faceTimeNarrowTransport, runtime.services.injector],
        silent
    );
    return { root, blocker, runnerCalls, infos, warnings, runtime, supervisor };
}

test("a helper listener that could not start is retried, and its helper launches once it is up", async () => {
    const { root, blocker, runnerCalls, infos, warnings, runtime, supervisor } = blockedMessagesListener([20]);
    try {
        const started = await supervisor.start();
        if (!started.ok) assert.fail(`a failed helper listener stopped the whole server: ${started.error.name}`);
        let health = await supervisor.health();
        assert.equal(
            health["imessage-availability-helper"]?.detail,
            "Read-only iMessage availability helper is off: the helper listener could not be started"
        );
        assert.equal(runnerCalls.length, 0, "no helper is launched while its listener is down");
        assert.equal(warnings.length, 1);
        assert.match(warnings[0]!, /^Messages helper is off for now: the helper listener could not be started;/);
        assert.equal(warnings[0]!.includes(root), false, "the line carries no private runtime path");

        // The cause goes away before the retry runs (nothing above waited for a timer).
        fs.rmSync(blocker);
        await waitFor(() => runtime.imessageAvailabilityStatus().listening, "the helper listener was not retried");
        health = await supervisor.health();
        assert.deepEqual(
            health["imessage-availability-helper"],
            {
                ok: false,
                detail: "Read-only iMessage availability helper is waiting to authenticate",
                classification: { state: "degraded", requirement: "optional" }
            },
            "health is back to a normal start that waits for the helper to connect"
        );

        // The injector skipped the helper while its listener was down; recovery launches it now.
        await waitFor(() => runnerCalls.includes("spawn"), "the recovered helper was not launched");
        assert.deepEqual(runnerCalls, ["resolve:Messages", "kill:Messages", "spawn"]);
        health = await supervisor.health();
        assert.equal(
            health["private-api-helper-injector"]?.detail,
            "Every admitted Private API helper injection is supervised"
        );
        assert.equal(warnings.length, 1, "a retry that succeeds logs no warning");
        assert.equal(infos.filter(line => line.startsWith("Messages helper recovered")).length, 1);
    } finally {
        await supervisor.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("stopping the server cancels a pending helper listener retry", async () => {
    const { root, blocker, runnerCalls, warnings, runtime, supervisor } = blockedMessagesListener([100]);
    try {
        const started = await supervisor.start();
        if (!started.ok) assert.fail(`a failed helper listener stopped the whole server: ${started.error.name}`);
        assert.equal(warnings.length, 1, "the first failure is logged and a retry is pending");

        await supervisor.stopStrict();
        // With the cause gone, a retry that outlived shutdown would now start the listener.
        fs.rmSync(blocker);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(fs.existsSync(path.join(root, "Messages", "bb-pa.sock")), false, "no listener starts");
        assert.equal(runtime.imessageAvailabilityStatus().listening, false);
        assert.deepEqual(runnerCalls, [], "no helper is launched after shutdown");
        assert.equal(warnings.length, 1, "nothing more is tried or logged");
    } finally {
        await supervisor.stop();
        // Also stop the listener itself, so a retry that wrongly outlived shutdown cannot leak it.
        await runtime.services.messagesTransport.stop?.();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/** Finish the helper handshake the way the reviewed Messages helper does, from its launch material. */
async function authenticateFakeHelper(launch: HelperLaunchMaterial): Promise<net.Socket> {
    return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(launch.socketPath, () => {
            socket.write(
                encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: launch.secret, process: "messages" })
            );
        });
        const decoder = new FrameDecoder();
        socket.on("data", chunk => {
            for (const value of decoder.push(chunk)) {
                if ((value as Record<string, unknown>)["event"] === "handshake-ok") resolve(socket);
            }
        });
        socket.once("error", reject);
        // A refused handshake closes the socket without an error; fail instead of waiting forever.
        socket.once("close", () => reject(new Error("the helper socket closed before handshake-ok")));
    });
}

/**
 * The Messages helper runtime as the backend composes it in production, with a verified helper.
 * The fake app runner hands each launch to `onLaunch`.
 */
function composeProduction(
    root: string,
    stagingDirectory: string | undefined,
    onLaunch: (launch: HelperLaunchMaterial) => void
) {
    const helperPath = path.join(root, "MessagesHelper.dylib");
    fs.writeFileSync(helperPath, "reviewed Messages helper bytes");
    const runner: HelperProcessRunner = {
        resolveAppBinary: appName => `/System/Applications/${appName}.app/Contents/MacOS/${appName}`,
        killApp: async () => undefined,
        hideApp: async () => undefined,
        // The fake app keeps running until shutdown aborts it.
        spawnInjected: (_binaryPath, launch, signal) => {
            onLaunch(launch);
            return new Promise<void>(resolve => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
        }
    };
    return composePrivateApiRuntime({
        messagesContainer: path.join(root, "Messages"),
        faceTimeContainer: path.join(root, "FaceTime"),
        privateApiOwnershipReceiptRoot: path.join(root, "receipts"),
        attachmentStager: new FakeAttachmentStager(),
        attachmentStagingDirectory: stagingDirectory,
        verifiedMessagesHelper: {
            path: helperPath,
            sha256: createHash("sha256").update(fs.readFileSync(helperPath)).digest("hex")
        },
        helperProcessRunner: runner,
        logger: silent
    });
}

test("with the production helper wiring, each narrow iMessage capability is on exactly while the helper is authenticated", async t => {
    // The commands that carry a file also need Gator's exact attachment staging folder.
    const fileSends = new Set([
        "attachmentUpload",
        "voiceUpload",
        "pdfAttachmentUpload",
        "attachmentCaptionUpload",
        "scheduledAttachment",
        "contact",
        "location"
    ]);
    for (const staging of ["exact staging folder", "no staging folder"] as const) {
        await t.test(staging, async () => {
            const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "bb-pa-caps-"));
            const withStaging = staging === "exact staging folder";
            let launch: HelperLaunchMaterial | undefined;
            const runtime = composeProduction(root, withStaging ? path.join(root, "staging") : undefined, material => {
                launch = material;
            });
            // Incoming typing events, which the backend relays to the app.
            const typingEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
            runtime.imessageTypingEvents.onEvent((event, data) => {
                typingEvents.push({ event, data });
            });
            // Apple deregistering an iMessage address, which the backend relays to the app and the dashboard.
            const removedAliases: string[][] = [];
            runtime.imessageAliasEvents.onAliasesRemoved(aliases => {
                removedAliases.push(aliases);
            });
            // The helper sends the account notification's whole userInfo; only the removed list is read.
            const aliasFrame = encodeFrame({
                event: "aliases-removed",
                data: { __kIMAccountAliasesRemovedKey: ["+15550001111"], __kIMAccountRegistrationStatusKey: 5 }
            });
            // The real backend's supervised order for the helper services.
            const supervisor = new Supervisor(
                [
                    runtime.services.messagesTransport,
                    runtime.services.faceTimeNarrowTransport,
                    runtime.services.injector
                ],
                silent
            );
            // Every live iMessage capability the runtime reports, by name.
            const capabilities = (): Record<string, boolean> => ({
                availability: runtime.imessageAvailability.isConnected(),
                accountStatus: runtime.supportsIMessageAccountStatus(),
                aliasChange: runtime.supportsIMessageAliasChange(),
                readState: runtime.supportsIMessageReadState(),
                edit: runtime.supportsIMessageEdit(),
                unsend: runtime.supportsIMessageUnsend(),
                remoteDelete: runtime.supportsIMessageRemoteDelete(),
                effects: runtime.supportsIMessageEffects(),
                mentions: runtime.supportsIMessageMentions(),
                formattedMessages: runtime.supportsIMessageFormattedMessages(),
                plainText: runtime.supportsIMessagePlainText(),
                groupRename: runtime.supportsIMessageGroupRename(),
                groupPhoto: runtime.supportsIMessageGroupPhoto(),
                groupParticipantAdd: runtime.supportsIMessageGroupParticipantAdd(),
                groupParticipantRemove: runtime.supportsIMessageGroupParticipantRemove(),
                groupLeave: runtime.supportsIMessageGroupLeave(),
                typing: runtime.supportsIMessageTyping(),
                newChat: runtime.supportsIMessageNewChat(),
                attachmentUpload: runtime.supportsIMessageAttachmentUpload(),
                voiceUpload: runtime.supportsIMessageVoiceUpload(),
                pdfAttachmentUpload: runtime.supportsIMessagePdfAttachmentUpload(),
                attachmentCaptionUpload: runtime.supportsIMessageAttachmentCaptionUpload(),
                reactions: runtime.supportsIMessageReactions(),
                scheduledAttachment: runtime.supportsIMessageScheduledAttachment(),
                contact: runtime.supportsIMessageContact(),
                replies: runtime.supportsIMessageReplies(),
                location: runtime.supportsIMessageLocation()
            });
            const expected = (helperConnected: boolean): Record<string, boolean> =>
                Object.fromEntries(
                    Object.keys(capabilities()).map(name => [
                        name,
                        helperConnected && (withStaging || !fileSends.has(name))
                    ])
                );
            const narrowSends = () => ({
                attachment: runtime.sender.canSendNarrowAttachment(),
                voice: runtime.sender.canSendNarrowVoice(),
                contact: runtime.sender.canSendNarrowContact(),
                location: runtime.sender.canSendNarrowLocation(),
                reply: runtime.sender.canSendNarrowReply()
            });
            const faceTime = () => [
                runtime.supportsFaceTimeLinkCreation(),
                runtime.supportsFaceTimeCallStart(),
                runtime.supportsFaceTimeCallAnswer(),
                runtime.supportsFaceTimeCallLeave()
            ];
            let helper: net.Socket | undefined;
            let unauthenticated: net.Socket | undefined;

            try {
                const started = await supervisor.start();
                if (!started.ok) assert.fail(`the helper services did not start: ${started.error.name}`);
                assert.equal(Object.keys(capabilities()).length, 27);
                assert.deepEqual(capabilities(), expected(false), "nothing is live before the helper authenticates");

                // The injector waits a fixed second before it launches the app, so allow more time here.
                await waitFor(() => launch !== undefined, "the helper launch was not scheduled", 400);
                helper = await authenticateFakeHelper(launch!);
                await waitFor(() => runtime.imessageAvailability.isConnected(), "the helper did not authenticate");
                assert.deepEqual(capabilities(), expected(true));
                assert.deepEqual(narrowSends(), {
                    attachment: withStaging,
                    voice: withStaging,
                    contact: withStaging,
                    location: withStaging,
                    reply: true
                });
                assert.deepEqual(faceTime(), [false, false, false, false], "no FaceTime capability comes with it");
                const typingEvent = { guid: "iMessage;-;test-recipient", display: true };
                helper.write(encodeFrame({ event: "typing-indicator", data: typingEvent }));
                await waitFor(() => typingEvents.length > 0, "the helper's typing event was not delivered");
                assert.deepEqual(typingEvents, [{ event: "typing-indicator", data: typingEvent }]);
                helper.write(aliasFrame);
                await waitFor(() => removedAliases.length > 0, "the helper's aliases-removed event was not delivered");
                assert.deepEqual(removedAliases, [["+15550001111"]]);
                assert.equal(typingEvents.length, 1, "the alias event is not a typing event");

                helper.destroy();
                helper = undefined;
                await waitFor(() => !runtime.imessageAvailability.isConnected(), "the helper did not disconnect");
                assert.deepEqual(capabilities(), expected(false), "everything is off again once the helper leaves");
                // A new socket that skips the handshake writes the same typing frame. The listener stays up for
                // the helper's return, so the transport's handshake check is what keeps this frame from the app.
                unauthenticated = await new Promise<net.Socket>((resolve, reject) => {
                    const socket = net.connect(launch!.socketPath, () => resolve(socket));
                    // It stays attached, so an error after the transport drops this socket cannot crash the test.
                    socket.on("error", reject);
                });
                unauthenticated.write(encodeFrame({ event: "typing-indicator", data: typingEvent }));
                unauthenticated.write(aliasFrame);
                await new Promise(resolve => setTimeout(resolve, 100));
                assert.deepEqual(removedAliases, [["+15550001111"]], "nor an alias event from that socket");
                assert.deepEqual(
                    typingEvents,
                    [{ event: "typing-indicator", data: typingEvent }],
                    "no typing event arrives after the helper leaves, even from a socket that skips the handshake"
                );
                assert.deepEqual(narrowSends(), {
                    attachment: false,
                    voice: false,
                    contact: false,
                    location: false,
                    reply: false
                });
            } finally {
                helper?.destroy();
                unauthenticated?.destroy();
                await supervisor.stop();
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

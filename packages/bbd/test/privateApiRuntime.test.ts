import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { HELPER_PROTOCOL_VERSION } from "@bluebubbles/protocol";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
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

async function waitFor(check: () => boolean, message: string): Promise<void> {
    for (let attempt = 0; attempt < 150; attempt++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(message);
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
            configStore: new InMemoryConfigStore(),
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
        assert.equal(runtime.faceTimeTransport.isConnected(), false);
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
        assert.equal(runtime.supportsIMessageAccountStatus(), false, "account reads require their own source gate");
        assert.equal(
            runtime.supportsIMessageAliasChange(),
            false,
            "alias mutation has an independent default-off gate"
        );
        assert.equal(runtime.supportsIMessageReadState(), false, "read state has an independent default-off gate");
        assert.equal(runtime.supportsIMessageEdit(), false, "editing has an independent default-off gate");
        assert.equal(runtime.supportsIMessageUnsend(), false, "unsend has an independent default-off gate");
        assert.equal(
            runtime.supportsIMessagePlainText(),
            false,
            "canonical-GUID plain sends have an independent default-off gate"
        );
        assert.equal(runtime.imessageTextSender.isConnected(), false);
        assert.equal(
            runtime.supportsIMessageRemoteDelete(),
            false,
            "whole-message remote deletion has an independent default-off gate"
        );
        assert.equal(runtime.supportsIMessageEffects(), false, "effects have an independent default-off gate");
        assert.equal(runtime.supportsIMessageMentions(), false, "mentions have an independent default-off gate");
        assert.equal(
            runtime.supportsIMessageFormattedMessages(),
            false,
            "formatted messages have an independent default-off gate"
        );
        assert.equal(runtime.supportsIMessageGroupRename(), false, "group rename has an independent default-off gate");
        assert.equal(runtime.supportsIMessageGroupPhoto(), false, "group photos have an independent default-off gate");
        assert.equal(
            runtime.supportsIMessageGroupParticipantAdd(),
            false,
            "group participant addition has an independent default-off gate"
        );
        assert.equal(
            runtime.supportsIMessageGroupParticipantRemove(),
            false,
            "group participant removal has an independent default-off gate"
        );
        assert.equal(runtime.supportsIMessageGroupLeave(), false, "group leave has an independent default-off gate");
        assert.equal(runtime.supportsIMessageTyping(), false, "typing has an independent default-off gate");
        assert.equal(runtime.supportsIMessageNewChat(), false, "the verified artifact never enables writes by itself");
        assert.equal(runtime.supportsIMessageAttachmentUpload(), false, "the attachment source gate defaults off");
        assert.equal(runtime.supportsIMessageVoiceUpload(), false, "the voice source gate defaults off");
        assert.equal(runtime.supportsIMessagePdfAttachmentUpload(), false, "the PDF source gate defaults off");
        assert.equal(runtime.supportsIMessageAttachmentCaptionUpload(), false, "the caption source gate defaults off");
        assert.equal(runtime.supportsIMessageReactions(), false, "the reaction source gate defaults off");
        assert.equal(
            runtime.supportsIMessageScheduledAttachment(),
            false,
            "the scheduled-file source gate defaults off"
        );
        assert.equal(runtime.supportsIMessageContact(), false, "the contact source gate defaults off");
        assert.equal(runtime.supportsIMessageReplies(), false, "the reply source gate defaults off");
        assert.equal(runtime.supportsIMessageLocation(), false, "the location source gate defaults off");
        assert.equal(runtime.sender.canSendNarrowAttachment(), false);
        assert.equal(runtime.sender.canSendNarrowVoice(), false);
        assert.equal(runtime.sender.canSendNarrowContact(), false);
        assert.equal(runtime.sender.canSendNarrowReply(), false);
        assert.equal(runtime.sender.canSendNarrowLocation(), false);
        for (const transport of [runtime.messagesTransport, runtime.faceTimeTransport]) {
            await assert.rejects(
                transport.send({ action: "send-message", data: { message: "must not dispatch" } }),
                error =>
                    error instanceof PrivateApiTransportError &&
                    error.dispatchState === "not_dispatched" &&
                    error.message === "Private API mutations are unavailable"
            );
        }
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
            const rendezvous = JSON.parse(fs.readFileSync(handshakePath, "utf8")) as Record<string, unknown>;
            assert.deepEqual(rendezvous, { socketPath: path.join(root, "Messages", "bb-pa.sock") });
            assert.equal(Object.hasOwn(rendezvous, "secret"), false);

            await runtime.services.injector.start();
            await waitFor(() => capturedLaunch !== undefined, "the read-only helper launch was not scheduled");
            assert.equal(capturedLaunch!.dylibPath, helperPath);
            assert.equal(capturedLaunch!.expectedSha256, helperSha256);
            assert.equal(capturedLaunch!.socketPath, rendezvous["socketPath"]);
            assert.match(capturedLaunch!.secret, /^[0-9a-f]{48}$/);
            assert.equal(JSON.stringify(rendezvous).includes(capturedLaunch!.secret), false);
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
            configStore: new InMemoryConfigStore(),
            attachmentStager: new FakeAttachmentStager(),
            enableFaceTimeLinkCreation: true,
            enableFaceTimeCallStart: true,
            enableFaceTimeCallAnswer: true,
            enableFaceTimeCallLeave: true,
            logger: silent
        });

        assert.equal(runtime.faceTimeTransport.isConnected(), false);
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
            configStore: new InMemoryConfigStore(),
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
        configStore: new InMemoryConfigStore(),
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
        configStore: new InMemoryConfigStore(),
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
        assert.equal(runtime.faceTimeTransport.isConnected(), false, "the broad FaceTime transport stays closed");
        assert.equal(runtime.supportsFaceTimeLinkCreation(), false, "an artifact alone is not a live capability");
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, false);
        await runtime.services.faceTimeNarrowTransport.start();
        assert.equal((await runtime.services.faceTimeNarrowTransport.health?.())?.ok, false);

        const rendezvous = JSON.parse(fs.readFileSync(faceTimeHandshakePath, "utf8")) as Record<string, unknown>;
        assert.deepEqual(rendezvous, { socketPath: faceTimeSocketPath });
        assert.equal(Object.hasOwn(rendezvous, "secret"), false);
        const receiptText = fs.readFileSync(faceTimeReceiptPath, "utf8");
        assert.equal((JSON.parse(receiptText) as Record<string, unknown>)["role"], "facetime");
        assert.equal(receiptText.includes(faceTimeSocketPath), false);

        await runtime.services.injector.start();
        await waitFor(() => capturedLaunch !== undefined, "the FaceTime-only helper launch was not scheduled");
        assert.equal((await runtime.services.injector.health?.())?.ok, true);
        assert.equal(capturedBinaryPath, "/System/Applications/FaceTime.app/Contents/MacOS/FaceTime");
        assert.equal(capturedLaunch!.dylibPath, helperPath);
        assert.equal(capturedLaunch!.expectedSha256, helperSha256);
        assert.equal(capturedLaunch!.socketPath, rendezvous["socketPath"]);
        assert.match(capturedLaunch!.secret, /^[0-9a-f]{48}$/);
        assert.equal(JSON.stringify(rendezvous).includes(capturedLaunch!.secret), false);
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
            runtime.faceTimeTransport.send({ action: "start-facetime", data: { addresses: ["+15551234567"] } }),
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

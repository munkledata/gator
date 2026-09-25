import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { HelperLaunchMaterial, HelperProcessRunner } from "../src/host-platform/HelperInjector";
import { PrivateApiTransportError } from "../src/private-api/PrivateApiTransport";
import { composePrivateApiRuntime } from "../src/private-api/composePrivateApiRuntime";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";

const silent = createConsoleLogger("private-api-runtime-test", { level: "fatal" });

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
        assert.equal(runtime.imessageAvailability.isConnected(), false);
        assert.equal(runtime.imessageAccountStatus.isConnected(), false);
        assert.equal(runtime.supportsIMessageAccountStatus(), false, "account reads require their own source gate");
        assert.equal(runtime.supportsIMessageAliasChange(), false, "alias mutation has an independent default-off gate");
        assert.equal(runtime.supportsIMessageReadState(), false, "read state has an independent default-off gate");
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
        assert.equal(runtime.sender.canSendNarrowAttachment(), false);
        assert.equal(runtime.sender.canSendNarrowVoice(), false);
        for (const transport of [runtime.messagesTransport, runtime.faceTimeTransport]) {
            await assert.rejects(
                transport.send({ action: "send-message", data: { message: "must not dispatch" } }),
                error =>
                    error instanceof PrivateApiTransportError &&
                    error.dispatchState === "not_dispatched" &&
                    error.message === "Private API mutations are unavailable"
            );
        }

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

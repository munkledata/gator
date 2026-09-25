import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HelperIMessageAttachmentUploader } from "../src/private-api/IMessageAttachmentUploader";
import { HelperIMessageVoiceUploader } from "../src/private-api/IMessageVoiceUploader";
import { PrivateApiTransportError, type TransportRequest } from "../src/private-api/PrivateApiTransport";

test("narrow attachment adapter sends only one canonical staged file command", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-narrow-image-"));
    const root = path.join(temp, "gator-server");
    const canonicalRoot = fs.realpathSync(temp);
    fs.mkdirSync(path.join(canonicalRoot, "gator-server"));
    const staged = path.join(canonicalRoot, "gator-server", `gator-upload-${randomUUID()}`);
    fs.mkdirSync(staged, { mode: 0o700 });
    const filePath = path.join(staged, "photo.png");
    fs.writeFileSync(filePath, Buffer.from("89504e470d0a1a0a", "hex"), { mode: 0o600 });
    const requests: TransportRequest[] = [];
    const adapter = new HelperIMessageAttachmentUploader(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: "message-guid" };
            }
        },
        root
    );
    try {
        assert.deepEqual(await adapter.sendAttachment({ chatGuid: "any;-;+15551234567", filePath }), {
            identifier: "message-guid"
        });
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0], {
            action: "send-attachment",
            data: { chatGuid: "any;-;+15551234567", filePath }
        });
        await assert.rejects(
            adapter.sendAttachment({ chatGuid: "any;-;+15551234567", filePath, message: "must stay gated" }),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        assert.equal(requests.length, 1, "a connected helper alone never enables caption writes");

        const captionAdapter = new HelperIMessageAttachmentUploader(
            {
                isConnected: () => true,
                send: async request => {
                    requests.push(request);
                    return { identifier: "message-guid" };
                }
            },
            root,
            true
        );
        assert.deepEqual(
            await captionAdapter.sendAttachment({
                chatGuid: "any;-;+15551234567",
                filePath,
                message: "  photo caption ✓  "
            }),
            { identifier: "message-guid" }
        );
        assert.deepEqual(requests[1], {
            action: "send-attachment",
            data: { chatGuid: "any;-;+15551234567", filePath, message: "  photo caption ✓  " }
        });
        for (const invalid of [
            { chatGuid: "any;+;group", filePath },
            { chatGuid: "SMS;-;+15551234567", filePath },
            { chatGuid: "any;-;+15551234567", filePath: path.join(canonicalRoot, "gator-server", "other.png") }
        ]) {
            await assert.rejects(
                adapter.sendAttachment(invalid),
                error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
            );
        }
        await assert.rejects(
            captionAdapter.sendAttachment({ chatGuid: "any;-;+15551234567", filePath, message: "  " }),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        assert.equal(requests.length, 2);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test("voice adapter emits only the fixed audio command for a staged M4A", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-narrow-voice-"));
    const canonicalRoot = fs.realpathSync(temp);
    const staged = path.join(canonicalRoot, `gator-upload-${randomUUID()}`);
    fs.mkdirSync(staged, { mode: 0o700 });
    const filePath = path.join(staged, "note.m4a");
    fs.writeFileSync(filePath, Buffer.from("00000018667479704d344120000000004d34412069736f6d", "hex"));
    const requests: TransportRequest[] = [];
    const adapter = new HelperIMessageVoiceUploader(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: "voice-guid" };
            }
        },
        canonicalRoot
    );
    try {
        assert.deepEqual(await adapter.sendVoice({ chatGuid: "iMessage;-;+15551234567", filePath }), {
            identifier: "voice-guid"
        });
        assert.deepEqual(requests, [{
            action: "send-attachment",
            data: { chatGuid: "iMessage;-;+15551234567", filePath, isAudioMessage: true }
        }]);
        await assert.rejects(
            adapter.sendVoice({ chatGuid: "any;+;group", filePath }),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        await assert.rejects(
            adapter.sendVoice({ chatGuid: "iMessage;-;+15551234567", filePath, message: "caption" } as never),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        assert.equal(requests.length, 1);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

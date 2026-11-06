import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { mountRestoredAttachmentsRoute, RESTORED_ATTACHMENTS_UPLOAD_PATH } from "../src/api/restoredAttachmentsRoute";
import { UploadConcurrencyGate } from "../src/api/uploadStaging";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { HelperIMessageAttachmentsSender } from "../src/private-api/IMessageAttachmentsSender";
import {
    DISABLED_IMESSAGE_RESTORED_FEATURES,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("fp006-route", { level: "fatal" });
const BOUNDARY = "----fp006-boundary";
const DIRECT = "any;-;+15551234567";
const GROUP = "any;+;chat123456";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42", "latin1"), Buffer.alloc(8, 7)]);

class FakeTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    constructor(private readonly reply: (request: TransportRequest) => TransportResponse) {}
    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return this.reply(request);
    }
    isConnected(): boolean {
        return true;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

function gate(...features: IMessageRestoredFeature[]): IMessageRestoredFeatureGate {
    return { acceptsAnyGroupPrefix: () => true, isEnabled: feature => features.includes(feature) };
}

function body(fields: Record<string, string>, files: Array<{ name: string; data: Buffer }>): Buffer {
    const chunks: Buffer[] = [];
    for (const [name, value] of Object.entries(fields)) {
        chunks.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    for (const file of files) {
        chunks.push(
            Buffer.from(
                `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${file.name}"\r\n` +
                    "Content-Type: application/octet-stream\r\n\r\n"
            ),
            file.data,
            Buffer.from("\r\n")
        );
    }
    chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
    return Buffer.concat(chunks);
}

async function build(
    restoredGate: IMessageRestoredFeatureGate,
    reply: (request: TransportRequest) => TransportResponse = request => ({
        identifier: "new-message-guid",
        extra: { chatGuid: (request.data as { chatGuid: string }).chatGuid }
    }),
    options: {
        uploadGate?: UploadConcurrencyGate;
        service?: (guid: string) => string;
    } = {}
): Promise<{ app: FastifyInstance; transport: FakeTransport; stagingDir: string }> {
    const stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fp006-route-")));
    const transport = new FakeTransport(reply);
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback({ run: async () => "" } as never, logger),
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { gate: restoredGate, attachments: new HelperIMessageAttachmentsSender(transport, stagingDir, restoredGate) }
    );
    const app = Fastify();
    app.register(fastifyMultipart, { throwFileSizeLimit: false, limits: { fileSize: 2 * 1024 * 1024 * 1024 } });
    mountRestoredAttachmentsRoute(app, {
        sender,
        chatReader: {
            getChatByGuid: guid => ({
                guid,
                service_name: options.service?.(guid) ?? "iMessage",
                style: guid.includes(";+;") ? 43 : 45
            })
        },
        idempotency: new IdempotencyCache<SendResult>(),
        auth: { password: "pw" },
        logger,
        uploadGate: options.uploadGate ?? new UploadConcurrencyGate(),
        imessageStagingDir: stagingDir
    });
    await app.ready();
    return { app, transport, stagingDir };
}

const headers = {
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    authorization: "Bearer pw"
};

function stagedFolders(stagingDir: string): string[] {
    return fs.readdirSync(stagingDir).filter(name => name.startsWith("gator-upload-"));
}

test("multi-file upload answers 503 and stages nothing while its switch is off", async () => {
    const { app, transport, stagingDir } = await build(DISABLED_IMESSAGE_RESTORED_FEATURES);
    try {
        const response = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "t1" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "imessage_restored_send_unavailable");
        assert.equal(transport.requests.length, 0);
        assert.deepEqual(stagedFolders(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("multi-file upload sends several typed files as one message and keeps them for imagent", async () => {
    const { app, transport, stagingDir } = await build(
        gate("supports_imessage_attachments_v2", "supports_imessage_group_attachment_upload")
    );
    try {
        const response = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: GROUP, tempGuid: "t2", text: "trip" }, [
                { name: "a.png", data: PNG },
                { name: "b.mp4", data: MP4 }
            ])
        });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().data.guid, "new-message-guid");
        assert.equal(transport.requests.length, 1);
        const sent = transport.requests[0]!;
        assert.equal(sent.action, "send-narrow-attachments");
        const data = sent.data as { chatGuid: string; filePaths: string[]; message: string };
        assert.equal(data.chatGuid, GROUP);
        assert.equal(data.message, "trip");
        assert.deepEqual(
            data.filePaths.map(filePath => path.basename(filePath)),
            ["a.png", "b.mp4"]
        );
        for (const filePath of data.filePaths) {
            assert.match(path.basename(path.dirname(filePath)), /^gator-upload-/);
            assert.equal(fs.existsSync(filePath), true, "kept until the sweeper removes it");
        }
        assert.equal(stagedFolders(stagingDir).length, 1, "one owner-only folder per upload");

        // Same tempGuid and bytes replays the acknowledgement without a second send.
        const replay = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: GROUP, tempGuid: "t2", text: "trip" }, [
                { name: "a.png", data: PNG },
                { name: "b.mp4", data: MP4 }
            ])
        });
        assert.equal(replay.statusCode, 200);
        assert.equal(transport.requests.length, 1);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("multi-file upload refuses groups without the group switch, bad types and too many files before sending", async () => {
    const { app, transport, stagingDir } = await build(gate("supports_imessage_attachments_v2"));
    try {
        const group = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: GROUP, tempGuid: "g" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(group.statusCode, 503);
        const script = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "s" }, [{ name: "run.sh", data: Buffer.from("#!/bin/sh\n") }])
        });
        assert.equal(script.statusCode, 400);
        assert.equal(script.json().error.type, "imessage_attachment_type_unsupported");
        const disguised = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "d" }, [{ name: "photo.jpg", data: PNG }])
        });
        assert.equal(disguised.statusCode, 400);
        assert.equal(disguised.json().error.type, "imessage_attachment_type_unsupported");
        const eleven = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body(
                { chatGuid: DIRECT, tempGuid: "e" },
                Array.from({ length: 11 }, (_, index) => ({ name: `p${index}.png`, data: PNG }))
            )
        });
        assert.equal(eleven.statusCode, 400);
        assert.equal(eleven.json().error.type, "imessage_attachment_too_many_files");
        const noKey = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(noKey.statusCode, 400);
        assert.equal(transport.requests.length, 0, "nothing reached the helper");
        assert.deepEqual(stagedFolders(stagingDir), [], "refused uploads leave no staging behind");
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("a helper refusal is not-sent and removes staging; an unknown outcome keeps staging and is not retried", async () => {
    const refusing = await build(gate("supports_imessage_attachments_v2"), () => ({
        error: "file transfer failed",
        extra: { dispatchState: "not_dispatched" }
    }));
    try {
        const response = await refusing.app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "r" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(response.statusCode, 409, response.body);
        assert.equal(response.json().error.type, "imessage_restored_send_rejected");
        assert.deepEqual(stagedFolders(refusing.stagingDir), []);
    } finally {
        await refusing.app.close();
        fs.rmSync(refusing.stagingDir, { recursive: true, force: true });
    }

    const unknown = await build(gate("supports_imessage_attachments_v2"), () => ({
        error: "send outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    }));
    try {
        const first = await unknown.app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "u" }, [{ name: "a.png", data: PNG }])
        });
        // The retry ledger records the unknown outcome and answers with its fixed non-retryable type.
        assert.equal(first.statusCode, 500, first.body);
        assert.equal(first.json().error.type, "idempotency_outcome_unknown");
        assert.equal(first.json().error.retryable, false);
        assert.equal(stagedFolders(unknown.stagingDir).length, 1, "kept: the helper may have read it");
        const retry = await unknown.app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "u" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(retry.statusCode, 500, retry.body);
        assert.equal(retry.json().error.type, "idempotency_outcome_unknown");
        assert.equal(retry.json().error.retryable, false);
        assert.equal(unknown.transport.requests.length, 1, "the same key is never sent again");
    } finally {
        await unknown.app.close();
        fs.rmSync(unknown.stagingDir, { recursive: true, force: true });
    }
});

test("while switched off the upload takes no upload slot and runs no staging sweep", async () => {
    const uploadGate = new UploadConcurrencyGate();
    let slots = 0;
    const acquire = uploadGate.tryAcquire.bind(uploadGate);
    uploadGate.tryAcquire = async directory => {
        slots += 1;
        return await acquire(directory);
    };
    const { app, transport, stagingDir } = await build(DISABLED_IMESSAGE_RESTORED_FEATURES, undefined, { uploadGate });
    // An old leftover folder that a sweep would remove.
    const leftover = path.join(stagingDir, "gator-upload-00000000-0000-4000-8000-000000000000");
    fs.mkdirSync(leftover, { mode: 0o700 });
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(leftover, old, old);
    try {
        const response = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "off" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.type, "imessage_restored_send_unavailable");
        assert.equal(slots, 0, "no upload slot was taken");
        assert.equal(fs.existsSync(leftover), true, "no staging sweep ran");
        assert.equal(transport.requests.length, 0);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("the chat is proven when the first file starts, before any bytes are staged", async () => {
    // Count staging reservations: each file reserves one right after its folder is created, so a
    // refused chat must reserve none. (The later recheck and the cleanup would hide a late check.)
    const uploadGate = new UploadConcurrencyGate();
    let reservations = 0;
    const reserve = uploadGate.reserveStaging.bind(uploadGate);
    uploadGate.reserveStaging = async (directory, declared) => {
        reservations += 1;
        return await reserve(directory, declared);
    };
    const { app, transport, stagingDir } = await build(
        gate("supports_imessage_attachments_v2", "supports_imessage_group_attachment_upload"),
        undefined,
        { uploadGate, service: guid => (guid === "any;+;sms-group" ? "SMS" : "iMessage") }
    );
    try {
        for (const chatGuid of ["any;+;sms-group", "RCS;-;conversation", "SMS;-;+15551234567"]) {
            const response = await app.inject({
                method: "POST",
                url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
                headers,
                payload: body({ chatGuid, tempGuid: `chat-${chatGuid}` }, [{ name: "a.png", data: PNG }])
            });
            assert.equal(response.statusCode, 400, chatGuid);
            assert.equal(response.json().error.type, "imessage_restored_send_invalid_target", chatGuid);
        }
        assert.equal(reservations, 0, "no file was staged for a refused chat, not even briefly");
        assert.equal(transport.requests.length, 0, "the helper received nothing for a refused chat");
        assert.deepEqual(stagedFolders(stagingDir), [], "nothing was staged for a refused chat");
        // Control: an accepted chat does reserve staging, so the counter really observes staging.
        const accepted = await app.inject({
            method: "POST",
            url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
            headers,
            payload: body({ chatGuid: DIRECT, tempGuid: "chat-accepted" }, [{ name: "a.png", data: PNG }])
        });
        assert.equal(accepted.statusCode, 200, accepted.body);
        assert.equal(reservations, 1);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

test("while switched off a request with no file part also answers 503 before any form field is read", async () => {
    const { app, transport, stagingDir } = await build(DISABLED_IMESSAGE_RESTORED_FEATURES);
    try {
        for (const payload of [body({ chatGuid: DIRECT, tempGuid: "nofile" }, []), body({}, [])]) {
            const response = await app.inject({
                method: "POST",
                url: RESTORED_ATTACHMENTS_UPLOAD_PATH,
                headers,
                payload
            });
            assert.equal(response.statusCode, 503);
            assert.equal(response.json().error.type, "imessage_restored_send_unavailable");
        }
        assert.equal(transport.requests.length, 0);
        assert.deepEqual(stagedFolders(stagingDir), []);
    } finally {
        await app.close();
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
});

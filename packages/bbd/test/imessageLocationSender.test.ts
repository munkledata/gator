import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildVLocation, VLOCATION_FILE_NAME } from "../src/messaging/vlocation";
import { HelperIMessageLocationSender, IMESSAGE_LOCATION_MAX_BYTES } from "../src/private-api/IMessageLocationSender";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

class FakeTransport {
    connected = true;
    requests: TransportRequest[] = [];

    isConnected(): boolean {
        return this.connected;
    }

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return { identifier: "message-guid" };
    }
}

async function stagedLocation(contents = buildVLocation(37.7749, -122.4194), fileName = VLOCATION_FILE_NAME) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bb-location-sender-")));
    const directory = path.join(root, "gator-upload-00000000-0000-4000-8000-000000000001");
    await fs.mkdir(directory, { mode: 0o700 });
    const filePath = path.join(directory, fileName);
    await fs.writeFile(filePath, contents, { mode: 0o600 });
    return { root, filePath };
}

test("location sender admits one canonical staged card through only the fixed helper action", async () => {
    const staged = await stagedLocation();
    try {
        const transport = new FakeTransport();
        const sender = new HelperIMessageLocationSender(transport, staged.root);
        const response = await sender.sendLocation({
            chatGuid: "iMessage;-;+15551234567",
            filePath: staged.filePath
        });

        assert.deepEqual(response, { identifier: "message-guid" });
        assert.deepEqual(transport.requests, [
            {
                action: "send-narrow-location",
                data: { chatGuid: "iMessage;-;+15551234567", filePath: staged.filePath }
            }
        ]);
    } finally {
        await fs.rm(staged.root, { recursive: true, force: true });
    }
});

test("location sender rejects malformed, oversized, renamed, and widened inputs", async t => {
    const cases: Array<{
        name: string;
        contents: string;
        fileName?: string;
        mutate?: (filePath: string) => Record<string, unknown>;
    }> = [
        { name: "wrong envelope", contents: "not a location card" },
        {
            name: "mismatched coordinates",
            contents: buildVLocation(37.7749, -122.4194).replace("&q=37.7749\\,-122.4194", "&q=0\\,0")
        },
        { name: "renamed card", contents: buildVLocation(37.7749, -122.4194), fileName: "location.vcf" },
        { name: "oversized", contents: "A".repeat(IMESSAGE_LOCATION_MAX_BYTES + 1) },
        {
            name: "extra command field",
            contents: buildVLocation(37.7749, -122.4194),
            mutate: filePath => ({ chatGuid: "iMessage;-;+15551234567", filePath, message: "not admitted" })
        }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async () => {
            const staged = await stagedLocation(fixture.contents, fixture.fileName);
            try {
                const transport = new FakeTransport();
                const sender = new HelperIMessageLocationSender(transport, staged.root);
                const input = fixture.mutate?.(staged.filePath) ?? {
                    chatGuid: "iMessage;-;+15551234567",
                    filePath: staged.filePath
                };
                await assert.rejects(
                    () => sender.sendLocation(input as { chatGuid: string; filePath: string }),
                    error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
                );
                assert.equal(transport.requests.length, 0);
            } finally {
                await fs.rm(staged.root, { recursive: true, force: true });
            }
        });
    }
});

test("location sender fails closed when the helper is disconnected", async () => {
    const staged = await stagedLocation();
    try {
        const transport = new FakeTransport();
        transport.connected = false;
        const sender = new HelperIMessageLocationSender(transport, staged.root);
        await assert.rejects(
            () => sender.sendLocation({ chatGuid: "iMessage;-;+15551234567", filePath: staged.filePath }),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        assert.equal(transport.requests.length, 0);
    } finally {
        await fs.rm(staged.root, { recursive: true, force: true });
    }
});

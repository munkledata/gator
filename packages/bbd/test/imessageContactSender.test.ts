import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HelperIMessageContactSender, IMESSAGE_CONTACT_MAX_BYTES } from "../src/private-api/IMessageContactSender";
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

async function stagedVCard(
    contents = "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Lovelace;Ada;;;\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n"
) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bb-contact-sender-")));
    const directory = path.join(root, "gator-upload-00000000-0000-4000-8000-000000000001");
    await fs.mkdir(directory, { mode: 0o700 });
    const filePath = path.join(directory, "Ada_Lovelace.vcf");
    await fs.writeFile(filePath, contents, { mode: 0o600 });
    return { root, filePath };
}

test("contact sender admits one canonical staged vCard through only the fixed helper action", async () => {
    const staged = await stagedVCard();
    try {
        const transport = new FakeTransport();
        const sender = new HelperIMessageContactSender(transport, staged.root);
        const response = await sender.sendContact({
            chatGuid: "iMessage;-;+15551234567",
            filePath: staged.filePath
        });

        assert.deepEqual(response, { identifier: "message-guid" });
        assert.deepEqual(transport.requests, [
            {
                action: "send-narrow-contact",
                data: { chatGuid: "iMessage;-;+15551234567", filePath: staged.filePath }
            }
        ]);
    } finally {
        await fs.rm(staged.root, { recursive: true, force: true });
    }
});

test("contact sender rejects malformed, oversized, and widened inputs before transport", async t => {
    const cases: Array<{ name: string; contents: string; mutate?: (filePath: string) => Record<string, unknown> }> = [
        { name: "wrong envelope", contents: "not a vcard" },
        {
            name: "unapproved property",
            contents:
                "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Lovelace;Ada;;;\r\nFN:Ada\r\nPHOTO:file:///tmp/private\r\nEND:VCARD\r\n"
        },
        {
            name: "control character",
            contents: "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Lovelace;Ada;;;\r\nFN:Ada\tLovelace\r\nEND:VCARD\r\n"
        },
        {
            name: "oversized",
            contents: `BEGIN:VCARD\r\nVERSION:3.0\r\nN:A;B;;;\r\nFN:${"A".repeat(IMESSAGE_CONTACT_MAX_BYTES)}\r\nEND:VCARD\r\n`
        },
        {
            name: "extra command field",
            contents: "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Lovelace;Ada;;;\r\nFN:Ada\r\nEND:VCARD\r\n",
            mutate: filePath => ({
                chatGuid: "iMessage;-;+15551234567",
                filePath,
                message: "not admitted"
            })
        }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async () => {
            const staged = await stagedVCard(fixture.contents);
            try {
                const transport = new FakeTransport();
                const sender = new HelperIMessageContactSender(transport, staged.root);
                const input = fixture.mutate?.(staged.filePath) ?? {
                    chatGuid: "iMessage;-;+15551234567",
                    filePath: staged.filePath
                };
                await assert.rejects(
                    () => sender.sendContact(input as { chatGuid: string; filePath: string }),
                    error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
                );
                assert.equal(transport.requests.length, 0);
            } finally {
                await fs.rm(staged.root, { recursive: true, force: true });
            }
        });
    }
});

test("contact sender fails closed when the helper is disconnected", async () => {
    const staged = await stagedVCard();
    try {
        const transport = new FakeTransport();
        transport.connected = false;
        const sender = new HelperIMessageContactSender(transport, staged.root);
        await assert.rejects(
            () =>
                sender.sendContact({
                    chatGuid: "iMessage;-;+15551234567",
                    filePath: staged.filePath
                }),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
        assert.equal(transport.requests.length, 0);
    } finally {
        await fs.rm(staged.root, { recursive: true, force: true });
    }
});

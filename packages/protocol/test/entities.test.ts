import { test } from "node:test";
import assert from "node:assert/strict";
import type { ContactCardV1, MessageV1, ServerInfoV1 } from "../src/v1/index";

// entities.ts is compile-time-only (interfaces have no runtime footprint), so these tests lock the
// additive contact-card contract via typed object literals: a rename/removal of a field breaks the
// package's `tsc --noEmit` typecheck, and the runtime asserts document the intended shape.

test("ContactCardV1 accepts a full contact with labeled phones + emails", () => {
    const contact: ContactCardV1 = {
        firstName: "Ada",
        lastName: "Lovelace",
        organization: "Analytical Engine",
        phones: [{ number: "+15551234567", label: "cell" }],
        emails: [{ address: "ada@example.com", label: "work" }]
    };
    assert.equal(contact.phones?.[0]?.number, "+15551234567");
    assert.equal(contact.phones?.[0]?.label, "cell");
    assert.equal(contact.emails?.[0]?.address, "ada@example.com");
});

test("ContactCardV1 is presence-driven — every field is optional", () => {
    const contact: ContactCardV1 = {};
    assert.deepEqual(Object.keys(contact), []);
    // Labels are optional on each phone/email too.
    const minimal: ContactCardV1 = { phones: [{ number: "+1" }], emails: [{ address: "x@y.z" }] };
    assert.equal(minimal.phones?.[0]?.label, undefined);
});

test("MessageV1.payloadData carries decoded rich-link metadata; the field is presence-driven", () => {
    // Typed literal locks the additive shape: a rename/removal breaks `tsc --noEmit`.
    const preview: NonNullable<MessageV1["payloadData"]>["urlData"][number] = {
        url: "https://example.com/page",
        originalUrl: "https://example.com/original",
        title: "A Title",
        summary: "A summary.",
        siteName: "Example",
        itemType: "article",
        imageUrl: "https://cdn.example.com/img.jpg",
        iconUrl: "https://example.com/favicon.ico",
        videoUrl: null
    };
    assert.equal(preview.title, "A Title");
    assert.equal(preview.videoUrl, null);
});

test("ServerInfoV1 carries supports_send_contact as a boolean capability flag", () => {
    const info: ServerInfoV1 = {
        version: "1",
        server_version: "1",
        os_version: "Sequoia 15.5",
        private_api: false,
        proxy_service: null,
        supports_header_auth: true,
        supports_message_deleted: false,
        supports_send_contact: true,
        supports_icloud_account: false
    };
    assert.equal(info.supports_send_contact, true);
    assert.equal(typeof info.supports_send_contact, "boolean");
    assert.equal(info.supports_icloud_account, false);
    assert.equal(typeof info.supports_icloud_account, "boolean");
});

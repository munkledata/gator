import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContactCardV1, MessageV1, ServerInfoV1 } from "../src/v1/index";
import type { MessageDeletedPageV1 } from "../src/index";

// entities.ts is compile-time-only (interfaces have no runtime footprint), so these tests lock the
// additive contact-card contract via typed object literals: a rename/removal of a field breaks the
// package's `tsc --noEmit` typecheck, and the runtime asserts document the intended shape.
//
// The package now typechecks these typed literals through `tsconfig.test.json`. `assertContract`
// adds a separate runtime-test ratchet: it runs the real compiler over a fixture of positive
// (must compile) + negative (`@ts-expect-error`, must be rejected) cases, so this file also FAILS
// at `tsx --test` time if a required field goes optional, a field's type changes, or a new required
// field is added to the wire contract.

const here = dirname(fileURLToPath(import.meta.url));
const entitiesModule = resolve(here, "../src/v1/index");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

/**
 * Type-checks a fixture body (which imports the v1 entities from `__ENTITIES__`) with the real
 * `tsc`. Passes only when every positive case compiles AND every `@ts-expect-error` case is still
 * rejected — an unused `@ts-expect-error` (contract weakened) becomes TS2578 and fails the build.
 */
function assertContract(fixtureBody: string): void {
    const dir = mkdtempSync(join(tmpdir(), "protocol-entities-"));
    try {
        const file = join(dir, "fixture.ts");
        writeFileSync(file, fixtureBody.replace(/__ENTITIES__/g, entitiesModule.replace(/\\/g, "/")));
        try {
            execFileSync(
                process.execPath,
                [
                    tsc,
                    "--noEmit",
                    "--strict",
                    "--noUncheckedIndexedAccess",
                    "--moduleResolution",
                    "Bundler",
                    "--module",
                    "ESNext",
                    "--target",
                    "ES2022",
                    "--skipLibCheck",
                    file
                ],
                { stdio: "pipe" }
            );
        } catch (err) {
            const out = (err as { stdout?: Buffer; stderr?: Buffer }).stdout?.toString() ?? "";
            assert.fail(`tsc rejected the entity contract fixture:\n${out}`);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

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

    // Enforce the load-bearing distinctions at compile time: `number`/`address` are REQUIRED on
    // each phone/email; `label` is optional. Fails if any of those flip.
    assertContract(`
        import type { ContactCardV1, ContactPhoneV1, ContactEmailV1 } from "__ENTITIES__";
        const full: ContactCardV1 = {
            firstName: "Ada",
            phones: [{ number: "+15551234567", label: "cell" }],
            emails: [{ address: "ada@example.com", label: "work" }]
        };
        void full;
        // @ts-expect-error a phone must carry a number
        const noNumber: ContactPhoneV1 = { label: "cell" };
        void noNumber;
        // @ts-expect-error an email must carry an address
        const noAddress: ContactEmailV1 = { label: "work" };
        void noAddress;
    `);
});

test("ContactCardV1 is presence-driven — every field is optional", () => {
    const contact: ContactCardV1 = {};
    assert.deepEqual(Object.keys(contact), []);
    // Labels are optional on each phone/email too.
    const minimal: ContactCardV1 = { phones: [{ number: "+1" }], emails: [{ address: "x@y.z" }] };
    assert.equal(minimal.phones?.[0]?.label, undefined);

    // Prove the "every field optional" claim at compile time: an empty ContactCardV1 must type-check,
    // and each field, when present, must still be its declared type. Fails if any field becomes required.
    assertContract(`
        import type { ContactCardV1 } from "__ENTITIES__";
        const empty: ContactCardV1 = {};
        void empty;
        // @ts-expect-error organization is a string, not a number
        const wrongType: ContactCardV1 = { organization: 42 };
        void wrongType;
    `);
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

    // Lock the rich-link shape at compile time: MessageV1.guid is REQUIRED (payloadData is not),
    // and each urlData entry's fields are `string | null`. Fails if guid goes optional or a field's
    // nullability/type changes.
    assertContract(`
        import type { MessageV1 } from "__ENTITIES__";
        type UrlData = NonNullable<MessageV1["payloadData"]>["urlData"][number];
        const preview: UrlData = {
            url: "https://example.com/page",
            originalUrl: null,
            title: "A Title",
            summary: null,
            siteName: "Example",
            itemType: "article",
            imageUrl: null,
            iconUrl: null,
            videoUrl: null
        };
        void preview;
        // @ts-expect-error a message must carry a guid
        const noGuid: MessageV1 = { text: null } as Omit<MessageV1, "guid">;
        void noGuid;
        // @ts-expect-error videoUrl is string | null, not a number
        const badVideo: UrlData = { ...preview, videoUrl: 7 };
        void badVideo;
    `);
});

test("MessageDeletedPageV1 preserves legacy responses and pairs continuation metadata", () => {
    const legacy: MessageDeletedPageV1 = {
        deleted: [{ guid: "message-1", chatGuid: "chat-1", dateDeleted: 1_700_000_000_000 }]
    };
    const continued: MessageDeletedPageV1 = {
        deleted: [{ guid: "message-2", chatGuid: null, dateDeleted: null }],
        cursor: "opaque-server-cursor",
        hasMore: true
    };
    const terminal: MessageDeletedPageV1 = {
        deleted: [],
        cursor: "durable-terminal-cursor",
        hasMore: false
    };

    assert.deepEqual(Object.keys(legacy), ["deleted"]);
    assert.equal(continued.hasMore, true);
    assert.equal(terminal.cursor, "durable-terminal-cursor");

    assertContract(`
        import type { MessageDeletedPageV1 } from "__ENTITIES__";
        const legacy: MessageDeletedPageV1 = {
            deleted: [{ guid: "message-1", chatGuid: "chat-1", dateDeleted: 1700000000000 }]
        };
        const continued: MessageDeletedPageV1 = {
            deleted: [],
            cursor: "opaque-server-cursor",
            hasMore: true
        };
        const terminal: MessageDeletedPageV1 = {
            deleted: [],
            cursor: "durable-terminal-cursor",
            hasMore: false
        };
        void legacy;
        void continued;
        void terminal;
        // @ts-expect-error cursor and hasMore must be emitted together
        const cursorOnly: MessageDeletedPageV1 = { deleted: [], cursor: "partial" };
        void cursorOnly;
        // @ts-expect-error cursor and hasMore must be emitted together
        const hasMoreOnly: MessageDeletedPageV1 = { deleted: [], hasMore: true };
        void hasMoreOnly;
    `);
});

test("ServerInfoV1 carries required boolean capability flags", () => {
    const info: ServerInfoV1 = {
        version: "1",
        server_version: "1",
        os_version: "Sequoia 15.5",
        private_api: false,
        proxy_service: null,
        supports_header_auth: true,
        supports_socket_auth: true,
        supports_download_grants: true,
        legacy_query_auth: true,
        legacy_query_auth_deprecated: true,
        legacy_query_auth_removal_date: "2027-02-01",
        supports_message_deleted: false,
        supports_message_search: true,
        supports_send_contact: true,
        supports_icloud_account: false
    };
    assert.equal(info.supports_send_contact, true);
    assert.equal(typeof info.supports_send_contact, "boolean");
    assert.equal(info.supports_download_grants, true);
    assert.equal(typeof info.supports_download_grants, "boolean");
    assert.equal(info.supports_icloud_account, false);
    assert.equal(typeof info.supports_icloud_account, "boolean");
    assert.equal(info.supports_message_search, true);
    assert.equal(typeof info.supports_message_search, "boolean");

    // Enforce the capability flag's TYPE at compile time (the runtime asserts above can't, since the
    // literal is hard-coded true): supports_send_contact must be a REQUIRED boolean, never a string
    // or absent. Fails if the flag is renamed, dropped, or retyped.
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const flag: Pick<ServerInfoV1, "supports_send_contact"> = { supports_send_contact: true };
        void flag;
        // @ts-expect-error supports_send_contact must be a boolean, not a string
        const wrongType: Pick<ServerInfoV1, "supports_send_contact"> = { supports_send_contact: "yes" };
        void wrongType;
        // @ts-expect-error supports_send_contact is required, not optional
        const missing: Pick<ServerInfoV1, "supports_send_contact"> = {};
        void missing;
        const downloadGrants: Pick<ServerInfoV1, "supports_download_grants"> = { supports_download_grants: true };
        void downloadGrants;
        // @ts-expect-error supports_download_grants must be a boolean, not a string
        const wrongDownloadGrantType: Pick<ServerInfoV1, "supports_download_grants"> = { supports_download_grants: "yes" };
        void wrongDownloadGrantType;
        // @ts-expect-error supports_download_grants is required, not optional
        const missingDownloadGrants: Pick<ServerInfoV1, "supports_download_grants"> = {};
        void missingDownloadGrants;
        const messageSearch: Pick<ServerInfoV1, "supports_message_search"> = { supports_message_search: true };
        void messageSearch;
        // @ts-expect-error supports_message_search must be a boolean, not a string
        const wrongMessageSearchType: Pick<ServerInfoV1, "supports_message_search"> = { supports_message_search: "yes" };
        void wrongMessageSearchType;
        // @ts-expect-error supports_message_search is required, not optional
        const missingMessageSearch: Pick<ServerInfoV1, "supports_message_search"> = {};
        void missingMessageSearch;
    `);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContactCardV1, MessagePartTopologyV1, MessageV1, ServerInfoV1 } from "../src/v1/index";
import {
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    REPAIR_SNAPSHOT_HEADER
} from "../src/index";
import type { MessageDeletedPageV1, RepairSnapshotRequestV1, RepairSnapshotResultV1 } from "../src/index";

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
        type MessageBase = Omit<
            MessageV1,
            "isFromMe" | "tempGuid" | "attemptGuid" | "clientAttemptGeneration"
        >;
        declare const base: MessageBase;
        const ordinary: MessageV1 = { ...base, isFromMe: false };
        const correlated: MessageV1 = {
            ...base,
            isFromMe: true,
            tempGuid: "logical-send",
            attemptGuid: "11111111-1111-4111-8111-111111111111",
            clientAttemptGeneration: 1
        };
        void ordinary;
        void correlated;
        // @ts-expect-error RCS ownership fields must be emitted together
        const partial: MessageV1 = { ...base, isFromMe: true, tempGuid: "logical-send" };
        void partial;
        // @ts-expect-error a generation cannot be emitted without both identities
        const generationOnly: MessageV1 = { ...base, isFromMe: true, clientAttemptGeneration: 1 };
        void generationOnly;
        // @ts-expect-error RCS ownership is valid only on an outbound message
        const inboundCorrelation: MessageV1 = { ...base, isFromMe: false, tempGuid: "logical-send", attemptGuid: "11111111-1111-4111-8111-111111111111", clientAttemptGeneration: 1 };
        void inboundCorrelation;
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
        supports_url_preview_proxy: true,
        supports_repair_snapshot: true,
        legacy_query_auth: false,
        legacy_query_auth_deprecated: true,
        legacy_query_auth_removal_date: "2026-09-13",
        supports_message_deleted: false,
        supports_message_search: true,
        supports_send_contact: true,
        supports_icloud_account: false
    };
    assert.equal(info.supports_send_contact, true);
    assert.equal(typeof info.supports_send_contact, "boolean");
    assert.equal(info.supports_download_grants, true);
    assert.equal(typeof info.supports_download_grants, "boolean");
    assert.equal(info.supports_url_preview_proxy, true);
    assert.equal(info.supports_repair_snapshot, true);
    assert.equal(REPAIR_SNAPSHOT_HEADER, "x-gator-repair-snapshot");
    const begin: RepairSnapshotRequestV1 = { action: "begin" };
    const completed: RepairSnapshotResultV1 = { version: 1, action: "finish", stable: true };
    assert.equal(begin.action, "begin");
    assert.equal(completed.stable, true);
    assert.equal(info.supports_icloud_account, false);
    assert.equal(typeof info.supports_icloud_account, "boolean");
    assert.equal(info.supports_message_search, true);
    assert.equal(typeof info.supports_message_search, "boolean");

    // Enforce the capability flag's TYPE at compile time (the runtime asserts above can't, since the
    // literal is hard-coded true): supports_send_contact must be a REQUIRED boolean, never a string
    // or absent. Fails if the flag is renamed, dropped, or retyped.
    assertContract(`
        import type { AttachmentV1, ServerInfoV1 } from "__ENTITIES__";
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
        const previewProxy: Pick<ServerInfoV1, "supports_url_preview_proxy"> = { supports_url_preview_proxy: true };
        void previewProxy;
        const oldServerWithoutPreviewProxy: Pick<ServerInfoV1, "supports_url_preview_proxy"> = {};
        void oldServerWithoutPreviewProxy;
        // @ts-expect-error supports_url_preview_proxy must be a boolean when present
        const wrongPreviewProxyType: Pick<ServerInfoV1, "supports_url_preview_proxy"> = { supports_url_preview_proxy: "yes" };
        void wrongPreviewProxyType;
        const videoPoster: Pick<ServerInfoV1, "supports_video_poster"> = { supports_video_poster: true };
        void videoPoster;
        const oldServerWithoutVideoPoster: Pick<ServerInfoV1, "supports_video_poster"> = {};
        void oldServerWithoutVideoPoster;
        // @ts-expect-error supports_video_poster must be a boolean when present
        const wrongVideoPosterType: Pick<ServerInfoV1, "supports_video_poster"> = { supports_video_poster: "yes" };
        void wrongVideoPosterType;
        const livePhoto: Pick<ServerInfoV1, "supports_live_photo"> = { supports_live_photo: true };
        void livePhoto;
        const oldServerWithoutLivePhoto: Pick<ServerInfoV1, "supports_live_photo"> = {};
        void oldServerWithoutLivePhoto;
        // @ts-expect-error supports_live_photo must be a boolean when present
        const wrongLivePhotoType: Pick<ServerInfoV1, "supports_live_photo"> = { supports_live_photo: "yes" };
        void wrongLivePhotoType;
        const liveStill: Pick<AttachmentV1, "hasLivePhoto"> = { hasLivePhoto: true };
        void liveStill;
        const ordinaryStill: Pick<AttachmentV1, "hasLivePhoto"> = {};
        void ordinaryStill;
        // @ts-expect-error hasLivePhoto is only ever present as true
        const falseLivePhoto: Pick<AttachmentV1, "hasLivePhoto"> = { hasLivePhoto: false };
        void falseLivePhoto;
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

test("attachment-text capability negotiation is service-specific and old-server safe", () => {
    const supported: Pick<
        ServerInfoV1,
        "supports_rcs_text_with_attachment" | "supports_imessage_text_with_attachment"
    > = {
        supports_rcs_text_with_attachment: true,
        supports_imessage_text_with_attachment: false
    };
    const oldServer: Pick<
        ServerInfoV1,
        "supports_rcs_text_with_attachment" | "supports_imessage_text_with_attachment"
    > = {};

    assert.equal(supported.supports_rcs_text_with_attachment, true);
    assert.equal(supported.supports_imessage_text_with_attachment, false);
    assert.equal(oldServer.supports_rcs_text_with_attachment, undefined);
    assert.equal(MESSAGE_PART_INDEX_MAX, 10_000);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_rcs_text_with_attachment"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_rcs_text_with_attachment"> = {
            // @ts-expect-error capability flags are booleans when present
            supports_rcs_text_with_attachment: "yes"
        };
        void wrong;
    `);
});

test("narrow iMessage reply capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_replies"> = {
        supports_imessage_replies: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_replies"> = {};

    assert.equal(supported.supports_imessage_replies, true);
    assert.equal(oldServer.supports_imessage_replies, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_imessage_replies"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_imessage_replies"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_imessage_replies: "yes"
        };
        void wrong;
    `);
});

test("narrow iMessage edit capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_edit"> = {
        supports_imessage_edit: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_edit"> = {};

    assert.equal(supported.supports_imessage_edit, true);
    assert.equal(oldServer.supports_imessage_edit, undefined);
});

test("narrow iMessage effects capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_effects"> = {
        supports_imessage_effects: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_effects"> = {};

    assert.equal(supported.supports_imessage_effects, true);
    assert.equal(oldServer.supports_imessage_effects, undefined);
});

test("narrow iMessage mentions capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_mentions"> = {
        supports_imessage_mentions: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_mentions"> = {};

    assert.equal(supported.supports_imessage_mentions, true);
    assert.equal(oldServer.supports_imessage_mentions, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_imessage_mentions"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_imessage_mentions"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_imessage_mentions: "yes"
        };
        void wrong;
    `);
});

test("narrow formatted iMessage capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_formatted_messages"> = {
        supports_imessage_formatted_messages: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_formatted_messages"> = {};

    assert.equal(supported.supports_imessage_formatted_messages, true);
    assert.equal(oldServer.supports_imessage_formatted_messages, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_imessage_formatted_messages"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_imessage_formatted_messages"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_imessage_formatted_messages: "yes"
        };
        void wrong;
    `);
});

test("narrow iMessage group-rename capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_group_rename"> = {
        supports_imessage_group_rename: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_group_rename"> = {};

    assert.equal(supported.supports_imessage_group_rename, true);
    assert.equal(oldServer.supports_imessage_group_rename, undefined);
});

test("narrow iMessage group-photo capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_group_photo"> = {
        supports_imessage_group_photo: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_group_photo"> = {};

    assert.equal(supported.supports_imessage_group_photo, true);
    assert.equal(oldServer.supports_imessage_group_photo, undefined);
});

test("narrow iMessage group-participant-add capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_group_participant_add"> = {
        supports_imessage_group_participant_add: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_group_participant_add"> = {};

    assert.equal(supported.supports_imessage_group_participant_add, true);
    assert.equal(oldServer.supports_imessage_group_participant_add, undefined);
});

test("narrow iMessage group-participant-remove capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_group_participant_remove"> = {
        supports_imessage_group_participant_remove: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_group_participant_remove"> = {};

    assert.equal(supported.supports_imessage_group_participant_remove, true);
    assert.equal(oldServer.supports_imessage_group_participant_remove, undefined);
});

test("narrow iMessage group-leave capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_group_leave"> = {
        supports_imessage_group_leave: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_group_leave"> = {};

    assert.equal(supported.supports_imessage_group_leave, true);
    assert.equal(oldServer.supports_imessage_group_leave, undefined);
});

test("plain FaceTime-link capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_facetime_link_creation"> = {
        supports_facetime_link_creation: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_facetime_link_creation"> = {};

    assert.equal(supported.supports_facetime_link_creation, true);
    assert.equal(oldServer.supports_facetime_link_creation, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_facetime_link_creation"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_facetime_link_creation"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_facetime_link_creation: "yes"
        };
        void wrong;
    `);
});

test("narrow FaceTime call-start capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_facetime_call_start"> = {
        supports_facetime_call_start: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_facetime_call_start"> = {};

    assert.equal(supported.supports_facetime_call_start, true);
    assert.equal(oldServer.supports_facetime_call_start, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_facetime_call_start"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_facetime_call_start"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_facetime_call_start: "yes"
        };
        void wrong;
    `);
});

test("narrow FaceTime call-control capabilities are additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_facetime_call_answer" | "supports_facetime_call_leave"> = {
        supports_facetime_call_answer: true,
        supports_facetime_call_leave: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_facetime_call_answer" | "supports_facetime_call_leave"> = {};

    assert.equal(supported.supports_facetime_call_answer, true);
    assert.equal(supported.supports_facetime_call_leave, true);
    assert.equal(oldServer.supports_facetime_call_answer, undefined);
    assert.equal(oldServer.supports_facetime_call_leave, undefined);
});

test("narrow iMessage unsend capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_unsend"> = {
        supports_imessage_unsend: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_unsend"> = {};

    assert.equal(supported.supports_imessage_unsend, true);
    assert.equal(oldServer.supports_imessage_unsend, undefined);
});

test("whole-message remote-delete capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_remote_delete"> = {
        supports_imessage_remote_delete: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_remote_delete"> = {};

    assert.equal(supported.supports_imessage_remote_delete, true);
    assert.equal(oldServer.supports_imessage_remote_delete, undefined);
});

test("narrow iMessage location capability is additive and old-server safe", () => {
    const supported: Pick<ServerInfoV1, "supports_imessage_location"> = {
        supports_imessage_location: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_imessage_location"> = {};

    assert.equal(supported.supports_imessage_location, true);
    assert.equal(oldServer.supports_imessage_location, undefined);
    assertContract(`
        import type { ServerInfoV1 } from "__ENTITIES__";
        const oldServer: Pick<ServerInfoV1, "supports_imessage_location"> = {};
        void oldServer;
        const wrong: Pick<ServerInfoV1, "supports_imessage_location"> = {
            // @ts-expect-error capability flag must be boolean when present
            supports_imessage_location: "yes"
        };
        void wrong;
    `);
});

test("message part topology preserves gapped Apple ids and remains old-server safe", () => {
    const topology: MessagePartTopologyV1 = {
        complete: true,
        originalPartIndexes: [0, 2, 7],
        currentParts: [
            { index: 0, kind: "text" },
            { index: 7, kind: "attachment", attachmentGuids: ["a"] }
        ],
        attachmentOwnership: [
            // A removed attachment owner deliberately need not appear in currentParts.
            { attachmentGuid: "removed", partIndex: 2 },
            { attachmentGuid: "a", partIndex: 7 }
        ]
    };
    const capable: Pick<ServerInfoV1, "supports_message_part_topology"> = {
        supports_message_part_topology: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_message_part_topology"> = {};

    assert.deepEqual(topology.originalPartIndexes, [0, 2, 7]);
    assert.equal(capable.supports_message_part_topology, true);
    assert.equal(oldServer.supports_message_part_topology, undefined);
    assert.equal(MESSAGE_PART_TOPOLOGY_MAX_PARTS, 128);
    assert.equal(MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP, 256);
    assert.equal(MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES, 1_024);
    assertContract(`
        import type { MessagePartTopologyV1 } from "__ENTITIES__";
        const valid: MessagePartTopologyV1 = {
            complete: false,
            originalPartIndexes: [5],
            currentParts: [{ index: 5, kind: "unknown" }],
            attachmentOwnership: []
        };
        void valid;
        const wrongKind: MessagePartTopologyV1 = {
            complete: true,
            originalPartIndexes: [0],
            currentParts: [{
                index: 0,
                // @ts-expect-error topology kinds are a closed union
                kind: "video"
            }],
            attachmentOwnership: []
        };
        void wrongKind;
    `);
});

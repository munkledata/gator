import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";
import {
    REPAIR_SNAPSHOT_HEADER, type ChatV1, type MessageV1, type MessageStatePageV1,
    type MessageStateChangedV1, type ProviderRepairResultV2
} from "@bluebubbles/protocol";
import { composeChatDatabase } from "../src/data/imessage/composeChatDatabase";
import { composeMessageState } from "../src/bootstrap/composeMessageState";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";
import { DeviceCredentialStore } from "../src/data/config-db/DeviceCredentialStore";
import { DeletionObservationStore } from "../src/data/config-db/DeletionObservationStore";
import { DeletionObservationCoordinator } from "../src/data/imessage/DeletionObservationCoordinator";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { rcsChatGuid } from "../src/rcs/rcsProviderIdentity";
import { OperationRegistry } from "../src/api/registry";
import { withDeviceScopes } from "../src/api/Operation";
import { mountFastify, LOCAL_AUTH_HEADER } from "../src/api/fastifyAdapter";
import { buildReadOperations } from "../src/api/operations/readOperations";
import { buildRecoveryOperations, withRepairSnapshotPageFence } from "../src/api/operations/recoveryOperations";
import { buildMessageStateOperations } from "../src/api/operations/messageStateOperations";
import { RepairSnapshotFence, readRepairSnapshotSource } from "../src/recovery/RepairSnapshotFence";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("synthetic-message-state-http", { level: "fatal" });
const RCS_EPOCH = `gpe1_${"A".repeat(43)}`;
const CHAT_A = "iMessage;-;synthetic-a";
const CHAT_B = "iMessage;-;synthetic-b";
const STATE = "/api/v1/sync/message-state";
const REPAIR = "/api/v1/sync/repair-snapshot";
const HYDRATE = `${STATE}/message`;
const PRUNE = "/api/v1/admin/sync/message-state/prune";
const CONTEXT = { version: 1 as const, provider: "imessage" as const };
const LOCAL_TOKEN = "example-sync-local-capability";
const SHARED_PASSWORD = "example-sync-shared-password";
type Begin = Extract<ProviderRepairResultV2, { action: "begin" }>;
type Finish = Extract<ProviderRepairResultV2, { action: "finish" }>;

function seedSource(file: string): Database.Database {
    const db = new Database(file);
    db.pragma("journal_mode = WAL");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 1, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER, delete_date INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, mime_type TEXT, transfer_name TEXT,
            total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO handle VALUES(1,'+15555550123','us','iMessage',NULL);
        INSERT INTO message(ROWID,guid,text,date) VALUES
            (1,'active-a','active a',1000000000),(2,'active-b','active b',2000000000),
            (3,'recently-deleted','deleted text',3000000000),(4,'inactive','inactive row',4000000000);
        INSERT INTO chat_message_join VALUES(1,1),(2,2),(1,3);
        INSERT INTO chat_recoverable_message_join VALUES(1,3,5000000000);
        INSERT INTO chat_handle_join VALUES(1,1),(2,1);
        INSERT INTO attachment VALUES(1,'synthetic-attachment','image/png','synthetic.png',123,0,0);
        INSERT INTO message_attachment_join VALUES(3,1);
    `);
    const chat = db.prepare("INSERT INTO chat(ROWID,guid,chat_identifier,display_name,style) VALUES(?,?,?,?,45)");
    chat.run(1, CHAT_A, "synthetic-a", "Apple A");
    chat.run(2, CHAT_B, "synthetic-b", "Apple B");
    return db;
}

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-sync-http-"));
    const sourcePath = path.join(root, "synthetic-chat.db");
    const writer = seedSource(sourcePath);
    const source = composeChatDatabase({ databasePath: sourcePath, logger });
    const application = new TestApplicationDatabase(path.join(root, "config.db"));
    const credentials = new DeviceCredentialStore(application.connection);
    const reader = credentials.issue("Synthetic reader", ["messages:read"]);
    const otherReader = credentials.issue("Other synthetic reader", ["messages:read"]);
    const reduced = credentials.issue("Synthetic server-only", ["server:read"]);
    const published: MessageStateChangedV1[] = [];
    const state = composeMessageState({ connection: application.connection, chatDatabase: source,
        userDataDirectory: root, onCommitted: events => { published.push(...events); } });
    const legacyStore = new DeletionObservationStore(application.connection);
    legacyStore.startRuntimeEpoch();
    const legacy = new DeletionObservationCoordinator(source.deletedMessageReader, legacyStore);
    const rcs = new RcsCacheStore(path.join(root, "rcs-cache.db"));
    rcs.clearForProviderEpoch("synthetic-phone", RCS_EPOCH);
    for (const id of ["newest", "second"]) rcs.upsertConversation({
        conversationID: id, providerEpoch: RCS_EPOCH, type: "RCS", name: `Synthetic RCS ${id}`,
        participants: ["+15555550456"], isGroup: false, unread: false, lastMessageSnippet: "RCS stays separate",
        lastMessageTimestampMs: id === "newest" ? 2_000_000_000_001 : 2_000_000_000_000
    });
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => !source.unavailable && source.database.open,
        readChatDataVersion: () => source.database.pragma("data_version", { simple: true }) as number,
        readConfigAuthority: () => ({ generation: "synthetic-config-generation", revision: 0 }),
        prepareDeletionLedger: () => legacy.observeCurrent(readRepairSnapshotSource),
        readDeletionAuthority: () => legacyStore.readAuthority(), readRcsEnabled: () => true,
        messageState: { prepare: state.observe, authority: state.authority,
            checkpoint: owner => state.store.checkpointAtHead(owner) }
    });
    const reads = buildReadOperations({ ...source, deletionObservationStore: legacyStore,
        deletionObservationCoordinator: legacy, messageState: state, rcsCacheStore: rcs,
        rcsEnabled: () => true, rcsProviderEpoch: () => RCS_EPOCH });
    // Use the same builders, fence and scope assignment as composeOperationRegistry, omitting
    // unrelated action/native/network services from this disposable HTTP fixture.
    const registry = new OperationRegistry()
        .registerAll(withDeviceScopes(withRepairSnapshotPageFence(reads, fence), ["messages:read"]))
        .registerAll(withDeviceScopes(buildRecoveryOperations(fence), ["messages:read"]))
        .registerAll(buildMessageStateOperations(state));
    const app = Fastify();
    mountFastify(app, registry, { logger, auth: { password: SHARED_PASSWORD, localToken: LOCAL_TOKEN,
        deviceCredentials: credentials }, allowLocalAdmin: true });
    const bearer = (token = reader.token) => ({ authorization: `Bearer ${token}` });
    const post = (url: string, payload: object, headers: Record<string, string> = bearer()) =>
        app.inject({ method: "POST", url, payload, headers });
    const begin = async () => {
        const response = await post(REPAIR, { version: 2, provider: "imessage", action: "begin" });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ data: Begin }>().data;
    };
    const page = (token: string, offset = 0) => post("/api/v1/chat/query", { limit: 1, offset, with: ["lastMessage"] },
        { ...bearer(), [REPAIR_SNAPSHOT_HEADER]: token });
    return { root, sourcePath, writer, source, application, credentials, reader, otherReader, reduced,
        state, published, app, post, begin, page, bearer,
        close: async () => { await app.close(); source.close(); writer.close(); rcs.close(); application.close();
            fs.rmSync(root, { recursive: true, force: true }); } };
}

test("HTTP message-state auth, read scope, owner-bound cursors and local-only pruning", async () => {
    const f = fixture();
    try {
        for (const [url, payload] of [
            [STATE, CONTEXT],
            [HYDRATE, { ...CONTEXT, guid: "active-a", providerEpoch: f.state.providerEpoch() }],
            [REPAIR, { version: 2, provider: "imessage", action: "begin" }]
        ] as const) {
            assert.equal((await f.post(url, payload, {})).statusCode, 401);
            assert.equal((await f.post(url, payload, f.bearer(f.reduced.token))).statusCode, 403);
        }
        assert.deepEqual(f.published, [], "denied requests cannot run source observation or publish events");
        const initial = await f.post(STATE, CONTEXT);
        assert.equal(initial.statusCode, 200, initial.body);
        const first = initial.json<{ data: MessageStatePageV1 }>().data;
        assert.deepEqual(first.events.map(row => [row.kind, row.guid]), [["deleted", "recently-deleted"]]);
        const other = await f.post(STATE, { ...CONTEXT, cursor: first.cursor }, f.bearer(f.otherReader.token));
        assert.equal(other.statusCode, 409, other.body);
        assert.equal(other.json().error.type, "repair_required");
        const prune = { ...CONTEXT, ledgerEpoch: first.ledgerEpoch, providerEpoch: first.providerEpoch,
            expectedHead: first.sequence, through: first.sequence, maxRows: 1 };
        assert.equal((await f.post(PRUNE, prune)).statusCode, 403);
        assert.equal((await f.post(PRUNE, prune, f.bearer(SHARED_PASSWORD))).statusCode, 403);
        assert.equal((await f.app.inject({ method: "POST", url: PRUNE, payload: prune,
            remoteAddress: "203.0.113.9", headers: { [LOCAL_AUTH_HEADER]: LOCAL_TOKEN } })).statusCode, 401);
        const staleExpectation = await f.post(PRUNE, { ...prune, expectedHead: "0" }, { [LOCAL_AUTH_HEADER]: LOCAL_TOKEN });
        assert.equal(staleExpectation.statusCode, 409, staleExpectation.body);
        assert.equal(f.state.store.authority().prunedThrough, "0");
        const local = await f.post(PRUNE, prune, { [LOCAL_AUTH_HEADER]: LOCAL_TOKEN });
        assert.equal(local.statusCode, 200, local.body);
        assert.deepEqual(local.json().data, { prunedThrough: "1", removed: 1 });
        f.credentials.revoke(f.reader.credential.id);
        assert.equal((await f.post(STATE, { ...CONTEXT, cursor: first.cursor })).statusCode, 401);
    } finally { await f.close(); }
});

test("HTTP cursor input is bounded and strict before observation, and changed signatures grant no progress", async () => {
    const f = fixture();
    try {
        for (const payload of [
            { ...CONTEXT, cursor: "a".repeat(2049) }, { ...CONTEXT, cursor: 1 },
            { ...CONTEXT, cursor: "" }, { ...CONTEXT, version: 2 },
            { ...CONTEXT, provider: "rcs" }, { ...CONTEXT, position: "999" }
        ]) {
            const response = await f.post(STATE, payload);
            assert.equal(response.statusCode, 400, response.body);
        }
        assert.equal((await f.post(`${STATE}?cursor=untrusted`, CONTEXT)).statusCode, 400);
        assert.deepEqual(f.published, []);
        const initial = await f.post(STATE, CONTEXT);
        assert.equal(initial.statusCode, 200, initial.body);
        const page = initial.json<{ data: MessageStatePageV1 }>().data;
        const altered = page.cursor.slice(0, -1) + (page.cursor.endsWith("A") ? "B" : "A");
        const invalid = await f.post(STATE, { ...CONTEXT, cursor: altered });
        assert.equal(invalid.statusCode, 409, invalid.body);
        assert.equal(invalid.json().error.type, "repair_required");
        assert.equal(invalid.json().data, undefined);
    } finally { await f.close(); }
});

test("v2 HTTP repair filters Apple chats before pagination while legacy v1 rejects active RCS", async () => {
    const f = fixture();
    try {
        const ordinary = await f.post("/api/v1/chat/query", { limit: 1, offset: 0 });
        assert.equal(ordinary.statusCode, 200, ordinary.body);
        assert.equal(ordinary.json().data.chats[0].guid, rcsChatGuid("newest", RCS_EPOCH));
        const legacy = await f.post(REPAIR, { action: "begin" });
        assert.equal(legacy.statusCode, 409, legacy.body);
        assert.equal(legacy.json().error.type, "repair_snapshot_rcs_active");
        const begin = await f.begin();
        const seen: string[] = [];
        for (const offset of [0, 1, 2]) {
            const response = await f.page(begin.token, offset);
            assert.equal(response.statusCode, 200, response.body);
            assert.equal(response.headers[REPAIR_SNAPSHOT_HEADER], begin.token);
            const chats = response.json<{ data: { chats: ChatV1[] } }>().data.chats;
            assert.ok(chats.every(chat => chat.guid === CHAT_A || chat.guid === CHAT_B));
            seen.push(...chats.map(chat => chat.guid));
            if (offset === 2) assert.deepEqual(chats, []);
        }
        assert.deepEqual(seen, [CHAT_B, CHAT_A], "RCS offsets cannot remove Apple rows from the crawl");
        const finishResponse = await f.post(REPAIR, { version: 2, provider: "imessage", action: "finish", token: begin.token });
        assert.equal(finishResponse.statusCode, 200, finishResponse.body);
        const finish = finishResponse.json<{ data: Finish }>().data;
        assert.equal(finish.checkpoint, begin.checkpoint);
        assert.equal(finish.sequence, begin.sequence);
        assert.equal(finish.providerEpoch, begin.providerEpoch);
        assert.equal(finish.ledgerEpoch, begin.ledgerEpoch);
        assert.equal((await f.post(REPAIR, { version: 2, provider: "imessage", action: "finish", token: begin.token })).statusCode, 409);
    } finally { await f.close(); }
});

test("provider-bound HTTP message pages exclude Recently Deleted and reject RCS chat targets", async () => {
    const f = fixture();
    try {
        const begin = await f.begin();
        const request = (guid: string) => f.app.inject({ method: "GET",
            url: `/api/v1/chat/${encodeURIComponent(guid)}/message?limit=100`,
            headers: { ...f.bearer(), [REPAIR_SNAPSHOT_HEADER]: begin.token } });
        const apple = await request(CHAT_A);
        assert.equal(apple.statusCode, 200, apple.body);
        assert.deepEqual(apple.json().data.messages.map((row: MessageV1) => row.guid), ["active-a"]);
        const outside = await request(rcsChatGuid("newest", RCS_EPOCH));
        assert.equal(outside.statusCode, 404, outside.body);
        assert.equal(outside.headers[REPAIR_SNAPSHOT_HEADER], undefined, "failed pages grant no repair acknowledgement");
        assert.equal((await f.post(REPAIR, { version: 2, provider: "imessage", action: "finish", token: begin.token })).statusCode, 409);
    } finally { await f.close(); }
});

test("HTTP restoration hydration requires positive active membership and the current provider epoch", async () => {
    const f = fixture();
    try {
        const firstResponse = await f.post(STATE, CONTEXT);
        assert.equal(firstResponse.statusCode, 200, firstResponse.body);
        const first = firstResponse.json<{ data: MessageStatePageV1 }>().data;
        const hydrate = (guid: string, providerEpoch = first.providerEpoch) =>
            f.post(HYDRATE, { ...CONTEXT, guid, providerEpoch });
        for (const guid of ["recently-deleted", "inactive", "absent"]) {
            const response = await hydrate(guid);
            assert.equal(response.statusCode, 404, `${guid}: ${response.body}`);
        }
        const wrongEpoch = await hydrate("active-a", "00000000-0000-4000-8000-000000000001");
        assert.equal(wrongEpoch.statusCode, 409, wrongEpoch.body);
        assert.equal(wrongEpoch.json().error.type, "repair_required");
        f.writer.exec("DELETE FROM chat_recoverable_message_join WHERE message_id=3");
        const tail = await f.post(STATE, { ...CONTEXT, cursor: first.cursor });
        assert.equal(tail.statusCode, 200, tail.body);
        assert.deepEqual(tail.json().data.events.map((row: { kind: string; guid: string }) => [row.kind, row.guid]),
            [["restored", "recently-deleted"]]);
        const restored = await hydrate("recently-deleted");
        assert.equal(restored.statusCode, 200, restored.body);
        assert.equal(restored.json().data.message.guid, "recently-deleted");
        assert.equal(restored.json().data.message.text, "deleted text");
        assert.equal(restored.json().data.message.chats[0].guid, CHAT_A);
        assert.equal(restored.json().data.message.attachments[0].guid, "synthetic-attachment");
        assert.deepEqual(f.published.map(row => row.kind), ["deleted", "restored"]);
    } finally { await f.close(); }
});

for (const ambiguity of ["duplicate active GUID", "duplicate hidden GUID", "multiple active owners"] as const) {
    test(`restoration hydration rejects ${ambiguity} without choosing a first owner`, async () => {
        const f = fixture();
        try {
            if (ambiguity === "multiple active owners") {
                f.writer.exec("INSERT INTO chat_message_join VALUES(2,1)");
            } else {
                f.writer.exec("INSERT INTO message(ROWID,guid,text,date) VALUES(5,'active-a','conflicting row',6000000000)");
                f.writer.exec("INSERT INTO chat_message_join VALUES(2,5)");
                if (ambiguity === "duplicate hidden GUID") {
                    f.writer.exec("INSERT INTO chat_recoverable_message_join VALUES(2,5,7000000000)");
                }
            }
            const response = await f.post(HYDRATE, { ...CONTEXT, guid: "active-a", providerEpoch: f.state.providerEpoch() });
            assert.equal(response.statusCode, 503, response.body);
            assert.equal(response.json().error.type, "message_state_unavailable");
            assert.equal(response.json().data, undefined);
        } finally { await f.close(); }
    });
}

test("source commits abort an HTTP provider repair and another credential cannot consume it", async () => {
    const f = fixture();
    try {
        const begin = await f.begin();
        const wrongOwner = await f.post("/api/v1/chat/query", {},
            { ...f.bearer(f.otherReader.token), [REPAIR_SNAPSHOT_HEADER]: begin.token });
        assert.equal(wrongOwner.statusCode, 409, wrongOwner.body);
        assert.equal((await f.page(begin.token)).statusCode, 200, "wrong owner cannot consume the owner's lease");
        f.writer.exec("UPDATE message SET text='changed during crawl' WHERE ROWID=1");
        const finish = await f.post(REPAIR, { version: 2, provider: "imessage", action: "finish", token: begin.token });
        assert.equal(finish.statusCode, 409, finish.body);
        assert.equal(finish.json().error.type, "repair_snapshot_changed");
    } finally { await f.close(); }
});

test("replacing the opened source file blocks HTTP cursors, hydration and repair completion", async () => {
    const f = fixture();
    try {
        const begin = await f.begin();
        assert.equal((await f.page(begin.token)).statusCode, 200);
        const displaced = `${f.sourcePath}.old`;
        fs.renameSync(f.sourcePath, displaced);
        fs.copyFileSync(displaced, f.sourcePath);
        for (const [url, payload] of [
            [STATE, CONTEXT],
            [HYDRATE, { ...CONTEXT, providerEpoch: begin.providerEpoch, guid: "active-a" }],
            [REPAIR, { version: 2, provider: "imessage", action: "finish", token: begin.token }]
        ] as const) {
            const response = await f.post(url, payload);
            assert.equal(response.statusCode, 503, `${url}: ${response.body}`);
        }
    } finally { await f.close(); }
});

test("HTTP replay remains idempotent until explicit retention requires an older cursor to repair", async () => {
    const f = fixture();
    try {
        // Establish a real authenticated checkpoint at zero before any deletion is observed.
        f.writer.exec("DELETE FROM chat_recoverable_message_join");
        const initial = await f.post(STATE, CONTEXT);
        assert.equal(initial.statusCode, 200, initial.body);
        const zero = initial.json<{ data: MessageStatePageV1 }>().data;
        f.writer.exec("INSERT INTO chat_recoverable_message_join VALUES(1,3,5000000000)");
        const a = await f.post(STATE, { ...CONTEXT, cursor: zero.cursor });
        const b = await f.post(STATE, { ...CONTEXT, cursor: zero.cursor });
        assert.equal(a.statusCode, 200, a.body);
        assert.equal(b.statusCode, 200, b.body);
        assert.deepEqual(a.json().data, b.json().data);
        const one = a.json<{ data: MessageStatePageV1 }>().data;
        const prune = await f.post(PRUNE, { ...CONTEXT, ledgerEpoch: one.ledgerEpoch, providerEpoch: one.providerEpoch,
            expectedHead: one.sequence, through: one.sequence, maxRows: 1 }, { [LOCAL_AUTH_HEADER]: LOCAL_TOKEN });
        assert.equal(prune.statusCode, 200, prune.body);
        const stale = await f.post(STATE, { ...CONTEXT, cursor: zero.cursor });
        assert.equal(stale.statusCode, 409, stale.body);
        assert.equal(stale.json().error.type, "repair_required");
        const atFloor = await f.post(STATE, { ...CONTEXT, cursor: one.cursor });
        assert.equal(atFloor.statusCode, 200, atFloor.body);
        assert.deepEqual(atFloor.json().data.events, []);
    } finally { await f.close(); }
});

const PRESENCE = "/api/v1/sync/message-state/presence";

test("HTTP batch presence answers each GUID with a typed state bound to the provider and ledger", async () => {
    const f = fixture();
    try {
        const providerEpoch = f.state.providerEpoch();
        const response = await f.post(PRESENCE, {
            ...CONTEXT, providerEpoch, guids: ["active-a", "recently-deleted", "inactive", "absent"]
        });
        assert.equal(response.statusCode, 200, response.body);
        const data = response.json().data;
        const authority = f.state.authority();
        assert.equal(data.providerEpoch, providerEpoch);
        assert.equal(data.ledgerEpoch, authority.ledgerEpoch);
        assert.equal(data.sequence, authority.head);
        assert.deepEqual(data.results, [
            { guid: "active-a", state: "active", chatGuid: CHAT_A },
            { guid: "recently-deleted", state: "absent" },
            { guid: "inactive", state: "absent" },
            { guid: "absent", state: "absent" }
        ]);
        const wrongEpoch = await f.post(PRESENCE, {
            ...CONTEXT, providerEpoch: "00000000-0000-4000-8000-000000000001", guids: ["active-a"]
        });
        assert.equal(wrongEpoch.statusCode, 409, wrongEpoch.body);
        assert.equal(wrongEpoch.json().error.type, "repair_required");
    } finally { await f.close(); }
});

test("HTTP batch presence names duplicates and multiple owners ambiguous instead of choosing one", async () => {
    const f = fixture();
    try {
        f.writer.exec("INSERT INTO chat_message_join VALUES(2,1)");
        const response = await f.post(PRESENCE, { ...CONTEXT, providerEpoch: f.state.providerEpoch(), guids: ["active-a"] });
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(response.json().data.results, [{ guid: "active-a", state: "ambiguous" }]);
    } finally { await f.close(); }
});

test("HTTP batch presence rejects empty, oversized and repeated GUID lists and needs read scope", async () => {
    const f = fixture();
    try {
        const providerEpoch = f.state.providerEpoch();
        for (const guids of [[], Array.from({ length: 501 }, (_, index) => `g-${index}`), ["active-a", "active-a"]]) {
            const response = await f.post(PRESENCE, { ...CONTEXT, providerEpoch, guids });
            assert.equal(response.statusCode, 400, `${guids.length}: ${response.body}`);
        }
        const unscoped = await f.post(PRESENCE, { ...CONTEXT, providerEpoch, guids: ["active-a"] },
            f.bearer(f.reduced.token));
        assert.equal(unscoped.statusCode, 403, unscoped.body);
    } finally { await f.close(); }
});

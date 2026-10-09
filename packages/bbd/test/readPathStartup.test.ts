import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { startBbdBackend, type RunningBackend } from "../src/backend";
import { composeMessageState } from "../src/bootstrap/composeMessageState";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { composeChatDatabase } from "../src/data/imessage/composeChatDatabase";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";
import { TestContactsSource, TestPermissions } from "./support/TestBackendHost";

// Read-path problems found at startup must turn off only their own feature, never stop the daemon.

const silent = createConsoleLogger("read-path-startup", { level: "fatal" });
const PASSWORD = "example-read-path-password";

/** Keeps every log line as "level:message" so a test can check exactly what was written. */
function recordingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const record =
        (level: LogLevel) =>
        (message: string): void => {
            lines.push(`${level}:${message}`);
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, lines };
}

/** The production-shaped synthetic chat.db used by messageStateHttp.integration.test.ts. */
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
    chat.run(1, "iMessage;-;synthetic-a", "synthetic-a", "Apple A");
    chat.run(2, "iMessage;-;synthetic-b", "synthetic-b", "Apple B");
    return db;
}

/** Write a witness file over the 1 KiB limit, in a correctly owner-only folder. */
function writeOversizedWitness(userDataDirectory: string): string {
    const directory = path.join(userDataDirectory, "message-state-witness");
    fs.mkdirSync(directory, { mode: 0o700 });
    const file = path.join(directory, "anchor.json");
    fs.writeFileSync(file, Buffer.alloc(2048, 0x20), { mode: 0o600 });
    return file;
}

/** One synthetic chat.db, config.db and user-data folder for composeMessageState. */
function messageStateFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-startup-"));
    const sourcePath = path.join(root, "synthetic-chat.db");
    const writer = seedSource(sourcePath);
    const source = composeChatDatabase({ databasePath: sourcePath, logger: silent });
    const application = new TestApplicationDatabase(path.join(root, "config.db"));
    const compose = () =>
        composeMessageState({
            connection: application.connection,
            chatDatabase: source,
            userDataDirectory: root,
            onCommitted: () => undefined
        });
    const close = (): void => {
        source.close();
        writer.close();
        application.close();
        fs.rmSync(root, { recursive: true, force: true });
    };
    return { root, application, compose, close };
}

test("an oversized message-state witness turns off only message sync, which recovers once it is removed", () => {
    const f = messageStateFixture();
    try {
        const witness = writeOversizedWitness(f.root);
        const state = f.compose();
        assert.equal(state.supported, true, "the read path keeps observing, so it can bind again later");
        assert.equal(state.available(), false, "message-state routes answer 503 and server info stops advertising sync");

        fs.rmSync(witness);
        state.observe();
        assert.equal(state.available(), true, "the next poll binds again once the bad file is gone");
    } finally {
        f.close();
    }
});

test("a symlinked message-state witness turns off only message sync", () => {
    const f = messageStateFixture();
    try {
        const directory = path.join(f.root, "message-state-witness");
        fs.mkdirSync(directory, { mode: 0o700 });
        const target = path.join(f.root, "link-target.json");
        fs.writeFileSync(target, "{}", { mode: 0o600 });
        fs.symlinkSync(target, path.join(directory, "anchor.json"));

        const state = f.compose();
        assert.equal(state.available(), false);
        assert.equal(fs.readFileSync(target, "utf8"), "{}", "the link target is never written");
    } finally {
        f.close();
    }
});

test("a damaged message-state authority row turns off only message sync and is left unchanged", () => {
    const f = messageStateFixture();
    try {
        assert.equal(f.compose().available(), true);
        const sqlite = f.application.connection.sqlite;
        sqlite.prepare("UPDATE message_state_authority SET head_hash='not-a-hash'").run();

        const state = f.compose();
        assert.equal(state.available(), false);
        assert.equal(
            sqlite.prepare("SELECT head_hash FROM message_state_authority").pluck().get(),
            "not-a-hash",
            "a damaged row is never reset automatically"
        );
    } finally {
        f.close();
    }
});

test("a chat.db that opens but cannot be read is treated like a missing chat.db", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-startup-"));
    const file = path.join(root, "chat.db");
    fs.writeFileSync(file, "not a database");
    const { logger, lines } = recordingLogger();
    try {
        const chat = composeChatDatabase({ databasePath: file, logger });
        try {
            assert.equal(chat.unavailable, true);
            assert.deepEqual(chat.service.health?.(), {
                ok: false,
                detail: "chat database is unavailable",
                classification: { state: "unhealthy", requirement: "required" }
            });
            assert.deepEqual(lines, ["warn:backend: read path degraded; source=chat-database; outcome=unreadable"]);
            assert.throws(() => chat.readSourceIdentity(), /restart required/, "never the message-state source");
        } finally {
            chat.close();
        }
        assert.equal(fs.readFileSync(file, "utf8"), "not a database", "chat.db is never written");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/** A short /tmp root keeps helper socket paths under the macOS 104-byte limit, as TestBackendHost does. */
function backendRoot(): { root: string; messagesDir: string } {
    const root = fs.mkdtempSync(path.join("/tmp", "bbd-rps-"));
    const messagesDir = path.join(root, "messages");
    fs.mkdirSync(messagesDir, { mode: 0o700 });
    return { root, messagesDir };
}

/** Boot the real backend with the isolated seams TestBackendHost uses, so nothing outside `root` is touched. */
async function bootIsolatedBackend(
    root: string,
    messagesDir: string,
    logger: Logger,
    chatDbPath?: string
): Promise<RunningBackend> {
    const privateApiHomeDir = path.join(root, "pa");
    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(privateApiHomeDir, "Library", "Containers", bundleId, "Data"), {
            recursive: true,
            mode: 0o700
        });
    }
    const findMyCache = path.join(root, "findmy-cache");
    return startBbdBackend({
        userDataPath: root,
        messagesDir,
        chatDbPath,
        privateApiHomeDir,
        logsDir: path.join(root, "logs"),
        port: 0,
        password: PASSWORD,
        secretStore: new InMemorySecretStore(),
        appleScriptRunner: {
            run: async () => {
                throw new Error("AppleScript is disabled in this test");
            }
        },
        findMyRunner: async () => {
            throw new Error("Find My is disabled in this test");
        },
        findMyCachePaths: {
            devices: path.join(findMyCache, "Devices.data"),
            items: path.join(findMyCache, "Items.data"),
            itemGroups: path.join(findMyCache, "ItemGroups.data"),
            localStorage: path.join(findMyCache, "LocalStorage.db"),
            fmfFriends: path.join(findMyCache, "FriendCacheData.data")
        },
        contactsSource: new TestContactsSource(),
        permissions: new TestPermissions(),
        autoStartReconciler: {
            apply: async () => undefined,
            status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
        },
        logger
    });
}

test("the daemon starts when chat.db is not a readable database", async () => {
    const { root, messagesDir } = backendRoot();
    const badChatDb = path.join(root, "bad-chat.db");
    fs.writeFileSync(badChatDb, "not a database");
    const { logger, lines } = recordingLogger();
    try {
        const running = await bootIsolatedBackend(root, messagesDir, logger, badChatDb);
        await running.stop();
        assert.ok(lines.includes("warn:backend: read path degraded; source=chat-database; outcome=unreadable"));
        assert.ok(
            !lines.some(line => line.includes("source=chat-database; outcome=unavailable")),
            "exactly one chat.db line per start"
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the daemon starts with a production-shaped chat.db and an oversized message-state witness", async () => {
    const { root, messagesDir } = backendRoot();
    const writer = seedSource(path.join(messagesDir, "chat.db"));
    try {
        writeOversizedWitness(root);
        const running = await bootIsolatedBackend(root, messagesDir, silent);
        try {
            const response = await fetch(`http://127.0.0.1:${running.port}/api/v1/server/info`, {
                headers: { authorization: `Bearer ${PASSWORD}` }
            });
            assert.equal(response.status, 200);
            const info = ((await response.json()) as { data: Record<string, unknown> }).data;
            assert.equal(info["supports_message_state_sync"], false, "server info stops advertising message sync");
        } finally {
            await running.stop();
        }
    } finally {
        writer.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

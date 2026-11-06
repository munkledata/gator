import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
    PrivateApiArtifactOwnership,
    PrivateApiArtifactOwnershipConflictError
} from "../src/private-api/PrivateApiArtifactOwnership";

function listen(server: net.Server, socketPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
}

function close(server: net.Server): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()));
}

async function waitFor(check: () => boolean, message: string, attempts = 100): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(message);
}

function createFixture(t: TestContext) {
    // Use a short canonical path: macOS Unix-domain sockets have a small pathname limit.
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "bo-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const socketPath = path.join(root, "s");
    const handshakeFilePath = path.join(root, "h", "handshake.json");
    const receiptRoot = path.join(root, "receipts");
    const ownership = new PrivateApiArtifactOwnership({
        receiptRoot,
        role: "messages",
        socketPath,
        handshakeFilePath
    });
    return { root, socketPath, handshakeFilePath, receiptRoot, ownership };
}

/** A socket file whose listener is gone: bind elsewhere, rename the file into place, then close. */
async function plantStaleSocket(socketPath: string): Promise<void> {
    const server = net.createServer();
    await listen(server, `${socketPath}.tmp`);
    fs.renameSync(`${socketPath}.tmp`, socketPath);
    // close() unlinks the name the server bound, which is gone; the renamed file stays behind.
    await close(server);
    assert.equal(fs.lstatSync(socketPath).isSocket(), true);
}

/** A listener that counts connections and bytes, so a test can prove the probe stays silent. */
function createObservedListener(t: TestContext): {
    server: net.Server;
    connections: () => number;
    bytes: () => number;
} {
    let connections = 0;
    let bytes = 0;
    const server = net.createServer(socket => {
        connections++;
        socket.on("data", chunk => {
            bytes += chunk.length;
        });
        socket.on("error", () => undefined);
        socket.once("end", () => socket.destroy());
    });
    t.after(() => close(server));
    return { server, connections: () => connections, bytes: () => bytes };
}

test("a stale socket file is removed, and the new listener's socket is then reported as owned", async t => {
    const { socketPath, handshakeFilePath, ownership } = createFixture(t);
    await plantStaleSocket(socketPath);

    await ownership.prepareForStart();

    assert.equal(fs.existsSync(socketPath), false, "the stale socket is unlinked");
    assert.equal(fs.statSync(path.dirname(handshakeFilePath)).mode & 0o777, 0o700, "the helper folder is owner-only");
    assert.equal(fs.existsSync(handshakeFilePath), false, "no handshake file is written");

    // The rest of a start, as the transport does it: listen, chmod, then publish.
    const server = net.createServer();
    t.after(() => close(server));
    await listen(server, socketPath);
    fs.chmodSync(socketPath, 0o600);
    assert.equal(ownership.ownsListeningSocket(), false, "nothing is owned before the transport publishes");
    ownership.publishSocketOwnership();
    assert.equal(ownership.ownsListeningSocket(), true);

    fs.unlinkSync(socketPath);
    assert.equal(ownership.ownsListeningSocket(), false, "a socket file deleted from under the listener shows up");
    ownership.removeOwnedArtifacts();
    assert.equal(ownership.ownsListeningSocket(), false);
});

test("a missing socket path needs no cleanup", async t => {
    const { socketPath, ownership } = createFixture(t);
    await ownership.prepareForStart();
    assert.equal(fs.existsSync(socketPath), false);
});

test("a live listener at the path refuses the start, and is neither spoken to nor deleted", async t => {
    const { socketPath, ownership } = createFixture(t);
    const live = createObservedListener(t);
    await listen(live.server, socketPath);

    await assert.rejects(ownership.prepareForStart(), PrivateApiArtifactOwnershipConflictError);

    assert.equal(fs.lstatSync(socketPath).isSocket(), true, "the live socket stays");
    await waitFor(() => live.connections() === 1, "the probe connection was not accepted");
    assert.equal(live.bytes(), 0, "the probe sends nothing");
    assert.equal(ownership.ownsListeningSocket(), false);
});

test("a symlink at the socket path is refused, and neither followed nor deleted", async t => {
    const { root, socketPath, ownership } = createFixture(t);
    const target = path.join(root, "target");
    const live = createObservedListener(t);
    await listen(live.server, target);
    fs.symlinkSync(target, socketPath);

    await assert.rejects(ownership.prepareForStart(), PrivateApiArtifactOwnershipConflictError);

    assert.equal(fs.lstatSync(socketPath).isSymbolicLink(), true, "the link stays");
    assert.equal(fs.readlinkSync(socketPath), target);
    assert.equal(fs.lstatSync(target).isSocket(), true, "and so does its target");
    assert.equal(live.connections(), 0, "the link is never followed to the listener behind it");
});

test("a regular file at the socket path is refused and kept", async t => {
    const { socketPath, ownership } = createFixture(t);
    fs.writeFileSync(socketPath, "not a socket", { mode: 0o600 });

    await assert.rejects(ownership.prepareForStart(), PrivateApiArtifactOwnershipConflictError);

    assert.equal(fs.readFileSync(socketPath, "utf8"), "not a socket");
});

test("a symlink where the helper folder belongs is refused before any socket work", async t => {
    const { root, socketPath, handshakeFilePath, ownership } = createFixture(t);
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, path.dirname(handshakeFilePath));
    await plantStaleSocket(socketPath);

    await assert.rejects(ownership.prepareForStart());

    assert.equal(fs.lstatSync(path.dirname(handshakeFilePath)).isSymbolicLink(), true, "the link stays");
    assert.equal(fs.lstatSync(socketPath).isSocket(), true, "the stale socket is left for the next attempt");
});

test("the retired ownership receipt of this role is removed at start, and its folder is never created", async t => {
    const { receiptRoot, ownership } = createFixture(t);
    // A fresh install has no receipt folder at all.
    await ownership.prepareForStart();
    assert.equal(fs.existsSync(receiptRoot), false, "the retired folder is never created");

    // An upgrade from a version that wrote receipts: this role's file goes, the other role's stays.
    fs.mkdirSync(receiptRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(receiptRoot, "messages.json"), "{}", { mode: 0o600 });
    fs.writeFileSync(path.join(receiptRoot, "facetime.json"), "{}", { mode: 0o600 });
    await ownership.prepareForStart();
    assert.equal(fs.existsSync(path.join(receiptRoot, "messages.json")), false);
    assert.equal(fs.existsSync(path.join(receiptRoot, "facetime.json")), true);
});

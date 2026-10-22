import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
    serializePrivateApiOwnershipReceipt,
    type PrivateApiArtifactIdentity,
    type PrivateApiHandshakeIdentity,
    type PrivateApiOwnershipReceipt
} from "@bluebubbles/admin-contract";
import {
    PrivateApiArtifactCleanupError,
    PrivateApiArtifactOwnership,
    PrivateApiArtifactOwnershipConflictError,
    type PrivateApiArtifactOwnershipOptions
} from "../src/private-api/PrivateApiArtifactOwnership";

const VOLUME_A = "7a502e5d-d39b-42e1-9717-123456789abc";
const VOLUME_B = "7a502e5d-d39b-42e1-9717-123456789abd";
const HANDSHAKE = '{"secret":"a"}\n';

/**
 * Recreate what an older Gator left behind: it also wrote a handshake file and extended the
 * receipt with that file's exact identity and SHA-256. Gator never touches that file now, even
 * when such a receipt names it.
 */
function writeLegacyHandshake(handshakeFilePath: string, receiptPath: string): void {
    fs.writeFileSync(handshakeFilePath, HANDSHAKE, { mode: 0o600, flag: "wx" });
    const stats = fs.lstatSync(handshakeFilePath, { bigint: true });
    const handshake: PrivateApiHandshakeIdentity = {
        dev: stats.dev.toString(10),
        volumeUuid: VOLUME_A,
        ino: stats.ino.toString(10),
        uid: stats.uid.toString(10),
        mode: stats.mode.toString(10),
        nlink: stats.nlink.toString(10),
        size: stats.size.toString(10),
        birthtimeNs: stats.birthtimeNs.toString(10),
        sha256: createHash("sha256").update(HANDSHAKE).digest("hex")
    };
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as PrivateApiOwnershipReceipt;
    fs.writeFileSync(receiptPath, serializePrivateApiOwnershipReceipt({ ...receipt, handshake }));
}

async function createFixture(t: TestContext, publication: "none" | "socket" | "legacy" = "legacy") {
    // Use a short canonical path: macOS Unix-domain sockets have a small pathname limit.
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "bo-"));
    fs.chmodSync(root, 0o700);
    const socketPath = path.join(root, "s");
    const handshakeFilePath = path.join(root, "h", "handshake.json");
    const receiptPath = path.join(root, "receipts", "messages.json");
    fs.mkdirSync(path.dirname(handshakeFilePath), { mode: 0o700 });
    const server = net.createServer();
    t.after(async () => {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
    fs.chmodSync(socketPath, 0o600);

    let volumeUuid: string | undefined = VOLUME_A;
    let resolverScopes = 0;
    const options: PrivateApiArtifactOwnershipOptions = {
        receiptRoot: path.dirname(receiptPath),
        role: "messages",
        socketPath,
        handshakeFilePath,
        createVolumeResolver: () => {
            resolverScopes++;
            return (parentPath, currentDev) => {
                assert.equal(fs.lstatSync(parentPath, { bigint: true }).dev, currentDev);
                return volumeUuid;
            };
        }
    };
    const ownership = new PrivateApiArtifactOwnership(options);
    if (publication !== "none") ownership.publishSocketOwnership();
    if (publication === "legacy") writeLegacyHandshake(handshakeFilePath, receiptPath);

    return {
        root,
        socketPath,
        handshakeFilePath,
        receiptPath,
        ownership,
        options,
        freshOwnership: () => new PrivateApiArtifactOwnership(options),
        setVolume: (uuid: string | undefined) => { volumeUuid = uuid; },
        resolverScopes: () => resolverScopes,
        readReceipt: () => JSON.parse(fs.readFileSync(receiptPath, "utf8")) as PrivateApiOwnershipReceipt,
        writeReceipt: (receipt: PrivateApiOwnershipReceipt) => {
            fs.writeFileSync(receiptPath, serializePrivateApiOwnershipReceipt(receipt), { mode: 0o600 });
        }
    };
}

function withDifferentDev(identity: PrivateApiArtifactIdentity): PrivateApiArtifactIdentity {
    return { ...identity, dev: (BigInt(identity.dev) + 1n).toString(10) };
}

function withoutVolume(identity: PrivateApiArtifactIdentity): PrivateApiArtifactIdentity {
    const { volumeUuid: _volumeUuid, ...legacy } = identity;
    return legacy;
}

test("v2 ownership recovers the same volume after its transient device number changes", async t => {
    const fixture = await createFixture(t, "socket");
    const receipt = fixture.readReceipt();
    assert.equal(receipt.version, 2);
    assert.equal(receipt.socket.volumeUuid, VOLUME_A);
    fixture.writeReceipt({
        ...receipt,
        socket: withDifferentDev(receipt.socket)
    });
    const before = fixture.resolverScopes();
    fixture.freshOwnership().prepareForStart();
    assert.equal(fixture.resolverScopes(), before + 1, "one fresh resolver scopes the whole cleanup");
    assert.equal(fs.existsSync(fixture.socketPath), false);
    assert.equal(fs.existsSync(fixture.receiptPath), false);
});

test("a different volume preserves both shared artifacts and their ownership receipt", async t => {
    const fixture = await createFixture(t);
    const receiptBytes = fs.readFileSync(fixture.receiptPath, "utf8");
    fixture.setVolume(VOLUME_B);
    const fresh = fixture.freshOwnership();
    assert.throws(() => fresh.prepareForStart(), PrivateApiArtifactOwnershipConflictError);
    assert.throws(() => fresh.removeOwnedArtifacts(), PrivateApiArtifactCleanupError);
    assert.equal(fs.lstatSync(fixture.socketPath).isSocket(), true);
    assert.equal(fs.readFileSync(fixture.handshakeFilePath, "utf8"), HANDSHAKE);
    assert.equal(fs.readFileSync(fixture.receiptPath, "utf8"), receiptBytes);
});

test("unavailable volume identity fails closed for cleanup and new ownership publication", async t => {
    const fixture = await createFixture(t);
    const receiptBytes = fs.readFileSync(fixture.receiptPath, "utf8");
    const publicationScopes = fixture.resolverScopes();
    assert.equal(fixture.ownership.ownsListeningSocket(), true);
    fixture.setVolume(undefined);
    assert.equal(fixture.ownership.ownsListeningSocket(), true, "live ownership does not need a volume probe");
    assert.equal(fixture.resolverScopes(), publicationScopes, "health checks never create a volume resolver");
    const fresh = fixture.freshOwnership();
    assert.throws(() => fresh.prepareForStart(), PrivateApiArtifactOwnershipConflictError);
    assert.throws(() => fresh.removeOwnedArtifacts(), PrivateApiArtifactCleanupError);
    assert.equal(fs.lstatSync(fixture.socketPath).isSocket(), true);
    assert.equal(fs.readFileSync(fixture.handshakeFilePath, "utf8"), HANDSHAKE);
    assert.equal(fs.readFileSync(fixture.receiptPath, "utf8"), receiptBytes);

    const unpublished = await createFixture(t, "none");
    unpublished.setVolume(undefined);
    assert.throws(() => unpublished.ownership.publishSocketOwnership(), /volume identity is unavailable/u);
    assert.equal(fs.existsSync(unpublished.receiptPath), false);
    assert.equal(fs.existsSync(unpublished.handshakeFilePath), false);
});

test("a replacement socket fails the live identity check without a volume probe", async t => {
    const fixture = await createFixture(t);
    const replacementPath = path.join(fixture.root, "replacement");
    const replacement = net.createServer();
    t.after(async () => {
        if (replacement.listening) await new Promise<void>(resolve => replacement.close(() => resolve()));
    });
    await new Promise<void>((resolve, reject) => {
        replacement.once("error", reject);
        replacement.listen(replacementPath, () => {
            replacement.removeListener("error", reject);
            resolve();
        });
    });
    fs.chmodSync(replacementPath, 0o600);
    fs.renameSync(replacementPath, fixture.socketPath);
    const publicationScopes = fixture.resolverScopes();
    assert.equal(fixture.ownership.ownsListeningSocket(), false);
    assert.equal(fixture.resolverScopes(), publicationScopes, "replacement checks do not create a resolver");
});

test("legacy v1 ownership requires the same device number even when a UUID is available", async t => {
    for (const changedDev of [false, true]) {
        await t.test(changedDev ? "changed device retained" : "same device cleaned", async child => {
            const fixture = await createFixture(child);
            const receipt = fixture.readReceipt();
            const socket = withoutVolume(receipt.socket);
            const handshake = withoutVolume(receipt.handshake!);
            fixture.writeReceipt({
                version: 1,
                role: receipt.role,
                socket: changedDev ? withDifferentDev(socket) : socket,
                handshake: {
                    ...(changedDev ? withDifferentDev(handshake) : handshake),
                    sha256: receipt.handshake!.sha256
                }
            });
            const receiptBytes = fs.readFileSync(fixture.receiptPath, "utf8");
            const fresh = fixture.freshOwnership();
            if (changedDev) {
                assert.throws(() => fresh.prepareForStart(), PrivateApiArtifactOwnershipConflictError);
                assert.throws(() => fresh.removeOwnedArtifacts(), PrivateApiArtifactCleanupError);
                assert.equal(fs.readFileSync(fixture.receiptPath, "utf8"), receiptBytes);
                assert.equal(fs.lstatSync(fixture.socketPath).isSocket(), true);
                assert.equal(fs.readFileSync(fixture.handshakeFilePath, "utf8"), HANDSHAKE);
            } else {
                // UUID availability is not a requirement for strict same-device legacy cleanup.
                fixture.setVolume(undefined);
                fresh.prepareForStart();
                assert.equal(fs.existsSync(fixture.receiptPath), false);
                assert.equal(fs.existsSync(fixture.socketPath), false);
                assert.equal(fs.readFileSync(fixture.handshakeFilePath, "utf8"), HANDSHAKE);
            }
        });
    }
});

test("a handshake file without a receipt no longer blocks start or cleanup, and is never deleted", async t => {
    // For example, an older Gator crashed after writing the file but before recording it. Gator
    // no longer writes or reads this file, so a copy it cannot prove it created is simply left alone.
    for (const step of ["next start", "shutdown cleanup"] as const) {
        await t.test(step, async child => {
            const fixture = await createFixture(child, "socket");
            fs.writeFileSync(fixture.handshakeFilePath, HANDSHAKE, { mode: 0o600 });
            if (step === "next start") fixture.freshOwnership().prepareForStart();
            else fixture.ownership.removeOwnedArtifacts();
            assert.equal(fs.existsSync(fixture.socketPath), false, "the receipted socket is still removed");
            assert.equal(fs.existsSync(fixture.receiptPath), false, "the receipt is cleared");
            assert.equal(fs.readFileSync(fixture.handshakeFilePath, "utf8"), HANDSHAKE, "the unproven file is kept");
        });
    }
});

test("an older Gator's receipt that also names a handshake file still lets Gator reclaim its own socket, and never touches that file", async t => {
    for (const state of ["exact", "changed bytes", "replaced", "missing", "symlink"] as const) {
        for (const step of ["next start", "shutdown cleanup"] as const) {
            await t.test(`${state}, ${step}`, async child => {
                const fixture = await createFixture(child);
                const canaryPath = path.join(fixture.root, "outside-canary");
                if (state === "changed bytes") {
                    fs.writeFileSync(fixture.handshakeFilePath, '{"secret":"b"}\n');
                } else if (state === "replaced") {
                    const replacementPath = path.join(fixture.root, "replacement");
                    fs.writeFileSync(replacementPath, HANDSHAKE, { mode: 0o600 });
                    fs.renameSync(replacementPath, fixture.handshakeFilePath);
                } else if (state === "missing") {
                    fs.rmSync(fixture.handshakeFilePath);
                } else if (state === "symlink") {
                    fs.writeFileSync(canaryPath, "outside", { mode: 0o600 });
                    fs.rmSync(fixture.handshakeFilePath);
                    fs.symlinkSync(canaryPath, fixture.handshakeFilePath);
                }
                const before = state === "missing" ? null : fs.lstatSync(fixture.handshakeFilePath, { bigint: true });
                const bytesBefore = state === "missing" ? null : fs.readFileSync(fixture.handshakeFilePath);
                const fresh = fixture.freshOwnership();

                if (step === "next start") fresh.prepareForStart();
                else fresh.removeOwnedArtifacts();

                assert.equal(fs.existsSync(fixture.socketPath), false, "Gator's own leftover socket is removed");
                assert.equal(fs.existsSync(fixture.receiptPath), false, "and its receipt is cleared");
                if (before === null) {
                    assert.throws(() => fs.lstatSync(fixture.handshakeFilePath), { code: "ENOENT" });
                } else {
                    const after = fs.lstatSync(fixture.handshakeFilePath, { bigint: true });
                    assert.equal(after.ino, before.ino, "the same file is still there");
                    assert.equal(after.mtimeNs, before.mtimeNs, "and it was not modified");
                    assert.equal(after.isSymbolicLink(), state === "symlink");
                    assert.deepEqual(fs.readFileSync(fixture.handshakeFilePath), bytesBefore);
                }
                if (state === "symlink") {
                    assert.equal(fs.readlinkSync(fixture.handshakeFilePath), canaryPath);
                    assert.equal(fs.readFileSync(canaryPath, "utf8"), "outside", "the link's target is untouched");
                }

                if (step === "next start") {
                    // The rest of a start: a new listener at the same path, then its socket-only receipt.
                    const listener = net.createServer();
                    await new Promise<void>((resolve, reject) => {
                        listener.once("error", reject);
                        listener.listen(fixture.socketPath, () => resolve());
                    });
                    try {
                        fs.chmodSync(fixture.socketPath, 0o600);
                        fresh.publishSocketOwnership();
                        assert.equal(fixture.readReceipt().handshake, null);
                    } finally {
                        await new Promise<void>(resolve => listener.close(() => resolve()));
                    }
                }
            });
        }
    }
});

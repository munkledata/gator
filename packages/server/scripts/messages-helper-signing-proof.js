"use strict";

const { execFileSync } = require("child_process");
const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { minimalChildProcessEnv } = require("./child-process-env");

const CODESIGN = "/usr/bin/codesign";
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM = "codesign-adhoc-resign-v1";
const MAX_MESSAGES_HELPER_BYTES = 8 * 1024 * 1024;

function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

function failSnapshot(description, reason) {
    throw new Error(`${description} could not be captured safely: ${reason}`);
}

function safeLstat(filePath, description) {
    try {
        return fs.lstatSync(filePath, { bigint: true });
    } catch {
        failSnapshot(description, "a required path component is missing or unreadable");
    }
}

function pathIdentity(stat) {
    return {
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode
    };
}

function fileIdentity(stat) {
    return {
        ...pathIdentity(stat),
        nlink: stat.nlink,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs
    };
}

function identitiesEqual(left, right) {
    const leftKeys = Object.keys(left);
    return leftKeys.length === Object.keys(right).length && leftKeys.every(key => left[key] === right[key]);
}

function capturePath(root, relativePath, description, maxBytes) {
    if (
        typeof relativePath !== "string" ||
        relativePath.length === 0 ||
        relativePath.includes("\\") ||
        path.posix.isAbsolute(relativePath) ||
        path.posix.normalize(relativePath) !== relativePath ||
        relativePath.split("/").some(component => component.length === 0 || component === "." || component === "..")
    ) {
        failSnapshot(description, "the relative path is unsafe");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        failSnapshot(description, "the byte bound is invalid");
    }

    const requestedRoot = path.resolve(root);
    const requestedRootStat = safeLstat(requestedRoot, description);
    if (!requestedRootStat.isDirectory() || requestedRootStat.isSymbolicLink()) {
        failSnapshot(description, "the trusted root is not a real directory");
    }

    // Resolve only the caller-designated root. Every path component below that trusted anchor is
    // inspected without following links. This also avoids macOS's harmless /var -> /private/var
    // system alias when callers create a private root beneath os.tmpdir().
    let canonicalRoot;
    try {
        canonicalRoot = fs.realpathSync(requestedRoot);
    } catch {
        failSnapshot(description, "the trusted root cannot be resolved");
    }
    const canonicalRootStat = safeLstat(canonicalRoot, description);
    if (!canonicalRootStat.isDirectory() || canonicalRootStat.isSymbolicLink()) {
        failSnapshot(description, "the trusted root is not a real directory");
    }
    if (!identitiesEqual(pathIdentity(requestedRootStat), pathIdentity(canonicalRootStat))) {
        failSnapshot(description, "the trusted root changed while it was being resolved");
    }

    const components = relativePath.split("/");
    const identities = [{ absolute: canonicalRoot, identity: pathIdentity(canonicalRootStat) }];
    let absolute = canonicalRoot;
    for (let index = 0; index < components.length; index += 1) {
        absolute = path.join(absolute, components[index]);
        const stat = safeLstat(absolute, description);
        if (stat.isSymbolicLink()) {
            failSnapshot(description, "symbolic links are not allowed");
        }
        const leaf = index === components.length - 1;
        if (!leaf && !stat.isDirectory()) {
            failSnapshot(description, "an ancestor is not a directory");
        }
        if (leaf && (!stat.isFile() || stat.nlink !== 1n)) {
            failSnapshot(description, "the leaf must be a single-link regular file");
        }
        if (leaf && (stat.size < 0n || stat.size > BigInt(maxBytes))) {
            failSnapshot(description, "the leaf exceeds its byte bound");
        }
        identities.push({
            absolute,
            identity: leaf ? fileIdentity(stat) : pathIdentity(stat)
        });
    }

    return {
        absolute,
        identities,
        leaf: identities.at(-1).identity
    };
}

function assertPathUnchanged(before, after, description) {
    if (
        before.absolute !== after.absolute ||
        before.identities.length !== after.identities.length ||
        before.identities.some(
            (entry, index) =>
                entry.absolute !== after.identities[index]?.absolute ||
                !identitiesEqual(entry.identity, after.identities[index].identity)
        )
    ) {
        failSnapshot(description, "the path changed while it was being read");
    }
}

function assertFileUnchanged(before, after, description) {
    if (!identitiesEqual(before, fileIdentity(after))) {
        failSnapshot(description, "the file changed while it was being read");
    }
}

function readExactly(descriptor, size, description) {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
        const count = fs.readSync(descriptor, bytes, offset, size - offset, offset);
        if (count === 0) failSnapshot(description, "the file became truncated while it was being read");
        offset += count;
    }
    const sentinel = Buffer.allocUnsafe(1);
    if (fs.readSync(descriptor, sentinel, 0, 1, size) !== 0) {
        failSnapshot(description, "the file grew while it was being read");
    }
    return bytes;
}

/**
 * Capture one bounded file twice from the same no-follow descriptor. The root is a caller-selected
 * trust anchor; every descendant component must remain a real directory and the leaf must remain a
 * single-link regular file for the complete capture.
 */
function readStableRegularFileSnapshot(
    root,
    relativePath,
    { description = "file", maxBytes = MAX_MESSAGES_HELPER_BYTES, afterFirstRead } = {}
) {
    const beforePath = capturePath(root, relativePath, description, maxBytes);
    const noFollow = fs.constants.O_NOFOLLOW;
    if (typeof noFollow !== "number") failSnapshot(description, "this platform has no no-follow open support");
    // Darwin rejects O_NOFOLLOW and O_NOFOLLOW_ANY when combined. Its stronger ANY variant covers
    // both the leaf and every ancestor; other supported hosts retain the portable leaf flag plus
    // the explicit component checks above and below the descriptor read.
    const noFollowFlags = process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : noFollow;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollowFlags;
    let descriptor;
    try {
        descriptor = fs.openSync(beforePath.absolute, flags);
    } catch {
        failSnapshot(description, "the no-follow open failed");
    }

    try {
        const opened = fs.fstatSync(descriptor, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n) {
            failSnapshot(description, "the opened leaf is not a single-link regular file");
        }
        assertFileUnchanged(beforePath.leaf, opened, description);
        const size = Number(opened.size);
        const first = readExactly(descriptor, size, description);
        if (afterFirstRead !== undefined) {
            if (typeof afterFirstRead !== "function") failSnapshot(description, "the read hook is invalid");
            afterFirstRead({ absolute: beforePath.absolute, bytes: Buffer.from(first) });
        }
        assertFileUnchanged(beforePath.leaf, fs.fstatSync(descriptor, { bigint: true }), description);
        const second = readExactly(descriptor, size, description);
        assertFileUnchanged(beforePath.leaf, fs.fstatSync(descriptor, { bigint: true }), description);
        if (!first.equals(second)) {
            failSnapshot(description, "the bytes changed between bounded reads");
        }
        const afterPath = capturePath(root, relativePath, description, maxBytes);
        assertPathUnchanged(beforePath, afterPath, description);
        return {
            bytes: first,
            size,
            sha256: sha256(first)
        };
    } finally {
        fs.closeSync(descriptor);
    }
}

function copyBoundedBuffer(bytes, description) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_MESSAGES_HELPER_BYTES) {
        throw new Error(`${description} must be a nonempty bounded Buffer`);
    }
    return Buffer.from(bytes);
}

function privateRoot(prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(root, 0o700);
    return fs.realpathSync(root);
}

/** Run a synchronous callback against a private file containing exactly the supplied helper bytes. */
function withPrivateMessagesHelperCopy(bytes, callback) {
    const captured = copyBoundedBuffer(bytes, "Messages helper copy");
    if (typeof callback !== "function") throw new Error("Messages helper copy callback must be a function");
    const root = privateRoot("gator-helper-inspect-");
    const relative = "BlueBubblesHelper.dylib";
    const target = path.join(root, relative);
    try {
        fs.writeFileSync(target, captured, { flag: "wx", mode: 0o700 });
        const before = readStableRegularFileSnapshot(root, relative, {
            description: "private Messages helper copy"
        });
        if (!before.bytes.equals(captured)) throw new Error("private Messages helper copy changed before inspection");
        const result = callback(target);
        if (result && typeof result.then === "function") {
            throw new Error("Messages helper copy callback must be synchronous");
        }
        const after = readStableRegularFileSnapshot(root, relative, {
            description: "private Messages helper copy"
        });
        if (!after.bytes.equals(captured)) throw new Error("private Messages helper copy changed during inspection");
        return result;
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function assertMessagesHelperContentProof(proof) {
    const expectedKeys = [
        "algorithm",
        "finalCanonicalSha256",
        "finalCanonicalSize",
        "sourceCanonicalSha256",
        "sourceCanonicalSize"
    ];
    if (
        proof === null ||
        typeof proof !== "object" ||
        (Object.getPrototypeOf(proof) !== Object.prototype && Object.getPrototypeOf(proof) !== null) ||
        JSON.stringify(Object.keys(proof).sort()) !== JSON.stringify(expectedKeys)
    ) {
        throw new Error("Messages helper content proof is invalid");
    }
    const descriptors = Object.getOwnPropertyDescriptors(proof);
    if (expectedKeys.some(key => !("value" in descriptors[key]))) {
        throw new Error("Messages helper content proof is invalid");
    }
    const value = key => descriptors[key].value;
    if (
        value("algorithm") !== MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM ||
        !Number.isSafeInteger(value("sourceCanonicalSize")) ||
        value("sourceCanonicalSize") <= 0 ||
        value("sourceCanonicalSize") > MAX_MESSAGES_HELPER_BYTES ||
        !Number.isSafeInteger(value("finalCanonicalSize")) ||
        value("finalCanonicalSize") <= 0 ||
        value("finalCanonicalSize") > MAX_MESSAGES_HELPER_BYTES ||
        !/^[0-9a-f]{64}$/u.test(value("sourceCanonicalSha256")) ||
        !/^[0-9a-f]{64}$/u.test(value("finalCanonicalSha256")) ||
        value("sourceCanonicalSize") !== value("finalCanonicalSize") ||
        value("sourceCanonicalSha256") !== value("finalCanonicalSha256")
    ) {
        throw new Error("Messages helper content proof is invalid");
    }
    return proof;
}

/**
 * Sign one Messages helper file in place with the canonical local ad-hoc signature. The content
 * proof below uses this same command to normalize signatures, and the local-apple-development
 * signer uses it to keep the packaged helper ad-hoc.
 */
function signMessagesHelperAdhoc(target, { run = execFileSync, env = process.env } = {}) {
    run(
        CODESIGN,
        [
            "--force",
            "--sign",
            "-",
            "--identifier",
            "BlueBubblesHelper",
            "--options",
            "runtime",
            "--timestamp=none",
            target
        ],
        { stdio: "pipe", env: minimalChildProcessEnv(env) }
    );
}

/** Normalize only signing differences on private copies, then require byte-for-byte canonical parity. */
function proveMessagesHelperContentEquivalent(sourceBytes, finalBytes, { run = execFileSync, env = process.env } = {}) {
    const source = copyBoundedBuffer(sourceBytes, "source Messages helper");
    const final = copyBoundedBuffer(finalBytes, "final Messages helper");
    if (typeof run !== "function") throw new Error("Messages helper canonicalizer must be a function");

    const root = privateRoot("gator-helper-content-proof-");
    const sourceRelative = "source/BlueBubblesHelper.dylib";
    const finalRelative = "final/BlueBubblesHelper.dylib";
    const sourcePath = path.join(root, ...sourceRelative.split("/"));
    const finalPath = path.join(root, ...finalRelative.split("/"));
    try {
        fs.mkdirSync(path.dirname(sourcePath), { mode: 0o700 });
        fs.mkdirSync(path.dirname(finalPath), { mode: 0o700 });
        fs.writeFileSync(sourcePath, source, { flag: "wx", mode: 0o700 });
        fs.writeFileSync(finalPath, final, { flag: "wx", mode: 0o700 });
        signMessagesHelperAdhoc(sourcePath, { run, env });
        signMessagesHelperAdhoc(finalPath, { run, env });

        const canonicalSource = readStableRegularFileSnapshot(root, sourceRelative, {
            description: "canonical source Messages helper"
        });
        const canonicalFinal = readStableRegularFileSnapshot(root, finalRelative, {
            description: "canonical final Messages helper"
        });
        const proof = {
            algorithm: MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM,
            sourceCanonicalSize: canonicalSource.size,
            sourceCanonicalSha256: canonicalSource.sha256,
            finalCanonicalSize: canonicalFinal.size,
            finalCanonicalSha256: canonicalFinal.sha256
        };
        if (
            proof.sourceCanonicalSize !== proof.finalCanonicalSize ||
            proof.sourceCanonicalSha256 !== proof.finalCanonicalSha256
        ) {
            throw new Error("Messages helper source and final contents are not canonically equivalent");
        }
        return assertMessagesHelperContentProof(proof);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

exports.MAX_MESSAGES_HELPER_BYTES = MAX_MESSAGES_HELPER_BYTES;
exports.MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM = MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM;
exports.assertMessagesHelperContentProof = assertMessagesHelperContentProof;
exports.proveMessagesHelperContentEquivalent = proveMessagesHelperContentEquivalent;
exports.readStableRegularFileSnapshot = readStableRegularFileSnapshot;
exports.signMessagesHelperAdhoc = signMessagesHelperAdhoc;
exports.withPrivateMessagesHelperCopy = withPrivateMessagesHelperCopy;

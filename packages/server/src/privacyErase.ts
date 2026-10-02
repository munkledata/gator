import { spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import {
    GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES,
    GATOR_KEYCHAIN_SERVICE,
    PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES,
    matchesPrivateApiArtifactIdentity,
    parsePrivateApiOwnershipReceiptJson,
    serializePrivateApiOwnershipReceipt,
    type PrivateApiArtifactIdentity,
    type PrivateApiHandshakeIdentity,
    type PrivateApiOwnershipReceipt,
    type PrivateApiOwnershipRole
} from "@bluebubbles/admin-contract";
import {
    createPrivateApiVolumeResolver,
    type PrivateApiVolumeResolver
} from "../../bbd/src/private-api/privateApiFilesystem";
import { minimalChildProcessEnv } from "./childProcessEnv";

const GATOR_APP_ID = "com.gator.server";
const GATOR_USER_DATA_NAME = "gator-server";
const PRIVACY_ERASE_MARKER_NAME = ".gator-server.privacy-erase-pending-v1";
const PRIVACY_ERASE_MARKER_STAGING_NAME = ".gator-server.privacy-erase-marker-staging-v1";
const PRIVACY_ERASE_TOMBSTONE_SUFFIX = ".gator-privacy-erase-pending-v1";
const PRIVACY_ERASE_MARKER_VERSION = 1 as const;
const PRIVACY_ERASE_MARKER_MAX_BYTES = 128 * 1024;
const PRIVACY_ERASE_LEGACY_TARGET_MAX = 512;
const SECURITY_CLI = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 5_000;
const SECURITY_OUTPUT_LIMIT_BYTES = 8 * 1024;

export type PrivacyEraseSecurityRunner = (args: readonly string[]) => Promise<number>;

export interface GatorPrivacyEraseExternalLaunch {
    readonly command: "/bin/zsh";
    readonly args: readonly ["-f", string, string, string, string];
    readonly options: Readonly<SpawnOptions>;
}

type OwnedPathKind = "directory" | "file";

export interface OwnedPathDescriptor {
    readonly target: string;
    readonly kind: OwnedPathKind;
    readonly deleteLast?: boolean;
}

interface PathIdentity {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly uid: bigint;
}

interface SerializedPathIdentity {
    readonly dev: string;
    readonly ino: string;
    readonly uid: string;
    readonly birthtimeNs: string;
}

interface FrozenLegacyStagingTarget {
    readonly parent: 0 | 1;
    readonly name: string;
    readonly original: SerializedPathIdentity | null;
    readonly tombstone: SerializedPathIdentity | null;
}

export interface GatorPrivacyEraseSnapshot {
    readonly version: typeof PRIVACY_ERASE_MARKER_VERSION;
    readonly legacyStaging: readonly FrozenLegacyStagingTarget[];
}

export interface CapturedPrivacyErasePaths {
    readonly homePath: string;
    readonly appDataPath: string;
    readonly userDataPath: string;
    readonly logsPath: string;
    readonly sessionDataPath: string;
    readonly crashDumpsPath: string;
}

export interface GatorPrivacyErasePlan {
    readonly homePath: string;
    readonly userDataPath: string;
    readonly markerPath: string;
    readonly targets: readonly OwnedPathDescriptor[];
    readonly legacyStagingParents: readonly string[];
}

export type PrivacyEraseFailureStage = "shutdown" | "filesystem" | "marker" | "keychain";

/** A fixed, path-free failure safe to show in the trusted Electron main process. */
export class PrivacyEraseError extends Error {
    readonly code = "PRIVACY_ERASE_INCOMPLETE" as const;

    constructor(readonly stage: PrivacyEraseFailureStage = "filesystem") {
        super(
            stage === "shutdown"
                ? "Gator could not prove that its background server and owned processes stopped cleanly. " +
                      "No erase marker was created, and local-data deletion did not begin. Gator will quit."
                : stage === "keychain"
                  ? "Gator could not inspect or remove every owned Keychain item. Gator will quit without " +
                    "restarting the server. Unlock the login Keychain, then reopen Gator to resume the pending erase."
                  : stage === "marker"
                    ? "Gator could not confirm its durable local-data erase marker. Gator will quit without " +
                      "restarting the server. Reopen Gator to resume if the erase was committed."
                    : "Gator could not safely inspect or remove every owned local-data item. Gator will quit " +
                      "without restarting the server. Reopen Gator to resume any committed erase."
        );
        this.name = "PrivacyEraseError";
    }
}

function fail(stage: PrivacyEraseFailureStage = "filesystem"): never {
    throw new PrivacyEraseError(stage);
}

function hasCode(error: unknown, code: string): boolean {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid;
}

function identity(stats: BigIntStats): PathIdentity {
    return { dev: stats.dev, ino: stats.ino, uid: stats.uid };
}

function isInside(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isAtOrInside(parent: string, candidate: string): boolean {
    return parent === candidate || isInside(parent, candidate);
}

function exactAbsolute(input: string): string {
    if (!path.isAbsolute(input) || path.normalize(input) !== input || path.parse(input).root === input) fail();
    return input;
}

function acceptedCapturedDirectory(candidate: string, roots: readonly string[]): boolean {
    return roots.some(root => isAtOrInside(root, candidate));
}

function deduplicateOwnedPaths(paths: readonly OwnedPathDescriptor[]): OwnedPathDescriptor[] {
    const byTarget = new Map<string, OwnedPathDescriptor>();
    for (const descriptor of paths) {
        const existing = byTarget.get(descriptor.target);
        if (!existing || descriptor.deleteLast) byTarget.set(descriptor.target, descriptor);
    }
    const shortestFirst = [...byTarget.values()].sort((a, b) => a.target.length - b.target.length);
    const retained: OwnedPathDescriptor[] = [];
    for (const descriptor of shortestFirst) {
        if (retained.some(parent => parent.kind === "directory" && isInside(parent.target, descriptor.target))) {
            continue;
        }
        retained.push(descriptor);
    }
    return retained.sort((a, b) => Number(Boolean(a.deleteLast)) - Number(Boolean(b.deleteLast)));
}

/**
 * Build the closed filesystem allowlist from Electron-owned paths and fixed macOS conventions.
 * No renderer value, persisted configuration, environment variable, glob, or selected path enters it.
 */
export function buildGatorPrivacyErasePlan(captured: CapturedPrivacyErasePaths): GatorPrivacyErasePlan {
    if (process.platform !== "darwin") fail();
    const homePath = exactAbsolute(captured.homePath);
    const expectedAppData = path.join(homePath, "Library", "Application Support");
    const appDataPath = exactAbsolute(captured.appDataPath);
    if (appDataPath !== expectedAppData) fail();

    const userDataPath = exactAbsolute(captured.userDataPath);
    if (userDataPath !== path.join(appDataPath, GATOR_USER_DATA_NAME)) fail();

    const logsRoot = path.join(homePath, "Library", "Logs");
    const packagedLogsPath = path.join(logsRoot, "Gator");
    const headlessLogsPath = path.join(logsRoot, GATOR_USER_DATA_NAME);
    const capturedLogsPath = exactAbsolute(captured.logsPath);
    if (
        capturedLogsPath !== packagedLogsPath &&
        capturedLogsPath !== headlessLogsPath &&
        !isAtOrInside(userDataPath, capturedLogsPath)
    )
        fail();

    const conventionalAppDataRoot = path.join(appDataPath, "Gator");
    const bundleAppDataRoot = path.join(appDataPath, GATOR_APP_ID);
    const capturedSessionDataPath = exactAbsolute(captured.sessionDataPath);
    const capturedCrashDumpsPath = exactAbsolute(captured.crashDumpsPath);
    const capturedRoots = [userDataPath, conventionalAppDataRoot, bundleAppDataRoot] as const;
    if (!acceptedCapturedDirectory(capturedSessionDataPath, capturedRoots)) fail();
    if (!acceptedCapturedDirectory(capturedCrashDumpsPath, capturedRoots)) fail();

    const libraryPath = path.join(homePath, "Library");
    const messagesHelperPath = path.join(
        libraryPath,
        "Containers",
        "com.apple.MobileSMS",
        "Data",
        "Library",
        "Application Support",
        "bluebubbles-helper"
    );
    const paths: OwnedPathDescriptor[] = [
        { target: userDataPath, kind: "directory" },
        // Keep the eraser's post-Electron target set deterministic. Electron may place session or
        // crash state anywhere inside either fixed Gator application-support root.
        { target: conventionalAppDataRoot, kind: "directory" },
        { target: capturedSessionDataPath, kind: "directory" },
        { target: capturedCrashDumpsPath, kind: "directory" },
        { target: bundleAppDataRoot, kind: "directory" },
        { target: path.join(libraryPath, "Preferences", `${GATOR_APP_ID}.plist`), kind: "file" },
        { target: path.join(libraryPath, "Saved Application State", `${GATOR_APP_ID}.savedState`), kind: "directory" },
        { target: path.join(libraryPath, "Caches", GATOR_APP_ID), kind: "directory" },
        { target: path.join(libraryPath, "Caches", `${GATOR_APP_ID}.ShipIt`), kind: "directory" },
        { target: path.join(libraryPath, "HTTPStorages", GATOR_APP_ID), kind: "directory" },
        { target: path.join(libraryPath, "HTTPStorages", `${GATOR_APP_ID}.binarycookies`), kind: "file" },
        { target: path.join(libraryPath, "Cookies", `${GATOR_APP_ID}.binarycookies`), kind: "file" },
        { target: path.join(libraryPath, "WebKit", GATOR_APP_ID), kind: "directory" },
        { target: path.join(libraryPath, "LaunchAgents", `${GATOR_APP_ID}.plist`), kind: "file" },
        {
            target: path.join(messagesHelperPath, "uploads", GATOR_USER_DATA_NAME),
            kind: "directory"
        },
        { target: packagedLogsPath, kind: "directory", deleteLast: true },
        { target: headlessLogsPath, kind: "directory", deleteLast: true },
        { target: path.join(logsRoot, GATOR_APP_ID), kind: "directory", deleteLast: true }
    ];
    if (!paths.some(item => isAtOrInside(item.target, capturedLogsPath))) {
        paths.push({ target: capturedLogsPath, kind: "directory", deleteLast: true });
    }

    return Object.freeze({
        homePath,
        userDataPath,
        markerPath: path.join(appDataPath, PRIVACY_ERASE_MARKER_NAME),
        targets: Object.freeze(deduplicateOwnedPaths(paths).map(item => Object.freeze({ ...item }))),
        // Older Gator builds staged directly in one of these necessarily shared helper roots. The
        // eraser enumerates only Gator's closed child namespace; it never deletes either parent.
        legacyStagingParents: Object.freeze([messagesHelperPath, path.join(messagesHelperPath, "uploads")])
    });
}

/** Build the fixed detached-erasure launch without admitting a renderer/config supplied path. */
export function buildGatorPrivacyEraseExternalLaunch(
    scriptPath: string,
    observedPids: string,
    markerSha256: string,
    homePath: string,
    workingDirectory: string,
    environment: NodeJS.ProcessEnv = process.env
): GatorPrivacyEraseExternalLaunch {
    const exactScriptPath = exactAbsolute(scriptPath);
    const exactHomePath = exactAbsolute(homePath);
    const exactWorkingDirectory = exactAbsolute(workingDirectory);
    if (!/^[a-f0-9]{64}$/u.test(markerSha256)) fail("marker");
    if (!/^[1-9][0-9]*(?:,[1-9][0-9]*)*$/u.test(observedPids)) fail("shutdown");
    const pids = observedPids.split(",").map(value => Number(value));
    if (pids.some(value => !Number.isSafeInteger(value) || value <= 1)) fail("shutdown");
    return Object.freeze({
        command: "/bin/zsh" as const,
        // `-f` prevents user-controlled .zshenv startup code from running before the fixed eraser.
        args: Object.freeze(["-f", exactScriptPath, observedPids, markerSha256, exactHomePath] as const),
        options: Object.freeze({
            cwd: exactWorkingDirectory,
            detached: true,
            stdio: "ignore" as const,
            // Bind HOME to Electron's captured macOS home instead of inheriting an unrelated value.
            env: Object.freeze(minimalChildProcessEnv(environment, { HOME: exactHomePath }))
        })
    });
}

function effectiveUid(): bigint {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!Number.isSafeInteger(uid) || uid < 0) fail();
    return BigInt(uid);
}

async function lstatIfPresent(target: string): Promise<BigIntStats | null> {
    try {
        return await fs.lstat(target, { bigint: true });
    } catch (error) {
        if (hasCode(error, "ENOENT")) return null;
        fail();
    }
}

async function existingDirectoryChain(
    homePath: string,
    directory: string,
    uid: bigint
): Promise<{ readonly home: PathIdentity; readonly parent: PathIdentity } | null> {
    if (!isAtOrInside(homePath, directory)) fail();
    const relative = path.relative(homePath, directory);
    const components = relative === "" ? [] : relative.split(path.sep);
    let current = homePath;
    let home: PathIdentity | null = null;
    let currentIdentity: PathIdentity | null = null;
    for (let index = 0; index <= components.length; index += 1) {
        if (index > 0) current = path.join(current, components[index - 1]!);
        const stats = await lstatIfPresent(current);
        if (!stats) return null;
        if (stats.isSymbolicLink() || !stats.isDirectory() || stats.uid !== uid) fail();
        const nextIdentity = identity(stats);
        if (home === null) home = nextIdentity;
        if (nextIdentity.dev !== home.dev) fail();
        currentIdentity = nextIdentity;
    }
    if (!home || !currentIdentity) fail();
    return { home, parent: currentIdentity };
}

async function assertSameDirectory(target: string, expected: PathIdentity): Promise<void> {
    const stats = await lstatIfPresent(target);
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory() || !sameIdentity(identity(stats), expected)) fail();
}

function validateFinalStats(
    stats: BigIntStats,
    descriptor: OwnedPathDescriptor,
    parent: PathIdentity,
    uid: bigint
): void {
    if (stats.isSymbolicLink() || stats.uid !== uid || stats.dev !== parent.dev) fail();
    if (descriptor.kind === "directory") {
        if (!stats.isDirectory()) fail();
        return;
    }
    if (!stats.isFile() || stats.nlink !== 1n) fail();
}

function tombstoneFor(descriptor: OwnedPathDescriptor): string {
    return path.join(
        path.dirname(descriptor.target),
        `.${path.basename(descriptor.target)}${PRIVACY_ERASE_TOMBSTONE_SUFFIX}`
    );
}

async function inspectOwnedPath(
    plan: GatorPrivacyErasePlan,
    descriptor: OwnedPathDescriptor,
    target = descriptor.target
): Promise<{ readonly stats: BigIntStats; readonly parent: PathIdentity } | null> {
    const uid = effectiveUid();
    const parentPath = path.dirname(target);
    const chain = await existingDirectoryChain(plan.homePath, parentPath, uid);
    if (!chain) return null;
    const stats = await lstatIfPresent(target);
    if (!stats) return null;
    validateFinalStats(stats, descriptor, chain.parent, uid);
    return { stats, parent: chain.parent };
}

const LEGACY_STAGING_CHILD_RE =
    /^gator-(?:upload|icon)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function isOwnedLegacyStagingName(name: string): boolean {
    return LEGACY_STAGING_CHILD_RE.test(name);
}

function originalNameFromLegacyEntry(name: string): string | null {
    if (isOwnedLegacyStagingName(name)) return name;
    if (!name.startsWith(".") || !name.endsWith(PRIVACY_ERASE_TOMBSTONE_SUFFIX)) return null;
    const original = name.slice(1, -PRIVACY_ERASE_TOMBSTONE_SUFFIX.length);
    return isOwnedLegacyStagingName(original) ? original : null;
}

function serializeIdentity(stats: BigIntStats): SerializedPathIdentity {
    return {
        dev: stats.dev.toString(10),
        ino: stats.ino.toString(10),
        uid: stats.uid.toString(10),
        birthtimeNs: stats.birthtimeNs.toString(10)
    };
}

function parseIdentity(value: unknown): SerializedPathIdentity | undefined {
    if (!isPlainRecord(value) || !hasExactKeys(value, ["dev", "ino", "uid", "birthtimeNs"])) {
        return undefined;
    }
    const decimal = /^(?:0|[1-9][0-9]{0,19})$/u;
    const fields = [value.dev, value.ino, value.uid, value.birthtimeNs];
    if (!fields.every(field => typeof field === "string" && decimal.test(field))) return undefined;
    try {
        if (fields.some(field => BigInt(field as string) > 18_446_744_073_709_551_615n)) return undefined;
    } catch {
        return undefined;
    }
    return {
        dev: value.dev as string,
        ino: value.ino as string,
        uid: value.uid as string,
        birthtimeNs: value.birthtimeNs as string
    };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === keys.length && actual.every(key => keys.includes(key));
}

function markerContent(snapshot: GatorPrivacyEraseSnapshot): string {
    return `${JSON.stringify({
        version: PRIVACY_ERASE_MARKER_VERSION,
        legacyStaging: snapshot.legacyStaging.map(item => ({
            parent: item.parent,
            name: item.name,
            original: item.original,
            tombstone: item.tombstone
        }))
    })}\n`;
}

function parseMarkerContent(content: string): GatorPrivacyEraseSnapshot | undefined {
    let value: unknown;
    try {
        value = JSON.parse(content) as unknown;
    } catch {
        return undefined;
    }
    if (!isPlainRecord(value) || !hasExactKeys(value, ["version", "legacyStaging"])) return undefined;
    if (value.version !== PRIVACY_ERASE_MARKER_VERSION || !Array.isArray(value.legacyStaging)) return undefined;
    if (value.legacyStaging.length > PRIVACY_ERASE_LEGACY_TARGET_MAX) return undefined;
    const entries: FrozenLegacyStagingTarget[] = [];
    const seen = new Set<string>();
    for (const candidate of value.legacyStaging) {
        if (!isPlainRecord(candidate) || !hasExactKeys(candidate, ["parent", "name", "original", "tombstone"])) {
            return undefined;
        }
        if (
            (candidate.parent !== 0 && candidate.parent !== 1) ||
            typeof candidate.name !== "string" ||
            !isOwnedLegacyStagingName(candidate.name)
        )
            return undefined;
        const original = candidate.original === null ? null : parseIdentity(candidate.original);
        const tombstone = candidate.tombstone === null ? null : parseIdentity(candidate.tombstone);
        if ((candidate.original !== null && !original) || (candidate.tombstone !== null && !tombstone)) {
            return undefined;
        }
        if (!original && !tombstone) return undefined;
        const key = `${candidate.parent}:${candidate.name}`;
        if (seen.has(key)) return undefined;
        seen.add(key);
        entries.push({
            parent: candidate.parent,
            name: candidate.name,
            original: original ?? null,
            tombstone: tombstone ?? null
        });
    }
    entries.sort((a, b) => a.parent - b.parent || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const snapshot: GatorPrivacyEraseSnapshot = {
        version: PRIVACY_ERASE_MARKER_VERSION,
        legacyStaging: Object.freeze(entries.map(entry => Object.freeze(entry)))
    };
    return markerContent(snapshot) === content ? Object.freeze(snapshot) : undefined;
}

async function exactMarkerFileAt(
    plan: GatorPrivacyErasePlan,
    target: string
): Promise<GatorPrivacyEraseSnapshot | null> {
    try {
        const markerDescriptor: OwnedPathDescriptor = { target, kind: "file" };
        const marker = await inspectOwnedPath(plan, markerDescriptor);
        if (!marker) return null;
        if (
            (marker.stats.mode & 0o7777n) !== 0o600n ||
            marker.stats.nlink !== 1n ||
            marker.stats.size <= 0n ||
            marker.stats.size > BigInt(PRIVACY_ERASE_MARKER_MAX_BYTES)
        )
            fail("marker");
        let handle: Awaited<ReturnType<typeof fs.open>>;
        try {
            handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        } catch {
            fail("marker");
        }
        try {
            const pinned = await handle.stat({ bigint: true });
            if (!sameIdentity(identity(pinned), identity(marker.stats)) || pinned.nlink !== 1n) fail("marker");
            const content = await handle.readFile("utf8");
            const snapshot = parseMarkerContent(content);
            if (!snapshot || BigInt(Buffer.byteLength(content, "utf8")) !== marker.stats.size) fail("marker");
            const after = await fs.lstat(target, { bigint: true });
            if (!sameIdentity(identity(after), identity(marker.stats)) || after.size !== marker.stats.size) {
                fail("marker");
            }
            await assertSameDirectory(path.dirname(target), marker.parent);
            return snapshot;
        } finally {
            await handle.close().catch(() => undefined);
        }
    } catch (error) {
        if (error instanceof PrivacyEraseError && error.stage === "marker") throw error;
        fail("marker");
    }
}

async function preflightMarker(plan: GatorPrivacyErasePlan): Promise<GatorPrivacyEraseSnapshot | null> {
    return await exactMarkerFileAt(plan, plan.markerPath);
}

async function discoverLegacyStagingSnapshot(plan: GatorPrivacyErasePlan): Promise<GatorPrivacyEraseSnapshot> {
    const uid = effectiveUid();
    const discovered = new Map<string, FrozenLegacyStagingTarget>();
    for (const [parentIndex, parent] of plan.legacyStagingParents.entries()) {
        if (parentIndex !== 0 && parentIndex !== 1) fail();
        const parentDescriptor: OwnedPathDescriptor = { target: parent, kind: "directory" };
        const inspectedParent = await inspectOwnedPath(plan, parentDescriptor);
        if (!inspectedParent) continue;
        const parentIdentity = identity(inspectedParent.stats);
        const handle = await openDirectory(parent);
        try {
            const pinned = await handle.stat({ bigint: true });
            if (!pinned.isDirectory() || !sameIdentity(identity(pinned), parentIdentity)) fail();
            const entries = await fs.readdir(parent);
            for (const entry of entries) {
                const originalName = originalNameFromLegacyEntry(entry);
                if (!originalName) continue;
                const descriptor: OwnedPathDescriptor = {
                    target: path.join(parent, originalName),
                    kind: "directory"
                };
                const original = await inspectOwnedPath(plan, descriptor);
                const tombstone = await inspectOwnedPath(plan, descriptor, tombstoneFor(descriptor));
                if (!original && !tombstone) continue;
                discovered.set(`${parentIndex}:${originalName}`, {
                    parent: parentIndex,
                    name: originalName,
                    original: original ? serializeIdentity(original.stats) : null,
                    tombstone: tombstone ? serializeIdentity(tombstone.stats) : null
                });
                if (discovered.size > PRIVACY_ERASE_LEGACY_TARGET_MAX) fail();
            }
            await assertSameDirectory(parent, parentIdentity);
            if (parentIdentity.uid !== uid) fail();
        } catch (error) {
            if (error instanceof PrivacyEraseError) throw error;
            fail();
        } finally {
            await handle.close().catch(() => undefined);
        }
    }
    const legacyStaging = [...discovered.values()].sort(
        (a, b) => a.parent - b.parent || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );
    return Object.freeze({
        version: PRIVACY_ERASE_MARKER_VERSION,
        legacyStaging: Object.freeze(legacyStaging.map(entry => Object.freeze(entry)))
    });
}

/** Validate every present exact filesystem target before a newly confirmed erase is committed. */
export async function preflightGatorPrivacyErase(plan: GatorPrivacyErasePlan): Promise<GatorPrivacyEraseSnapshot> {
    for (const descriptor of plan.targets) {
        await inspectOwnedPath(plan, descriptor);
        await inspectOwnedPath(plan, descriptor, tombstoneFor(descriptor));
    }
    const committed = await preflightMarker(plan);
    const staging = await exactMarkerFileAt(
        plan,
        path.join(path.dirname(plan.markerPath), PRIVACY_ERASE_MARKER_STAGING_NAME)
    );
    if (committed && staging) fail("marker");
    if (committed) return committed;
    if (staging) fail("marker");
    return await discoverLegacyStagingSnapshot(plan);
}

async function openDirectory(target: string): Promise<Awaited<ReturnType<typeof fs.open>>> {
    try {
        return await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    } catch {
        fail();
    }
}

async function syncDirectory(target: string, expected: PathIdentity): Promise<void> {
    await assertSameDirectory(target, expected);
    const handle = await openDirectory(target);
    try {
        const stats = await handle.stat({ bigint: true });
        if (!stats.isDirectory() || !sameIdentity(identity(stats), expected)) fail();
        await handle.sync();
    } catch (error) {
        if (error instanceof PrivacyEraseError) throw error;
        fail();
    } finally {
        await handle.close().catch(() => undefined);
    }
}

async function promoteStagedMarker(plan: GatorPrivacyErasePlan, snapshot: GatorPrivacyEraseSnapshot): Promise<void> {
    const parentPath = path.dirname(plan.markerPath);
    const chain = await existingDirectoryChain(plan.homePath, parentPath, effectiveUid());
    if (!chain || (await lstatIfPresent(plan.markerPath))) fail("marker");
    const stagingPath = path.join(parentPath, PRIVACY_ERASE_MARKER_STAGING_NAME);
    const staging = await exactMarkerFileAt(plan, stagingPath);
    if (!staging || markerContent(staging) !== markerContent(snapshot)) fail("marker");
    await assertSameDirectory(parentPath, chain.parent);
    try {
        await fs.rename(stagingPath, plan.markerPath);
    } catch {
        fail("marker");
    }
    await syncDirectory(parentPath, chain.parent);
    const committed = await preflightMarker(plan);
    if (!committed || markerContent(committed) !== markerContent(snapshot)) fail("marker");
}

/** Persist the confirmed intent outside userData so an interrupted erase is safely resumable. */
export async function commitGatorPrivacyErase(
    plan: GatorPrivacyErasePlan,
    snapshot: GatorPrivacyEraseSnapshot
): Promise<void> {
    const content = markerContent(snapshot);
    if (Buffer.byteLength(content, "utf8") > PRIVACY_ERASE_MARKER_MAX_BYTES) fail("marker");
    const existing = await preflightMarker(plan);
    if (existing) {
        if (markerContent(existing) !== content) fail("marker");
        return;
    }
    const uid = effectiveUid();
    const parentPath = path.dirname(plan.markerPath);
    const chain = await existingDirectoryChain(plan.homePath, parentPath, uid);
    if (!chain) fail("marker");
    const stagingPath = path.join(parentPath, PRIVACY_ERASE_MARKER_STAGING_NAME);
    const priorStaging = await exactMarkerFileAt(plan, stagingPath);
    if (priorStaging) {
        if (markerContent(priorStaging) !== content) fail("marker");
        await promoteStagedMarker(plan, snapshot);
        return;
    }
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
        handle = await fs.open(
            stagingPath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
            0o600
        );
    } catch {
        fail("marker");
    }
    try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
        const stats = await handle.stat({ bigint: true });
        if (
            !stats.isFile() ||
            stats.isSymbolicLink() ||
            stats.uid !== uid ||
            stats.nlink !== 1n ||
            (stats.mode & 0o7777n) !== 0o600n ||
            stats.size !== BigInt(Buffer.byteLength(content, "utf8"))
        )
            fail("marker");
    } catch (error) {
        if (error instanceof PrivacyEraseError && error.stage === "marker") throw error;
        fail("marker");
    } finally {
        await handle.close().catch(() => undefined);
    }
    await syncDirectory(parentPath, chain.parent);
    const written = await exactMarkerFileAt(plan, stagingPath);
    if (!written || markerContent(written) !== content) fail("marker");
    await promoteStagedMarker(plan, snapshot);
}

/** A marker is itself the durable record of a previously native-confirmed erase. */
export async function hasCommittedGatorPrivacyErase(plan: GatorPrivacyErasePlan): Promise<boolean> {
    const committed = await preflightMarker(plan);
    const stagingPath = path.join(path.dirname(plan.markerPath), PRIVACY_ERASE_MARKER_STAGING_NAME);
    const staging = await exactMarkerFileAt(plan, stagingPath);
    if (committed && staging) fail("marker");
    if (committed) return true;
    if (!staging) return false;
    await promoteStagedMarker(plan, staging);
    return true;
}

async function unlinkLeaf(
    target: string,
    expected: PathIdentity,
    parentPath: string,
    parentIdentity: PathIdentity
): Promise<void> {
    await assertSameDirectory(parentPath, parentIdentity);
    const current = await lstatIfPresent(target);
    if (!current) return;
    if (!sameIdentity(identity(current), expected)) fail();
    try {
        await fs.unlink(target);
    } catch (error) {
        if (!hasCode(error, "ENOENT")) fail();
    }
    await assertSameDirectory(parentPath, parentIdentity);
}

async function removeTreeNoFollow(
    plan: GatorPrivacyErasePlan,
    target: string,
    expectedDevice: bigint,
    uid: bigint
): Promise<void> {
    const stats = await lstatIfPresent(target);
    if (!stats) return;
    if (stats.uid !== uid || stats.dev !== expectedDevice) fail();
    const parentPath = path.dirname(target);
    const parentChain = await existingDirectoryChain(plan.homePath, parentPath, uid);
    if (!parentChain || parentChain.parent.dev !== expectedDevice) fail();

    if (stats.isSymbolicLink()) {
        await unlinkLeaf(target, identity(stats), parentPath, parentChain.parent);
        return;
    }
    if (stats.isFile()) {
        if (stats.nlink !== 1n) fail();
        await unlinkLeaf(target, identity(stats), parentPath, parentChain.parent);
        return;
    }
    if (stats.isSocket()) {
        await unlinkLeaf(target, identity(stats), parentPath, parentChain.parent);
        return;
    }
    if (!stats.isDirectory()) fail();

    const directoryIdentity = identity(stats);
    const handle = await openDirectory(target);
    try {
        const pinned = await handle.stat({ bigint: true });
        if (!pinned.isDirectory() || !sameIdentity(identity(pinned), directoryIdentity)) fail();
        const entries = await fs.readdir(target);
        for (const name of entries) {
            if (!name || name === "." || name === ".." || name.includes(path.sep)) fail();
            await assertSameDirectory(target, directoryIdentity);
            await removeTreeNoFollow(plan, path.join(target, name), expectedDevice, uid);
        }
        await assertSameDirectory(target, directoryIdentity);
    } catch (error) {
        if (error instanceof PrivacyEraseError) throw error;
        fail();
    } finally {
        await handle.close().catch(() => undefined);
    }
    await assertSameDirectory(parentPath, parentChain.parent);
    await assertSameDirectory(target, directoryIdentity);
    try {
        await fs.rmdir(target);
    } catch (error) {
        if (!hasCode(error, "ENOENT")) fail();
    }
    await syncDirectory(parentPath, parentChain.parent);
}

async function stageOwnedPath(plan: GatorPrivacyErasePlan, descriptor: OwnedPathDescriptor): Promise<void> {
    const tombstone = tombstoneFor(descriptor);
    const prior = await inspectOwnedPath(plan, descriptor, tombstone);
    if (prior) {
        await removeTreeNoFollow(plan, tombstone, prior.stats.dev, effectiveUid());
    }
    const owned = await inspectOwnedPath(plan, descriptor);
    if (!owned) return;
    const parentPath = path.dirname(descriptor.target);
    await assertSameDirectory(parentPath, owned.parent);
    try {
        await fs.rename(descriptor.target, tombstone);
    } catch {
        fail();
    }
    await assertSameDirectory(parentPath, owned.parent);
    const staged = await inspectOwnedPath(plan, descriptor, tombstone);
    if (!staged || staged.stats.dev !== owned.stats.dev || staged.stats.ino !== owned.stats.ino) fail();
    if (await lstatIfPresent(descriptor.target)) fail();
    await syncDirectory(parentPath, owned.parent);
}

async function purgeStagedPath(plan: GatorPrivacyErasePlan, descriptor: OwnedPathDescriptor): Promise<void> {
    const tombstone = tombstoneFor(descriptor);
    const staged = await inspectOwnedPath(plan, descriptor, tombstone);
    if (staged) await removeTreeNoFollow(plan, tombstone, staged.stats.dev, effectiveUid());
    if ((await lstatIfPresent(descriptor.target)) || (await lstatIfPresent(tombstone))) fail();
}

function serializedIdentityMatches(actual: PathIdentity, expected: SerializedPathIdentity | null): boolean {
    return Boolean(
        expected &&
        actual.dev.toString(10) === expected.dev &&
        actual.ino.toString(10) === expected.ino &&
        actual.uid.toString(10) === expected.uid
    );
}

function frozenLegacyDescriptor(plan: GatorPrivacyErasePlan, frozen: FrozenLegacyStagingTarget): OwnedPathDescriptor {
    const parent = plan.legacyStagingParents[frozen.parent];
    if (!parent || !isOwnedLegacyStagingName(frozen.name)) fail("marker");
    return { target: path.join(parent, frozen.name), kind: "directory" };
}

function assertFrozenLegacyIdentity(frozen: FrozenLegacyStagingTarget, stats: BigIntStats): void {
    const actual = identity(stats);
    if (
        !(
            serializedIdentityMatches(actual, frozen.original) &&
            stats.birthtimeNs.toString(10) === frozen.original?.birthtimeNs
        ) &&
        !(
            serializedIdentityMatches(actual, frozen.tombstone) &&
            stats.birthtimeNs.toString(10) === frozen.tombstone?.birthtimeNs
        )
    )
        fail();
}

async function stageFrozenLegacyPath(plan: GatorPrivacyErasePlan, frozen: FrozenLegacyStagingTarget): Promise<void> {
    const descriptor = frozenLegacyDescriptor(plan, frozen);
    const tombstone = tombstoneFor(descriptor);
    const prior = await inspectOwnedPath(plan, descriptor, tombstone);
    if (prior) {
        assertFrozenLegacyIdentity(frozen, prior.stats);
        await removeTreeNoFollow(plan, tombstone, prior.stats.dev, effectiveUid());
    }
    const owned = await inspectOwnedPath(plan, descriptor);
    if (!owned) return;
    assertFrozenLegacyIdentity(frozen, owned.stats);
    const parentPath = path.dirname(descriptor.target);
    await assertSameDirectory(parentPath, owned.parent);
    try {
        await fs.rename(descriptor.target, tombstone);
    } catch {
        fail();
    }
    await assertSameDirectory(parentPath, owned.parent);
    const staged = await inspectOwnedPath(plan, descriptor, tombstone);
    if (!staged || !sameIdentity(identity(staged.stats), identity(owned.stats))) fail();
    if (await lstatIfPresent(descriptor.target)) fail();
    await syncDirectory(parentPath, owned.parent);
}

async function purgeFrozenLegacyPath(plan: GatorPrivacyErasePlan, frozen: FrozenLegacyStagingTarget): Promise<void> {
    const descriptor = frozenLegacyDescriptor(plan, frozen);
    const tombstone = tombstoneFor(descriptor);
    const original = await inspectOwnedPath(plan, descriptor);
    if (original) {
        assertFrozenLegacyIdentity(frozen, original.stats);
        fail();
    }
    const staged = await inspectOwnedPath(plan, descriptor, tombstone);
    if (staged) {
        assertFrozenLegacyIdentity(frozen, staged.stats);
        await removeTreeNoFollow(plan, tombstone, staged.stats.dev, effectiveUid());
    }
    if ((await lstatIfPresent(descriptor.target)) || (await lstatIfPresent(tombstone))) fail();
}

async function legacyStagingNamespaceIsEmpty(plan: GatorPrivacyErasePlan): Promise<boolean> {
    for (const parent of plan.legacyStagingParents) {
        const parentDescriptor: OwnedPathDescriptor = { target: parent, kind: "directory" };
        const inspectedParent = await inspectOwnedPath(plan, parentDescriptor);
        if (!inspectedParent) continue;
        const parentIdentity = identity(inspectedParent.stats);
        const handle = await openDirectory(parent);
        try {
            const pinned = await handle.stat({ bigint: true });
            if (!pinned.isDirectory() || !sameIdentity(identity(pinned), parentIdentity)) fail();
            const entries = await fs.readdir(parent);
            const containsLegacyEntry = entries.some(entry => originalNameFromLegacyEntry(entry) !== null);
            await assertSameDirectory(parent, parentIdentity);
            if (containsLegacyEntry) return false;
        } finally {
            await handle.close().catch(() => undefined);
        }
    }
    return true;
}

type PrivateApiReceiptInspection =
    | { readonly state: "absent" }
    | { readonly state: "unproven" }
    | { readonly state: "exact"; readonly receipt: PrivateApiOwnershipReceipt };

type PrivateApiArtifactKind = "socket" | "handshake";

type PrivateApiArtifactInspection =
    | { readonly state: "absent" }
    | { readonly state: "mismatch" }
    | {
          readonly state: "exact";
          readonly stats: BigIntStats;
          readonly parent: PathIdentity;
      };

function sameCompleteStats(left: BigIntStats, right: BigIntStats): boolean {
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.uid === right.uid &&
        left.mode === right.mode &&
        left.nlink === right.nlink &&
        left.size === right.size &&
        left.birthtimeNs === right.birthtimeNs &&
        left.ctimeNs === right.ctimeNs &&
        left.mtimeNs === right.mtimeNs
    );
}

function matchesPrivateApiIdentity(
    stats: BigIntStats,
    expected: PrivateApiArtifactIdentity,
    parentPath: string,
    resolveVolume: PrivateApiVolumeResolver
): boolean {
    const volumeUuid = expected.volumeUuid === undefined ? undefined : resolveVolume(parentPath, stats.dev);
    return matchesPrivateApiArtifactIdentity(expected, {
        dev: stats.dev.toString(10),
        ino: stats.ino.toString(10),
        uid: stats.uid.toString(10),
        mode: stats.mode.toString(10),
        nlink: stats.nlink.toString(10),
        size: stats.size.toString(10),
        birthtimeNs: stats.birthtimeNs.toString(10),
        ...(volumeUuid === undefined ? {} : { volumeUuid })
    });
}

async function inspectPrivateApiReceiptFile(
    plan: GatorPrivacyErasePlan,
    receiptPath: string,
    role: PrivateApiOwnershipRole
): Promise<PrivateApiReceiptInspection> {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
        const chain = await existingDirectoryChain(plan.homePath, path.dirname(receiptPath), effectiveUid());
        if (!chain) return { state: "absent" };
        const initial = await lstatIfPresent(receiptPath);
        if (!initial) return { state: "absent" };
        if (
            initial.isSymbolicLink() ||
            !initial.isFile() ||
            initial.uid !== effectiveUid() ||
            initial.nlink !== 1n ||
            (initial.mode & 0o7777n) !== 0o600n ||
            initial.size <= 0n ||
            initial.size > BigInt(PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES)
        )
            return { state: "unproven" };

        handle = await fs.open(receiptPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        const pinned = await handle.stat({ bigint: true });
        if (!sameCompleteStats(initial, pinned)) return { state: "unproven" };
        const contents = await handle.readFile("utf8");
        const afterDescriptor = await handle.stat({ bigint: true });
        const afterPath = await fs.lstat(receiptPath, { bigint: true });
        if (!sameCompleteStats(initial, afterDescriptor) || !sameCompleteStats(initial, afterPath))
            return { state: "unproven" };
        await assertSameDirectory(path.dirname(receiptPath), chain.parent);
        const receipt = parsePrivateApiOwnershipReceiptJson(contents, role);
        return receipt ? { state: "exact", receipt } : { state: "unproven" };
    } catch {
        // A malformed, inaccessible, or racing receipt grants no authority over a shared path.
        return { state: "unproven" };
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function readFrozenPrivateApiReceipt(
    plan: GatorPrivacyErasePlan,
    role: PrivateApiOwnershipRole
): Promise<PrivateApiOwnershipReceipt | null> {
    const userDataDescriptor: OwnedPathDescriptor = {
        target: plan.userDataPath,
        kind: "directory"
    };
    const roots = [plan.userDataPath, tombstoneFor(userDataDescriptor)] as const;
    const exact: PrivateApiOwnershipReceipt[] = [];
    for (const root of roots) {
        const inspected = await inspectPrivateApiReceiptFile(
            plan,
            path.join(root, "private-api-ownership", `${role}.json`),
            role
        );
        if (inspected.state === "unproven") return null;
        if (inspected.state === "exact") exact.push(inspected.receipt);
    }
    if (exact.length === 0) return null;
    const canonical = serializePrivateApiOwnershipReceipt(exact[0]!);
    return exact.every(receipt => serializePrivateApiOwnershipReceipt(receipt) === canonical) ? exact[0]! : null;
}

function privateApiSharedArtifactPaths(
    plan: GatorPrivacyErasePlan,
    role: PrivateApiOwnershipRole
): { readonly socket: string; readonly handshake: string } {
    const container = path.join(
        plan.homePath,
        "Library",
        "Containers",
        role === "messages" ? "com.apple.MobileSMS" : "com.apple.FaceTime",
        "Data"
    );
    return {
        socket: path.join(container, role === "messages" ? "bb-pa.sock" : "bb-pa-ft.sock"),
        handshake: path.join(
            container,
            "Library",
            "Application Support",
            "bluebubbles-helper",
            role === "messages" ? "handshake.json" : "handshake-ft.json"
        )
    };
}

async function inspectReceiptedPrivateApiArtifact(
    plan: GatorPrivacyErasePlan,
    target: string,
    kind: PrivateApiArtifactKind,
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity,
    resolveVolume: PrivateApiVolumeResolver
): Promise<PrivateApiArtifactInspection> {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
        const chain = await existingDirectoryChain(plan.homePath, path.dirname(target), effectiveUid());
        if (!chain) return { state: "absent" };
        const initial = await lstatIfPresent(target);
        if (!initial) return { state: "absent" };
        if (
            initial.isSymbolicLink() ||
            initial.uid !== effectiveUid() ||
            initial.nlink !== 1n ||
            (initial.mode & 0o777n) !== 0o600n ||
            (kind === "socket" ? !initial.isSocket() : !initial.isFile()) ||
            !matchesPrivateApiIdentity(initial, expected, path.dirname(target), resolveVolume)
        )
            return { state: "mismatch" };

        if (kind === "handshake") {
            if (!("sha256" in expected) || initial.size > 4_096n) return { state: "mismatch" };
            handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
            const pinned = await handle.stat({ bigint: true });
            if (!sameCompleteStats(initial, pinned)) return { state: "mismatch" };
            const contents = await handle.readFile();
            if (
                contents.byteLength !== Number(initial.size) ||
                createHash("sha256").update(contents).digest("hex") !== expected.sha256
            )
                return { state: "mismatch" };
            const afterDescriptor = await handle.stat({ bigint: true });
            if (!sameCompleteStats(initial, afterDescriptor)) return { state: "mismatch" };
        }

        const afterPath = await fs.lstat(target, { bigint: true });
        if (!sameCompleteStats(initial, afterPath)) return { state: "mismatch" };
        await assertSameDirectory(path.dirname(target), chain.parent);
        return { state: "exact", stats: initial, parent: chain.parent };
    } catch {
        return { state: "mismatch" };
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function removeReceiptedPrivateApiArtifact(
    plan: GatorPrivacyErasePlan,
    target: string,
    kind: PrivateApiArtifactKind,
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity,
    resolveVolume: PrivateApiVolumeResolver
): Promise<void> {
    const admitted = await inspectReceiptedPrivateApiArtifact(plan, target, kind, expected, resolveVolume);
    if (admitted.state !== "exact") return;
    const immediate = await inspectReceiptedPrivateApiArtifact(plan, target, kind, expected, resolveVolume);
    if (immediate.state !== "exact" || !sameCompleteStats(admitted.stats, immediate.stats)) return;
    await assertSameDirectory(path.dirname(target), admitted.parent);
    try {
        await fs.unlink(target);
    } catch {
        const afterFailure = await inspectReceiptedPrivateApiArtifact(plan, target, kind, expected, resolveVolume);
        if (afterFailure.state === "exact") fail();
        return;
    }
    await syncDirectory(path.dirname(target), admitted.parent);
    if ((await inspectReceiptedPrivateApiArtifact(plan, target, kind, expected, resolveVolume)).state === "exact") {
        fail();
    }
}

/** Delete only shared Private API artifacts proven by Gator's fixed role-scoped receipts. */
async function removeReceiptedPrivateApiArtifacts(plan: GatorPrivacyErasePlan): Promise<void> {
    // One scoped volume snapshot serves every recheck; live inode/device and parent checks above
    // still require the exact same files throughout this operation.
    const resolveVolume = createPrivateApiVolumeResolver();
    for (const role of ["messages", "facetime"] as const) {
        const receipt = await readFrozenPrivateApiReceipt(plan, role);
        if (!receipt) continue;
        const paths = privateApiSharedArtifactPaths(plan, role);
        if (receipt.handshake) {
            await removeReceiptedPrivateApiArtifact(plan, paths.handshake, "handshake", receipt.handshake, resolveVolume);
        }
        await removeReceiptedPrivateApiArtifact(plan, paths.socket, "socket", receipt.socket, resolveVolume);
    }
}

function runSecurity(args: readonly string[]): Promise<number> {
    return new Promise(resolve => {
        let settled = false;
        let outputBytes = 0;
        const finish = (code: number): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(code);
        };
        let child;
        try {
            child = spawn(SECURITY_CLI, [...args], {
                stdio: ["ignore", "pipe", "pipe"],
                env: minimalChildProcessEnv(),
                detached: true
            });
        } catch {
            resolve(-1);
            return;
        }
        const timer = setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                // The fixed timeout already owns settlement.
            }
            finish(-1);
        }, SECURITY_TIMEOUT_MS);
        const observe = (chunk: Buffer | string): void => {
            if (settled) return;
            outputBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
            if (outputBytes <= SECURITY_OUTPUT_LIMIT_BYTES) return;
            try {
                child.kill("SIGKILL");
            } catch {
                // The fixed output failure already owns settlement.
            }
            finish(-1);
        };
        child.stdout.on("data", observe);
        child.stderr.on("data", observe);
        child.on("error", () => finish(-1));
        child.on("close", code => finish(code ?? -1));
    });
}

async function preflightOwnedKeychainAccounts(
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<void> {
    for (const account of GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES) {
        const code = await runSecurityCommand(["find-generic-password", "-s", GATOR_KEYCHAIN_SERVICE, "-a", account]);
        if (code !== 0 && code !== 44) fail("keychain");
    }
}

async function deleteOwnedKeychainAccounts(
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<boolean> {
    let complete = true;
    for (const account of GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES) {
        const code = await runSecurityCommand(["delete-generic-password", "-s", GATOR_KEYCHAIN_SERVICE, "-a", account]);
        if (code !== 0 && code !== 44) complete = false;
    }
    return complete;
}

async function ownedKeychainAccountsAreAbsent(
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<boolean> {
    let absent = true;
    for (const account of GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES) {
        const code = await runSecurityCommand(["find-generic-password", "-s", GATOR_KEYCHAIN_SERVICE, "-a", account]);
        if (code !== 44) absent = false;
    }
    return absent;
}

async function removeCommitMarker(
    plan: GatorPrivacyErasePlan,
    expectedSnapshot: GatorPrivacyEraseSnapshot
): Promise<void> {
    const confirmed = await preflightMarker(plan);
    if (!confirmed || markerContent(confirmed) !== markerContent(expectedSnapshot)) fail("marker");
    const markerDescriptor: OwnedPathDescriptor = { target: plan.markerPath, kind: "file" };
    const marker = await inspectOwnedPath(plan, markerDescriptor);
    if (!marker) fail("marker");
    const parentPath = path.dirname(plan.markerPath);
    await unlinkLeaf(plan.markerPath, identity(marker.stats), parentPath, marker.parent);
    await syncDirectory(parentPath, marker.parent);
    if (await lstatIfPresent(plan.markerPath)) fail("marker");
}

async function prepareCommittedSharedAndOwnedPaths(
    plan: GatorPrivacyErasePlan,
    snapshot: GatorPrivacyEraseSnapshot,
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<void> {
    await preflightOwnedKeychainAccounts(runSecurityCommand);

    // Current Private API artifacts use generic paths inside Apple-owned container trees. Delete
    // only exact receipt matches while the receipt still lives inside original/staged userData;
    // missing or mismatched evidence deliberately preserves the shared path.
    await removeReceiptedPrivateApiArtifacts(plan);

    // Older builds used UUID-scoped staging under a shared helper root. The durable marker freezes
    // the only names and identities this erase may adopt.
    let sharedComplete = true;
    for (const frozen of snapshot.legacyStaging) {
        try {
            await stageFrozenLegacyPath(plan, frozen);
        } catch {
            sharedComplete = false;
        }
    }
    for (const frozen of snapshot.legacyStaging) {
        try {
            await purgeFrozenLegacyPath(plan, frozen);
        } catch {
            sharedComplete = false;
        }
    }
    try {
        if (!(await legacyStagingNamespaceIsEmpty(plan))) sharedComplete = false;
    } catch {
        sharedComplete = false;
    }
    if (!sharedComplete) fail();

    let stagedComplete = true;
    for (const descriptor of plan.targets) {
        try {
            await stageOwnedPath(plan, descriptor);
        } catch {
            stagedComplete = false;
        }
    }
    if (!stagedComplete) fail();
}

/**
 * Freeze shared cleanup and rename every fixed Gator root before handing completion to the
 * post-Electron eraser. The returned digest binds that process to this exact durable marker.
 */
export async function prepareCommittedGatorPrivacyEraseForExternalCompletion(
    plan: GatorPrivacyErasePlan,
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<string> {
    if (!(await hasCommittedGatorPrivacyErase(plan))) fail("marker");
    const snapshot = await preflightMarker(plan);
    if (!snapshot) fail("marker");
    await prepareCommittedSharedAndOwnedPaths(plan, snapshot, runSecurityCommand);
    return createHash("sha256").update(markerContent(snapshot), "utf8").digest("hex");
}

/**
 * Finish a committed erase monotonically from a process that owns none of the target roots.
 * Electron must use the external eraser handoff instead of calling this while its helpers live.
 */
export async function executeCommittedGatorPrivacyErase(
    plan: GatorPrivacyErasePlan,
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<void> {
    if (!(await hasCommittedGatorPrivacyErase(plan))) fail("marker");
    const snapshot = await preflightMarker(plan);
    if (!snapshot) fail("marker");
    await prepareCommittedSharedAndOwnedPaths(plan, snapshot, runSecurityCommand);

    const keychainDeleted = await deleteOwnedKeychainAccounts(runSecurityCommand);
    const keychainAbsent = await ownedKeychainAccountsAreAbsent(runSecurityCommand);
    let complete = true;
    for (const descriptor of plan.targets) {
        try {
            await purgeStagedPath(plan, descriptor);
        } catch {
            complete = false;
        }
    }
    if (!complete) fail();
    if (!keychainDeleted || !keychainAbsent) fail("keychain");
    await removeCommitMarker(plan, snapshot);
}

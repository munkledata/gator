import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES, GATOR_KEYCHAIN_SERVICE } from "@bluebubbles/admin-contract";
import { minimalChildProcessEnv } from "./childProcessEnv";

const GATOR_APP_ID = "com.gator.server";
const GATOR_USER_DATA_NAME = "gator-server";
// Both names date from the first eraser, so an erase it left half-done still finishes here.
const PRIVACY_ERASE_MARKER_NAME = ".gator-server.privacy-erase-pending-v1";
const PRIVACY_ERASE_TOMBSTONE_SUFFIX = ".gator-privacy-erase-pending-v1";
const PRIVACY_ERASE_MARKER_TEXT = "A Gator local-data erase is pending; the next launch finishes it.\n";
const SECURITY_CLI = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 5_000;
const SECURITY_OUTPUT_LIMIT_BYTES = 8 * 1024;
/** `security` exits 44 (errSecItemNotFound) for an item that is already gone. */
const SECURITY_ITEM_NOT_FOUND = 44;

export type PrivacyEraseSecurityRunner = (args: readonly string[]) => Promise<number>;

export interface OwnedPathDescriptor {
    readonly target: string;
    readonly kind: "directory" | "file";
    readonly deleteLast?: boolean;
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
                    "restarting the server. Unlock the login Keychain, then reopen Gator to finish the pending erase."
                  : stage === "marker"
                    ? "Gator could not write or clear its local-data erase marker. Gator will quit without " +
                      "restarting the server. Reopen Gator to finish a pending erase."
                    : "Gator could not rename or remove every owned local-data item. Gator will quit " +
                      "without restarting the server. Reopen Gator to finish a pending erase."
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
        // Electron may place session or crash state anywhere inside either fixed Gator
        // application-support root, so both roots are targets in full.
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
        // erase takes only Gator's own UUID-named children; it never deletes either parent.
        legacyStagingParents: Object.freeze([messagesHelperPath, path.join(messagesHelperPath, "uploads")])
    });
}

function tombstoneFor(target: string): string {
    return path.join(path.dirname(target), `.${path.basename(target)}${PRIVACY_ERASE_TOMBSTONE_SUFFIX}`);
}

const LEGACY_STAGING_CHILD_RE =
    /^gator-(?:upload|icon)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** The original name behind a legacy staging child or its tombstone; null for anything else. */
function legacyStagingName(entry: string): string | null {
    if (LEGACY_STAGING_CHILD_RE.test(entry)) return entry;
    if (!entry.startsWith(".") || !entry.endsWith(PRIVACY_ERASE_TOMBSTONE_SUFFIX)) return null;
    const original = entry.slice(1, -PRIVACY_ERASE_TOMBSTONE_SUFFIX.length);
    return LEGACY_STAGING_CHILD_RE.test(original) ? original : null;
}

/** Every path the erase removes: Gator's legacy children of the shared helper folders, then the fixed targets. */
async function eraseTargets(plan: GatorPrivacyErasePlan): Promise<string[]> {
    const legacy = new Set<string>();
    for (const parent of plan.legacyStagingParents) {
        let entries: string[];
        try {
            entries = await fs.readdir(parent);
        } catch (error) {
            if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) continue;
            fail();
        }
        for (const entry of entries) {
            const original = legacyStagingName(entry);
            if (original) legacy.add(path.join(parent, original));
        }
    }
    // The fixed list ends with the log folders; they stay last.
    return [...legacy, ...plan.targets.map(item => item.target)];
}

/** ENOENT and ENOTDIR (a parent that is not a folder) both mean there is nothing of Gator's at the path. */
function isAbsent(error: unknown): boolean {
    return hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR");
}

/** Move one target to the tombstone beside it; a missing target is fine. False when the move failed. */
async function moveToTombstone(target: string): Promise<boolean> {
    const tombstone = tombstoneFor(target);
    try {
        await fs.rm(tombstone, { recursive: true, force: true });
        // rename() moves a symbolic link itself, never what it points to.
        await fs.rename(target, tombstone);
        return true;
    } catch (error) {
        return isAbsent(error);
    }
}

/** Delete one target's tombstone, if any. False when the deletion failed. */
async function purgeTombstone(target: string): Promise<boolean> {
    try {
        // rm() unlinks symbolic links inside the tree instead of following them.
        await fs.rm(tombstoneFor(target), { recursive: true, force: true });
        return true;
    } catch (error) {
        return isAbsent(error);
    }
}

async function writeMarker(plan: GatorPrivacyErasePlan): Promise<void> {
    try {
        // "wx" (O_CREAT | O_EXCL) creates the marker itself and never follows a symbolic link there.
        const marker = await fs.open(plan.markerPath, "wx", 0o600);
        try {
            await marker.writeFile(PRIVACY_ERASE_MARKER_TEXT, "utf8");
            await marker.sync();
        } finally {
            await marker.close();
        }
        // The renames that follow should not outlive the marker on disk, so its directory entry is
        // flushed too; a filesystem that cannot do that still gets the marker.
        const directory = await fs.open(path.dirname(plan.markerPath), "r");
        try {
            await directory.sync().catch(() => undefined);
        } finally {
            await directory.close();
        }
    } catch (error) {
        // An earlier attempt's marker serves as well as a new one.
        if (!hasCode(error, "EEXIST")) fail("marker");
    }
}

/** True when the erase marker exists. A missing marker is every ordinary launch. */
export async function hasPrivacyEraseMarkerCandidate(plan: GatorPrivacyErasePlan): Promise<boolean> {
    try {
        await fs.lstat(plan.markerPath);
        return true;
    } catch {
        return false;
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

/** Run one `security` verb against every owned account; true when every exit code was accepted. */
async function forEveryOwnedKeychainItem(
    verb: "delete-generic-password" | "find-generic-password",
    accepted: readonly number[],
    runSecurityCommand: PrivacyEraseSecurityRunner
): Promise<boolean> {
    let ok = true;
    for (const account of GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES) {
        const code = await runSecurityCommand([verb, "-s", GATOR_KEYCHAIN_SERVICE, "-a", account]);
        if (!accepted.includes(code)) ok = false;
    }
    return ok;
}

/** Delete every owned Keychain item, then confirm none is left. */
async function removeOwnedKeychainItems(runSecurityCommand: PrivacyEraseSecurityRunner): Promise<void> {
    const deleted = await forEveryOwnedKeychainItem(
        "delete-generic-password",
        [0, SECURITY_ITEM_NOT_FOUND],
        runSecurityCommand
    );
    const absent = await forEveryOwnedKeychainItem(
        "find-generic-password",
        [SECURITY_ITEM_NOT_FOUND],
        runSecurityCommand
    );
    if (!deleted || !absent) fail("keychain");
}

/**
 * Step one, run by the quitting app once its daemon has stopped: write the marker, rename every
 * target to a tombstone beside it, and remove the owned Keychain items. The caller then exits.
 * Electron's helpers may still hold files under the renamed roots, so the tombstones themselves go
 * at the next launch, when no Gator process is left.
 */
export async function beginGatorPrivacyErase(
    plan: GatorPrivacyErasePlan,
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<void> {
    const targets = await eraseTargets(plan);
    // Nothing is touched while the Keychain cannot even be read.
    const readable = [0, SECURITY_ITEM_NOT_FOUND];
    if (!(await forEveryOwnedKeychainItem("find-generic-password", readable, runSecurityCommand))) fail("keychain");
    await writeMarker(plan);
    let renamed = true;
    for (const target of targets) renamed = (await moveToTombstone(target)) && renamed;
    await removeOwnedKeychainItems(runSecurityCommand);
    if (!renamed) fail();
}

/**
 * Step two, run at the next launch while the marker exists: purge every tombstone, remove the owned
 * Keychain items again (a locked Keychain may have failed step one), then clear the marker. A target
 * step one did not get to rename is renamed and purged here too, except the user-data folder:
 * Electron has already recreated that one for this launch, so only its tombstone goes.
 */
export async function finishGatorPrivacyErase(
    plan: GatorPrivacyErasePlan,
    runSecurityCommand: PrivacyEraseSecurityRunner = runSecurity
): Promise<void> {
    let purged = true;
    for (const target of await eraseTargets(plan)) {
        if (target !== plan.userDataPath && !(await moveToTombstone(target))) purged = false;
        if (!(await purgeTombstone(target))) purged = false;
    }
    await removeOwnedKeychainItems(runSecurityCommand);
    if (!purged) fail();
    try {
        await fs.rm(plan.markerPath, { recursive: true, force: true });
    } catch {
        fail("marker");
    }
}

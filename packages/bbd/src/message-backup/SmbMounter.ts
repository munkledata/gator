import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import { normalizeCredentialFreeSmbUrl } from "../config/sanitize";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import { withSafeErrorCode } from "../core/safeError";
import type { AppleScriptRunner } from "../messaging/appleScriptFallback";

/**
 * A prepared backup destination: `root` is a writable directory; `cleanup()` is called
 * after the run (success OR failure) and unmounts only what prepare() itself mounted.
 */
export interface MountHandle {
    root: string;
    cleanup(): Promise<void>;
}

export interface Mounter {
    prepare(): Promise<MountHandle>;
}

/** Local-folder destination — the degenerate case: validate and hand the path back. */
export class FolderMounter implements Mounter {
    readonly #path: string;

    constructor(folderPath: string) {
        this.#path = folderPath;
    }

    async prepare(): Promise<MountHandle> {
        if (!this.#path) throw new Error("No backup folder is configured.");
        let stat;
        try {
            stat = await fsp.stat(this.#path);
        } catch (error) {
            throw withSafeErrorCode(new Error(`The backup folder does not exist: ${this.#path}`), error);
        }
        if (!stat.isDirectory()) throw new Error(`The backup destination is not a folder: ${this.#path}`);
        try {
            await fsp.access(this.#path, fsp.constants.W_OK);
        } catch (error) {
            throw withSafeErrorCode(new Error(`The backup folder is not writable: ${this.#path}`), error);
        }
        return { root: this.#path, cleanup: async () => {} };
    }
}

/** Shell-out seam so tests can fake `mount` / `diskutil` (and the stale-stat). */
export interface SmbMounterIo {
    /** Run a command, resolve stdout; reject on non-zero exit. */
    exec(cmd: string, args: string[]): Promise<string>;
    /** Health-probe a path (throws when unreachable). */
    stat(path: string): Promise<void>;
}

const defaultIo: SmbMounterIo = {
    exec: (cmd, args) =>
        new Promise((resolve, reject) => {
            execFile(cmd, args, { timeout: 60_000, env: minimalChildProcessEnv() }, (err, stdout, stderr) => {
                if (err) reject(new Error(stderr?.trim() || err.message));
                else resolve(stdout);
            });
        }),
    stat: async p => {
        await fsp.stat(p);
    }
};

/** Escape a value for embedding in an AppleScript double-quoted string literal. */
export function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Normalize the user's share address to an `smb://host/share` URL. The shared config policy
 * rejects credentials and URL side data before this value can reach mount probing or AppleScript.
 * Existing `smb://`, UNC, Windows UNC, bare-host/path, and host-only spellings remain supported.
 */
export function normalizeSmbUrl(input: string): string {
    const normalized = normalizeCredentialFreeSmbUrl(input);
    if (normalized === "") throw new Error("No SMB share address is configured.");
    if (normalized === null) throw new Error("The SMB share address is invalid.");
    return normalized;
}

/**
 * Mounts an SMB share for the duration of a backup run via AppleScript's
 * `mount volume` (the Finder code path — correct SMB negotiation, returns the mounted
 * POSIX path directly, mounts under /Volumes).
 *
 * Credentials: the username/password are interpolated (escaped) into the script TEXT,
 * which {@link OsascriptRunner} feeds to `osascript -` on **stdin** — they never appear
 * in a process argument list or a shell command line.
 *
 * Lifecycle: if the share is already mounted (e.g. the user connected it in Finder),
 * the existing healthy mount is reused and cleanup() leaves it alone. A pre-existing
 * mount that fails a timed health probe (stale after sleep/network change) is force
 * unmounted and remounted. cleanup() unmounts only when prepare() did the mounting.
 */
export class SmbMounter implements Mounter {
    readonly #url: string;
    readonly #username: string;
    readonly #password: string;
    readonly #runner: AppleScriptRunner;
    readonly #io: SmbMounterIo;
    readonly #probeTimeoutMs: number;

    constructor(opts: {
        url: string;
        username: string;
        password: string;
        runner: AppleScriptRunner;
        io?: SmbMounterIo;
        probeTimeoutMs?: number;
    }) {
        this.#url = normalizeSmbUrl(opts.url);
        this.#username = opts.username;
        this.#password = opts.password;
        this.#runner = opts.runner;
        this.#io = opts.io ?? defaultIo;
        this.#probeTimeoutMs = opts.probeTimeoutMs ?? 10_000;
    }

    async prepare(): Promise<MountHandle> {
        const existing = await this.#findExistingMount();
        if (existing) {
            if (await this.#healthy(existing)) {
                return { root: existing, cleanup: async () => {} };
            }
            // Stale (server rebooted, network changed) — force it off and remount fresh.
            await this.#unmount(existing, true);
        }

        const root = await this.#mount();
        return {
            root,
            cleanup: async () => {
                await this.#unmount(root, false);
            }
        };
    }

    /** Scan `mount` output for this share; returns its mount point or null. */
    async #findExistingMount(): Promise<string | null> {
        let output: string;
        try {
            output = await this.#io.exec("/sbin/mount", []);
        } catch {
            return null;
        }
        // Lines look like: "//user@host/share on /Volumes/share (smbfs, ...)".
        const target = this.#url.replace(/^smb:\/\//i, "").toLowerCase(); // host/share
        for (const line of output.split("\n")) {
            const m = /^\/\/(?:[^@]*@)?(.+?) on (.+?) \((?:smbfs|webdav)/i.exec(line.trim());
            if (m && m[1]!.toLowerCase() === target) return m[2]!;
        }
        return null;
    }

    async #healthy(mountPoint: string): Promise<boolean> {
        try {
            await withTimeout(this.#io.stat(mountPoint), this.#probeTimeoutMs);
            return true;
        } catch {
            return false;
        }
    }

    async #mount(): Promise<string> {
        const script =
            `POSIX path of (mount volume "${escapeAppleScriptString(this.#url)}"` +
            (this.#username ? ` as user name "${escapeAppleScriptString(this.#username)}"` : "") +
            (this.#password ? ` with password "${escapeAppleScriptString(this.#password)}"` : "") +
            `)`;
        let out: string;
        try {
            out = await this.#runner.run(script, []);
        } catch {
            // Provider errors can contain the URL, username, password, local paths, or arbitrary
            // AppleScript prose. Keep them behind the local diagnostic boundary.
            throw new Error("Could not connect to the configured SMB share.");
        }
        const root = out.trim().replace(/\/+$/, "");
        if (!root.startsWith("/")) throw new Error("The SMB mount returned an invalid destination.");
        return root;
    }

    async #unmount(mountPoint: string, force: boolean): Promise<void> {
        try {
            await this.#io.exec(
                "/usr/sbin/diskutil",
                force ? ["unmount", "force", mountPoint] : ["unmount", mountPoint]
            );
        } catch {
            // Best-effort: a busy volume (Finder window open) is not a backup failure.
        }
    }
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

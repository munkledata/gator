import { spawn } from "node:child_process";
import {
    GATOR_KEYCHAIN_PROBE_ACCOUNT,
    GATOR_KEYCHAIN_SERVICE,
    GATOR_LEGACY_KEYCHAIN_READ_ONLY_SERVICE
} from "@bluebubbles/admin-contract";
import { minimalChildProcessEnv } from "../../core/childProcessEnv";

/**
 * A place to keep long-lived secrets encrypted at rest, OUT of the plaintext config DB
 * (audit F18). The production implementation is {@link MacKeychainSecretStore} (the macOS
 * login Keychain); {@link InMemorySecretStore} backs the unit tests and any non-macOS host.
 *
 * Values are opaque strings. Callers that hold non-string secrets (e.g. the FCM
 * service-account object) serialize to a string before `set` and parse after `get`.
 */
export interface SecretStore {
    /** The stored secret for `account`, or null if absent. */
    get(account: string): Promise<string | null>;
    /** Store (or replace) the secret for `account`. */
    set(account: string, secret: string): Promise<void>;
    /** Remove the secret for `account` (no-op if absent). */
    delete(account: string): Promise<void>;
    /** Whether this store is usable on this host right now (platform + reachable backend). */
    available(): Promise<boolean>;
}

/** Read-only compatibility input. Its deliberately narrow shape cannot mutate another app's items. */
export interface ReadOnlySecretStore {
    /** The stored secret for `account`, or null if absent. */
    get(account: string): Promise<string | null>;
}

/** Hard cap on any `security` call. A locked keychain or first-access ACL dialog can make the
 *  CLI block indefinitely; since the store is built on the awaited boot path, we must never hang. */
const SECURITY_TIMEOUT_MS = 5000;
const SECURITY_CLI_PATH = "/usr/bin/security";

/**
 * `getpass(3)`'s `_PASSWORD_LEN`: the CLI reads at most this many characters of the value and
 * DISCARDS the rest (and the newline) without an error. See {@link MacKeychainSecretStore}.
 */
const MAX_B64_CHARS = 128;

/** Largest raw secret that survives the base64 (4/3) expansion within {@link MAX_B64_CHARS}. */
export const MAX_SECRET_BYTES = 96;
const SECURITY_STDOUT_MAX_BYTES = MAX_B64_CHARS + 1;
// Mutation commands can print an item description even though callers do not consume it.
// `delete-generic-password` emits hundreds of bytes for even a small synthetic item, so it must
// not inherit the deliberately tiny read-result limit above.
const SECURITY_MUTATION_STDOUT_MAX_BYTES = 8 * 1024;
const SECURITY_STDERR_MAX_BYTES = 8 * 1024;
const OUTPUT_LIMIT_ERROR = "security: output exceeded limit";

/** Decode only the exact padded base64 form written by this store; Node otherwise accepts junk. */
function decodeCanonicalStoredSecret(encoded: string): string | null {
    try {
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded) return null;
        const value = bytes.toString("utf8");
        // Reject invalid UTF-8 that Buffer would silently replace with U+FFFD.
        if (Buffer.from(value, "utf8").toString("base64") !== encoded) return null;
        return value;
    } catch {
        return null;
    }
}

/** Spawn `/usr/bin/security` with no shell or controlling TTY; optionally feed `stdin`. */
function runSecurity(
    args: string[],
    stdin?: string,
    stdoutMaxBytes: number = SECURITY_STDOUT_MAX_BYTES
): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise(resolve => {
        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        const done = (r: { code: number; stdout: string; stderr: string }): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(r);
        };
        let child;
        try {
            child = spawn(SECURITY_CLI_PATH, args, {
                stdio: ["pipe", "pipe", "pipe"],
                env: minimalChildProcessEnv(),
                // `security ... -w` uses getpass(3), which opens the controlling terminal when one
                // exists and ignores our pipe. A new session has no controlling TTY, so the secret
                // is read from stdin in Terminal/dev runs exactly as it is in headless production.
                detached: true
            });
        } catch (e) {
            resolve({ code: -1, stdout: "", stderr: String(e) });
            return;
        }
        // If `security` blocks (locked keychain / interactive ACL prompt), kill it so availability
        // fails promptly instead of hanging startup. VaultedConfigStore then preserves any existing
        // plaintext but rejects changed/new credential writes until secure storage returns.
        const timer = setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                /* already exited */
            }
            done({ code: -1, stdout, stderr: stderr || "security: timed out" });
        }, SECURITY_TIMEOUT_MS);
        const failChild = (message: string): void => {
            if (settled) return;
            done({ code: -1, stdout: "", stderr: message });
            try {
                child.kill("SIGKILL");
            } catch {
                // The fixed failure already owns settlement; process cleanup is best-effort.
            }
        };
        const appendOutput = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
            if (settled) return;
            const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
            const currentBytes = stream === "stdout" ? stdoutBytes : stderrBytes;
            const maximumBytes = stream === "stdout" ? stdoutMaxBytes : SECURITY_STDERR_MAX_BYTES;
            if (bytes > maximumBytes - currentBytes) {
                failChild(OUTPUT_LIMIT_ERROR);
                return;
            }
            if (stream === "stdout") {
                stdoutBytes += bytes;
                stdout += chunk.toString();
            } else {
                stderrBytes += bytes;
                stderr += chunk.toString();
            }
        };
        child.stdout.on("data", d => appendOutput("stdout", d));
        child.stderr.on("data", d => appendOutput("stderr", d));
        child.on("error", e => done({ code: -1, stdout, stderr: stderr || String(e) }));
        child.on("close", code => done({ code: code ?? -1, stdout, stderr }));
        const failStdin = (): void => {
            failChild("security: input failed");
        };
        // An early CLI exit can break the pipe while a secret is being written. Observe the stream
        // for its full lifetime so EPIPE cannot escape to the daemon's fatal process handler.
        child.stdin.on("error", failStdin);
        // The secret (when present) travels on STDIN, never argv — so it is not visible in
        // `ps`/the process table. `add-generic-password -w` (no value) prompts twice
        // ("enter" + "retype"), so the value is written twice.
        try {
            if (stdin !== undefined) child.stdin.write(stdin);
            child.stdin.end();
        } catch {
            failStdin();
        }
    });
}

/**
 * macOS login-Keychain secret store, driven by the `security(1)` CLI.
 *
 * Why the CLI and not a native binding: every access (read and write) goes through the
 * SAME `/usr/bin/security` binary, so the per-application keychain ACL stays consistent and
 * reads are non-interactive while the login keychain is unlocked — whereas a native binding
 * would make the *accessing app* the daemon binary, which re-signing/updating could turn into
 * an auth prompt. It also needs no native module to build/rebuild for Electron, and it works
 * from the headless `bbd` daemon process (which has no Electron `safeStorage`).
 *
 * Secrets are base64-encoded before storage so arbitrary bytes (PEM newlines, JSON) round-trip
 * cleanly through the CLI's newline-delimited `-w` output.
 *
 * HARD SIZE CEILING — {@link MAX_SECRET_BYTES}. `security` reads the `-w` value with `getpass(3)`,
 * which caps at `_PASSWORD_LEN` (128) and, quoting `man 3 getpass`, "Any additional characters and
 * the terminating newline character are discarded." It then exits **0**, because the two prompts
 * ("enter" + "retype") each read the same truncated 128 chars of their own line and therefore
 * match. So an oversized write reports SUCCESS while storing a silently truncated prefix. Since we
 * base64 first (4/3 expansion), the real ceiling is 96 raw bytes. Anything larger must not come
 * here at all — see `secretEnvelope.ts`, which keeps a small key here and the ciphertext elsewhere.
 */
export class MacKeychainSecretStore implements SecretStore {
    readonly #service: string;

    constructor(service: string = GATOR_KEYCHAIN_SERVICE) {
        this.#service = service;
    }

    async available(): Promise<boolean> {
        if (process.platform !== "darwin") return false;
        // Prove the keychain is actually USABLE (unlocked + readable), not merely present:
        // `list-keychains` exits 0 even on a LOCKED or pre-login login keychain, which would then
        // fail every real get() and silently drop credentials. Round-trip a sentinel instead; the
        // 5s spawn timeout means a locked keychain returns false rather than hanging boot.
        //
        // The sentinel is exactly MAX_SECRET_BYTES — the largest value this store PROMISES to
        // handle — not the 2-byte "ok" it used to be. A tiny probe can never exercise the
        // getpass(3) ceiling, so `available()` reported healthy on a host where every large write
        // was being silently truncated. Probing at the boundary makes the answer mean something.
        // (Probing ABOVE the boundary would be wrong: set() now rejects that by contract, so it
        // would report the store unusable and send every secret to plaintext.)
        const probe = GATOR_KEYCHAIN_PROBE_ACCOUNT;
        const sentinel = "b".repeat(MAX_SECRET_BYTES);
        try {
            await this.set(probe, sentinel);
            const v = await this.get(probe);
            await this.delete(probe);
            return v === sentinel;
        } catch {
            return false;
        }
    }

    async get(account: string): Promise<string | null> {
        const r = await runSecurity(["find-generic-password", "-w", "-s", this.#service, "-a", account]);
        if (r.code === 44) return null; // errSecItemNotFound
        if (r.code !== 0) throw new Error(`keychain get failed (${r.code}): ${r.stderr.trim()}`);
        // `-w` prints the stored value followed by exactly one trailing newline.
        const b64 = r.stdout.replace(/\n$/, "");
        const value = decodeCanonicalStoredSecret(b64);
        if (value === null) throw new Error("keychain item encoding is invalid");
        return value;
    }

    async set(account: string, secret: string): Promise<void> {
        const b64 = Buffer.from(secret, "utf8").toString("base64");
        // Refuse rather than let `security` truncate to 128 base64 chars and report success (see
        // the class doc). Without this the caller's readback check is the ONLY thing standing
        // between a too-large secret and silent corruption — and if the truncated prefix happens
        // to be exactly MAX_SECRET_BYTES it round-trips cleanly and the check passes too.
        if (b64.length > MAX_B64_CHARS) {
            throw new Error(
                `secret too large for the macOS keychain CLI: ${secret.length} bytes ` +
                    `(${b64.length} base64 chars) exceeds the getpass(3) limit of ${MAX_B64_CHARS} ` +
                    `chars / ${MAX_SECRET_BYTES} bytes. Store large secrets with secretEnvelope instead.`
            );
        }
        // `-U` updates in place if the item already exists. Value fed twice via stdin
        // (enter + retype), so it never appears in argv/`ps`.
        const r = await runSecurity(
            ["add-generic-password", "-U", "-s", this.#service, "-a", account, "-w"],
            `${b64}\n${b64}\n`
        );
        if (r.code !== 0) throw new Error(`keychain set failed (${r.code}): ${r.stderr.trim()}`);
    }

    async delete(account: string): Promise<void> {
        const r = await runSecurity(
            ["delete-generic-password", "-s", this.#service, "-a", account],
            undefined,
            SECURITY_MUTATION_STDOUT_MAX_BYTES
        );
        if (r.code !== 0 && r.code !== 44) throw new Error(`keychain delete failed (${r.code}): ${r.stderr.trim()}`);
    }
}

/**
 * Read-only view of the pre-namespace Keychain service. This class intentionally has no
 * `available`, `set`, or `delete`: even its health check must not create a probe in another app's
 * namespace.
 */
export class LegacyMacKeychainSecretReader implements ReadOnlySecretStore {
    readonly #service: string;

    constructor(service: string = GATOR_LEGACY_KEYCHAIN_READ_ONLY_SERVICE) {
        this.#service = service;
    }

    async get(account: string): Promise<string | null> {
        const r = await runSecurity(["find-generic-password", "-w", "-s", this.#service, "-a", account]);
        if (r.code === 44) return null;
        // Another app can own the compatibility item and store a larger/raw value. Treat that as
        // ineligible input rather than making the entire one-time Gator inventory retry forever.
        if (r.code === -1 && r.stderr === OUTPUT_LIMIT_ERROR) return null;
        if (r.code !== 0) throw new Error(`legacy keychain get failed (${r.code}): ${r.stderr.trim()}`);
        const b64 = r.stdout.replace(/\n$/, "");
        // The old Gator CLI path could truncate an oversized encoded value at exactly 128
        // characters and still report success. That boundary is indistinguishable from a genuine
        // 96-byte value, so compatibility import skips it and lets the owner re-enter the secret.
        if (b64.length === MAX_B64_CHARS) return null;
        return decodeCanonicalStoredSecret(b64);
    }
}

/** In-memory secret store for tests and non-macOS/headless hosts. */
export class InMemorySecretStore implements SecretStore {
    readonly #map = new Map<string, string>();
    #available: boolean;

    constructor(available = true) {
        this.#available = available;
    }

    setAvailable(v: boolean): void {
        this.#available = v;
    }

    async available(): Promise<boolean> {
        return this.#available;
    }

    async get(account: string): Promise<string | null> {
        return this.#map.has(account) ? (this.#map.get(account) as string) : null;
    }

    async set(account: string, secret: string): Promise<void> {
        this.#map.set(account, secret);
    }

    async delete(account: string): Promise<void> {
        this.#map.delete(account);
    }
}

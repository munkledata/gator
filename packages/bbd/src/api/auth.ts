import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { isDeviceCredentialToken, type DeviceCredentialScope } from "@bluebubbles/admin-contract";
import type {
    AuthPrincipal,
    DeviceAuthPrincipal,
    DeviceCredentialAuthority,
    DevicePrincipalAuthorization
} from "./authPrincipal";
import type { SharedPasswordVerification } from "./sharedPasswordAuthority";

/** Network-boundary header carrying the non-admin Electron renderer session. */
export const UI_SESSION_HEADER = "x-bbd-ui-session";

/** Exact loopback-address check for boundaries that must use the raw transport peer. */
export function isLoopbackAddress(ip: string | undefined): boolean {
    if (!ip) return false;
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/**
 * Constant-time string comparison.
 *
 * The legacy server compares the password with a plain `===`, which leaks length
 * and prefix via timing. This compares in time independent of where the mismatch
 * is (and handles unequal lengths without an early-out).
 */
export function safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length) {
        // Keep the work roughly constant and still return false.
        timingSafeEqual(ab, ab);
        return false;
    }
    return timingSafeEqual(ab, bb);
}

/**
 * Whether a request came through Electron main's privileged local-admin channel.
 *
 * Trust is **never** inferred from source IP: a same-host reverse proxy can make a remote client
 * appear loopback. Electron main owns this stronger per-boot secret and presents it only while
 * servicing a closed, sender-validated privileged IPC allowlist. Renderer JavaScript receives
 * neither this secret nor the server password; its separate network-injected UI session is always
 * non-admin.
 */
export function isTrustedLocal(presented: string | undefined, localToken: string | undefined): boolean {
    if (!localToken || !presented) return false;
    return safeEqual(presented, localToken);
}

/** Compare a network-injected renderer session without giving it any local-admin meaning. */
export function isUiSession(presented: string | undefined, uiSessionToken: string | undefined): boolean {
    if (!uiSessionToken || !presented) return false;
    return safeEqual(presented, uiSessionToken);
}

interface FailureEntry {
    count: number;
    lockedUntil: number;
    /** Last time this key saw a failure — drives forgiveness/pruning of sub-threshold entries. */
    seenAt: number;
}

const RATE_LIMIT_KEY_MAX_BYTES = 128;
const XFF_MAX_BYTES = 4_096;
const XFF_MAX_HOPS = 32;
const IP_TEXT_MAX_LENGTH = 64;

/**
 * Failure-count lockout limiter, keyed by an identifier (e.g. client IP). The
 * legacy auth path has no brute-force protection at all.
 *
 * Memory safety (audit F27): a naive map grows unboundedly because sub-threshold
 * entries (a single bad attempt that never reaches the lockout count) are never
 * removed — a stream of unique IPs would leak. We forgive a key once `lockoutMs`
 * has elapsed since its last failure (whether or not it ever locked), and prune
 * expired entries before admitting a new tracked key at the fixed map cap. Active
 * entries are never evicted: every identity beyond the cap shares one additional
 * overflow record, so memory stays bounded without reopening an active lockout.
 */
export class RateLimiter {
    readonly #entries = new Map<string, FailureEntry>();
    readonly #maxFailures: number;
    readonly #lockoutMs: number;
    readonly #now: () => number;
    readonly #maxEntries: number;
    /** Every new identity beyond the fixed map cap shares this one fail-closed record. */
    #overflow: FailureEntry | undefined;
    /** Last finite wall-clock observation, used only to recover bounded windows after rollback. */
    #lastObservedNow: number | undefined;

    constructor(maxFailures = 10, lockoutMs = 60_000, now: () => number = () => Date.now(), maxEntries = 10_000) {
        if (!Number.isSafeInteger(maxFailures) || maxFailures <= 0) {
            throw new RangeError("maxFailures must be a positive safe integer");
        }
        if (!Number.isSafeInteger(lockoutMs) || lockoutMs <= 0) {
            throw new RangeError("lockoutMs must be a positive safe integer");
        }
        if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
            throw new RangeError("maxEntries must be a positive safe integer");
        }
        this.#maxFailures = maxFailures;
        this.#lockoutMs = lockoutMs;
        this.#now = now;
        this.#maxEntries = maxEntries;
    }

    /** Whether this entry has been idle long enough to forgive (and drop). */
    #expired(entry: FailureEntry, now: number): boolean {
        // A locked key stays until its lockout ends; an unlocked key is forgiven once
        // `lockoutMs` passes with no further failures. `seenAt + lockoutMs` covers both.
        return now >= entry.lockedUntil && now >= entry.seenAt + this.#lockoutMs;
    }

    isLocked(key: string): boolean {
        const now = this.#observeNow();
        const boundedKey = this.#boundedKey(key);
        if (boundedKey !== undefined) {
            const entry = this.#entries.get(boundedKey);
            if (entry) {
                if (this.#expired(entry, now)) {
                    // Lockout/forgiveness window elapsed — forget the key entirely (prevents the
                    // map from accumulating stale sub-threshold entries forever).
                    this.#entries.delete(boundedKey);
                } else {
                    return entry.count >= this.#maxFailures;
                }
            }
        }

        // An oversized/untracked identity belongs to the shared overflow record. Once that record
        // locks, rotating source strings cannot reopen the password oracle before expiry.
        const overflow = this.#activeOverflow(now);
        return overflow !== undefined && overflow.count >= this.#maxFailures;
    }

    recordFailure(key: string): void {
        const now = this.#observeNow();
        const boundedKey = this.#boundedKey(key);
        if (boundedKey !== undefined) {
            const existing = this.#entries.get(boundedKey);
            if (existing && !this.#expired(existing, now)) {
                this.#increment(existing, now);
                return;
            }
            if (existing) this.#entries.delete(boundedKey);
        }

        // Once overflow exists, every untracked identity keeps sharing it for the complete window.
        // Letting a newly freed map slot escape that bucket would grant fresh guesses mid-flood.
        const overflow = this.#activeOverflow(now);
        if (overflow) {
            this.#increment(overflow, now);
            return;
        }

        if (boundedKey !== undefined) {
            if (this.#entries.size >= this.#maxEntries) this.#pruneExpired(now);
            if (this.#entries.size < this.#maxEntries) {
                const entry = { count: 0, lockedUntil: 0, seenAt: now };
                this.#increment(entry, now);
                this.#entries.set(boundedKey, entry);
                return;
            }
        }

        const entry = { count: 0, lockedUntil: 0, seenAt: now };
        this.#increment(entry, now);
        this.#overflow = entry;
    }

    reset(key: string): void {
        const boundedKey = this.#boundedKey(key);
        if (boundedKey !== undefined) this.#entries.delete(boundedKey);
    }

    #boundedKey(key: string): string | undefined {
        if (key.length === 0 || key.length > RATE_LIMIT_KEY_MAX_BYTES) return undefined;
        return Buffer.byteLength(key, "utf8") <= RATE_LIMIT_KEY_MAX_BYTES ? key : undefined;
    }

    #increment(entry: FailureEntry, now: number): void {
        entry.count += 1;
        entry.seenAt = now;
        if (entry.count >= this.#maxFailures) entry.lockedUntil = now + this.#lockoutMs;
    }

    #observeNow(): number {
        const now = this.#now();
        if (!Number.isFinite(now)) return now;
        const previous = this.#lastObservedNow;
        if (previous !== undefined && now < previous) this.#rebaseAfterRollback(now, previous);
        this.#lastObservedNow = now;
        return now;
    }

    #rebaseAfterRollback(now: number, previous: number): void {
        for (const [key, entry] of this.#entries) {
            if (this.#expired(entry, previous)) {
                this.#entries.delete(key);
                continue;
            }
            this.#rebaseEntry(entry, now);
        }
        if (this.#overflow) {
            if (this.#expired(this.#overflow, previous)) this.#overflow = undefined;
            else this.#rebaseEntry(this.#overflow, now);
        }
    }

    #rebaseEntry(entry: FailureEntry, now: number): void {
        entry.seenAt = now;
        entry.lockedUntil = entry.count >= this.#maxFailures ? now + this.#lockoutMs : 0;
    }

    #activeOverflow(now: number): FailureEntry | undefined {
        if (this.#overflow && this.#expired(this.#overflow, now)) this.#overflow = undefined;
        return this.#overflow;
    }

    /** Free only expired records; an active lockout is never sacrificed to enforce the cap. */
    #pruneExpired(now: number): void {
        for (const [key, entry] of this.#entries) {
            if (this.#expired(entry, now)) this.#entries.delete(key);
        }
    }
}

/** The outcome of a rate-limited password check. */
export type PasswordAuthResult = "ok" | "unauthorized" | "locked";

export type ApiCredentialAuthResult =
    | { result: "ok"; principal: Extract<AuthPrincipal, { kind: "shared-password" | "device" }> }
    | { result: "unauthorized" | "locked" | "unavailable" };

/**
 * The single shared password-auth + lockout decision, so EVERY password surface enforces the
 * same brute-force protection (audit F8) — previously only {@link executeOperation} consulted
 * the limiter, leaving the attachment-download route and the Socket.IO handshake as
 * unthrottled password oracles. Credential-less traffic is rejected without consulting or
 * mutating the password-guess budget; otherwise the decision order is:
 *   1. `locked` (limiter says too many recent failures for this key) — caller returns 403 /
 *      rejects the connection;
 *   2. verify the presented password constant-time; on mismatch
 *      `recordFailure(key)` -> `unauthorized`;
 *   3. on success `reset(key)` -> `ok`.
 * An empty configured password never authenticates (matches executeOperation).
 */
export function checkPasswordAuth(
    presented: string | undefined,
    password: string,
    key: string,
    rateLimiter?: RateLimiter
): PasswordAuthResult {
    // Anonymous probes must not consume guesses or turn ordinary unauthenticated traffic into a
    // lockout attack. An explicitly presented empty string is different and is checked below.
    if (presented === undefined) return "unauthorized";
    if (rateLimiter?.isLocked(key)) return "locked";
    const authed = password.length > 0 && safeEqual(presented, password);
    if (!authed) {
        rateLimiter?.recordFailure(key);
        return "unauthorized";
    }
    rateLimiter?.reset(key);
    return "ok";
}

/**
 * Check a request's credential. Device bearers, valid or revoked, are checked before the
 * shared-password limiter, so password guesses from the same network address can never lock a
 * valid device out. Device sign-in also neither spends nor clears that address's shared-password
 * guess budget, so a lost phone's revoked bearer cannot be used to unlock password guessing. The
 * exact device-token namespace is reserved: an unknown or revoked device bearer fails closed instead
 * of falling through to shared-password authority. Other values retain the legacy password path.
 */
export function checkApiCredential(
    presented: string | undefined,
    password: string,
    key: string,
    rateLimiter?: RateLimiter,
    deviceCredentials?: DeviceCredentialAuthority,
    allowRevokedSelfRevocation = false
): ApiCredentialAuthResult {
    const device = deviceCredentials?.authenticate(presented);
    if (device) {
        return { result: "ok", principal: { kind: "device", ...device } };
    }
    if (allowRevokedSelfRevocation) {
        const revokedDevice = deviceCredentials?.authenticateForSelfRevocation?.(presented);
        if (revokedDevice) {
            return {
                result: "ok",
                principal: { kind: "device", ...revokedDevice, revocationOnly: true }
            };
        }
    }
    if (isDeviceCredentialToken(presented)) return { result: "unauthorized" };
    const passwordResult = checkPasswordAuth(presented, password, key, rateLimiter);
    return passwordResult === "ok"
        ? { result: "ok", principal: { kind: "shared-password" } }
        : { result: passwordResult };
}

/**
 * Async production variant of {@link checkApiCredential}. Device credentials remain the fast,
 * first-priority authority. Shared-password candidates use the versioned slow verifier when one
 * is configured; the plaintext comparison remains only as the explicit runtime/test fallback.
 */
export async function checkApiCredentialAsync(
    presented: string | undefined,
    password: string,
    key: string,
    rateLimiter?: RateLimiter,
    deviceCredentials?: DeviceCredentialAuthority,
    allowRevokedSelfRevocation = false,
    verifySharedPassword?: (presented: string | undefined) => Promise<SharedPasswordVerification>
): Promise<ApiCredentialAuthResult> {
    const device = deviceCredentials?.authenticate(presented);
    if (device) {
        return { result: "ok", principal: { kind: "device", ...device } };
    }
    if (allowRevokedSelfRevocation) {
        const revokedDevice = deviceCredentials?.authenticateForSelfRevocation?.(presented);
        if (revokedDevice) {
            return {
                result: "ok",
                principal: { kind: "device", ...revokedDevice, revocationOnly: true }
            };
        }
    }
    if (isDeviceCredentialToken(presented)) return { result: "unauthorized" };
    if (!verifySharedPassword) {
        const passwordResult = checkPasswordAuth(presented, password, key, rateLimiter);
        return passwordResult === "ok"
            ? { result: "ok", principal: { kind: "shared-password" } }
            : { result: passwordResult };
    }

    // Anonymous probes do not spend the password-guess budget. An explicitly presented empty
    // string is a real failed attempt and follows the normal limiter path.
    if (presented === undefined) return { result: "unauthorized" };
    if (rateLimiter?.isLocked(key)) return { result: "locked" };
    const verification = await verifySharedPassword(presented);
    if (verification === "ok") {
        rateLimiter?.reset(key);
        return { result: "ok", principal: { kind: "shared-password" } };
    }
    // `busy` means another candidate's slow derivation is still running: this caller's password was
    // never checked, so it is neither a failure nor a success. Report it as temporarily unavailable
    // without charging this caller's guess budget; the caller whose derivation is in flight already
    // paid for it under its own key, and a retry a moment later is checked normally.
    if (verification === "busy") return { result: "unavailable" };
    rateLimiter?.recordFailure(key);
    return { result: "unauthorized" };
}

/** Absence of an operation scope is a deliberate denial, not a wildcard. */
export function authorizeDevicePrincipal(
    principal: DeviceAuthPrincipal,
    requiredScopes: readonly DeviceCredentialScope[] | undefined,
    authority: DeviceCredentialAuthority | undefined,
    allowRevokedSelfRevocation = false
): DevicePrincipalAuthorization {
    if (!authority) return "unauthorized";
    if (principal.revocationOnly) {
        if (!allowRevokedSelfRevocation) return "unauthorized";
        return authority.authorizeForSelfRevocation?.(principal).result ?? "unauthorized";
    }
    if (!requiredScopes || requiredScopes.length === 0) return "insufficient_scope";
    return authority.authorize(principal, requiredScopes).result;
}

/** Normalize an IP to one stable limiter identity, including mapped IPv4 and IPv6 aliases. */
function normalizeIp(ip: string | undefined): string {
    if (!ip) return "";
    let s = ip.trim().toLowerCase();
    if (s.length === 0 || s.length > IP_TEXT_MAX_LENGTH) return "";
    const pct = s.indexOf("%");
    if (pct !== -1) s = s.slice(0, pct); // drop "%en0" zone id
    const family = isIP(s);
    if (family === 0) return "";
    if (family === 4) return s;

    // WHATWG URL parsing gives one stable compressed spelling for every valid IPv6 address.
    // Without this, equivalent expanded/compressed strings consume independent limiter keys.
    let canonical: string;
    try {
        const hostname = new URL(`http://[${s}]/`).hostname;
        if (!hostname.startsWith("[") || !hostname.endsWith("]")) return "";
        canonical = hostname.slice(1, -1);
    } catch {
        return "";
    }

    // Node canonicalizes IPv4-mapped IPv6 to hexadecimal (for example,
    // ::ffff:203.0.113.9 -> ::ffff:cb00:7109). Collapse it to the same IPv4 key.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
    if (mapped) {
        const highText = mapped[1];
        const lowText = mapped[2];
        if (!highText || !lowText) return canonical;
        const high = Number.parseInt(highText, 16);
        const low = Number.parseInt(lowText, 16);
        return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
    }
    return canonical;
}

export function isLoopbackIp(ip: string): boolean {
    return ip === "::1" || ip.startsWith("127.");
}

/**
 * The client IP to key the brute-force limiter on, while remaining compatible with a loopback
 * reverse proxy (Caddy / the zrok tunnel) that fronts the daemon on 127.0.0.1.
 *
 * The daemon sits behind a same-host proxy, so the TCP peer is ALWAYS loopback for every remote
 * client. Keying the limiter on that peer collapses all remote traffic into ONE bucket — a single
 * attacker's failed passwords then lock out EVERY legitimate client, and distinct attackers can't
 * be told apart (audit S3). Instead key on the client IP the proxy records in `X-Forwarded-For`.
 *
 * Compatibility model: XFF is honored only when the immediate peer is loopback, where the reviewed
 * deployment normally has a local proxy append the real client address. Loopback alone does not
 * authenticate that proxy: another same-user local process could supply XFF. Bounded, strict parsing
 * and the limiter's shared overflow record contain source-key rotation, while a direct non-loopback
 * peer is always used as-is and its XFF is ignored.
 *
 * Deliberately NOT Fastify `trustProxy`, which would rewrite `request.ip` globally and break the
 * `isLoopback(request.ip)` auth guards (the OAuth/Firebase callbacks are loopback-only). This yields
 * a rate-limit key ONLY; `request.ip` stays the raw peer.
 */
export function clientIpForRateLimit(peer: string | undefined, xff: string | string[] | undefined): string {
    const p = normalizeIp(peer);
    if (!p) return "global";
    if (!isLoopbackIp(p)) return p; // direct connection — the peer IS the client; ignore XFF.
    // Some adapters may expose repeated XFF fields as an array (Node's HTTP parser normally joins
    // them). Never concatenate an array into an attacker-selected identity; a correct proxy supplies
    // one bounded field. This is defensive handling, not proof that raw duplicate lines are rejected.
    if (Array.isArray(xff)) return p;
    const header = xff;
    if (header) {
        if (Buffer.byteLength(header, "utf8") > XFF_MAX_BYTES) return p;
        const rawParts = header.split(",");
        if (rawParts.length > XFF_MAX_HOPS) return p;
        const parts = rawParts.map(part => normalizeIp(part));
        // One malformed/empty hop makes the chain untrustworthy; skipping it could change which
        // value is considered the proxy-appended client address.
        if (parts.some(part => part.length === 0)) return p;
        for (let i = parts.length - 1; i >= 0; i--) {
            const candidate = parts[i];
            if (candidate && !isLoopbackIp(candidate)) return candidate; // client the proxy saw
        }
    }
    return p; // genuine local request (no proxy hop) — key on loopback.
}

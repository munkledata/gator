import { parseRcsAttachmentGuid, parseRcsChatGuid, RCS_ATTACHMENT_GUID_MAX_LENGTH } from "../rcs/rcsProviderIdentity";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** A download grant is deliberately short-lived and never survives a daemon restart. */
export const DOWNLOAD_GRANT_TTL_SECONDS = 120;
export const DOWNLOAD_GRANT_QUERY_PARAMETER = "downloadGrant";
export const DOWNLOAD_GRANT_MINT_PATH = "/api/v1/download-grants";

export const DOWNLOAD_GRANT_TARGETS = {
    "attachment-download": {
        routePattern: "/api/v1/attachment/:guid/download",
        parameterName: "guid"
    },
    "attachment-metadata": {
        routePattern: "/api/v1/attachment/:guid/metadata",
        parameterName: "guid"
    },
    "rcs-attachment-download": {
        routePattern: "/api/v1/rcs/attachment/:mediaID/download",
        parameterName: "mediaID"
    },
    "contact-avatar": {
        routePattern: "/api/v1/contact/:id/avatar",
        parameterName: "id"
    },
    "chat-background": {
        routePattern: "/api/v1/chat/:guid/background",
        parameterName: "guid"
    }
} as const;

export type DownloadGrantTarget = keyof typeof DOWNLOAD_GRANT_TARGETS;
type DownloadGrantRoute = (typeof DOWNLOAD_GRANT_TARGETS)[DownloadGrantTarget];

export interface IssuedDownloadGrant {
    /** Same-origin relative URL. It never contains the reusable server password. */
    url: string;
    /** Unix epoch milliseconds, convenient for clients deciding when to mint a replacement. */
    expiresAt: number;
}

export interface DownloadGrantRequest {
    method: string;
    routePattern?: string;
    params?: unknown;
    query?: unknown;
}

export type DownloadGrantVerification = "absent" | "valid" | "invalid";

export interface DownloadGrantServiceOptions {
    /** Test-only deterministic key. Production intentionally generates a fresh key in memory. */
    key?: Uint8Array;
    /** Defer key creation to supervised `start()`; other callers remain active by default. */
    initiallyActive?: boolean;
    now?: () => number;
    ttlSeconds?: number;
}

const VERSION = "1";
const TOKEN_PATTERN = /^1\.([1-9][0-9]{0,10})\.([A-Za-z0-9_-]{43})$/;
const LEGACY_AUTH_QUERY_PARAMETERS = ["password", "guid", "token"] as const;
const INACTIVE_ERROR_MESSAGE = "Download grant service is inactive.";
// Keeps the percent-encoded relative URL comfortably inside the operation's 8 KiB output bound,
// even when every UTF-8 byte needs `%XX` escaping.
const MAX_RESOURCE_ID_BYTES = 1_024;

const TARGET_BY_ROUTE = new Map<string, [DownloadGrantTarget, DownloadGrantRoute]>(
    Object.entries(DOWNLOAD_GRANT_TARGETS).map(([target, route]) => [
        route.routePattern,
        [target as DownloadGrantTarget, route]
    ])
);

/**
 * Mint and verify narrowly-scoped HMAC URLs for media elements that cannot attach a Bearer header.
 * The signing key exists only in this process, is independent of the shared password, and can be
 * rotated immediately when that password changes.
 */
export class DownloadGrantService {
    #key: Buffer | undefined;
    readonly #now: () => number;
    readonly #ttlSeconds: number;

    constructor(options: DownloadGrantServiceOptions = {}) {
        this.#now = options.now ?? (() => Date.now());
        this.#ttlSeconds = options.ttlSeconds ?? DOWNLOAD_GRANT_TTL_SECONDS;
        if (!Number.isSafeInteger(this.#ttlSeconds) || this.#ttlSeconds < 1 || this.#ttlSeconds > 300) {
            throw new Error("download grant TTL must be an integer between 1 and 300 seconds");
        }
        if (options.initiallyActive === false && options.key !== undefined) {
            throw new Error("an inactive download grant service cannot retain an initial key");
        }
        if (options.initiallyActive === false) {
            this.#key = undefined;
        } else {
            this.#key = options.key === undefined ? randomBytes(32) : validatedKey(options.key);
        }
    }

    issue(target: DownloadGrantTarget, resourceId: string): IssuedDownloadGrant {
        const key = this.#key;
        if (!key) throw new Error(INACTIVE_ERROR_MESSAGE);
        const route = DOWNLOAD_GRANT_TARGETS[target];
        if (!route) throw new Error("invalid download grant target");
        if (!isValidDownloadGrantResourceId(resourceId)) throw new Error("invalid download grant resource id");
        const nowSeconds = Math.floor(this.#now() / 1_000);
        const expiresSeconds = nowSeconds + this.#ttlSeconds;
        const signature = this.#sign(key, target, route.routePattern, resourceId, expiresSeconds);
        const token = `${VERSION}.${expiresSeconds}.${signature}`;
        const pathname = route.routePattern.replace(`:${route.parameterName}`, encodeURIComponent(resourceId));
        return {
            url: `${pathname}?${DOWNLOAD_GRANT_QUERY_PARAMETER}=${token}`,
            expiresAt: expiresSeconds * 1_000
        };
    }

    verifyRequest(request: DownloadGrantRequest): DownloadGrantVerification {
        const query = objectRecord(request.query);
        if (!query || !Object.hasOwn(query, DOWNLOAD_GRANT_QUERY_PARAMETER)) return "absent";
        const key = this.#key;
        if (!key) return "invalid";
        if (LEGACY_AUTH_QUERY_PARAMETERS.some(name => Object.hasOwn(query, name))) return "invalid";
        if (request.method.toUpperCase() !== "GET" && request.method.toUpperCase() !== "HEAD") return "invalid";

        const routeEntry = request.routePattern ? TARGET_BY_ROUTE.get(request.routePattern) : undefined;
        if (!routeEntry) return "invalid";
        const [target, route] = routeEntry;
        const params = objectRecord(request.params);
        const resourceId = params?.[route.parameterName];
        const token = query[DOWNLOAD_GRANT_QUERY_PARAMETER];
        if (typeof token !== "string" || typeof resourceId !== "string") return "invalid";
        if (!isValidDownloadGrantResourceId(resourceId) || token.length > 64) return "invalid";

        const match = TOKEN_PATTERN.exec(token);
        if (!match) return "invalid";
        const expiresSeconds = Number(match[1]);
        const nowSeconds = Math.floor(this.#now() / 1_000);
        if (
            !Number.isSafeInteger(expiresSeconds) ||
            expiresSeconds <= nowSeconds ||
            expiresSeconds > nowSeconds + this.#ttlSeconds
        ) {
            return "invalid";
        }

        const presented = decodeSignature(match[2]!);
        if (!presented) return "invalid";
        const expected = Buffer.from(
            this.#sign(key, target, route.routePattern, resourceId, expiresSeconds),
            "base64url"
        );
        return timingSafeEqual(presented, expected) ? "valid" : "invalid";
    }

    /** Passive lifecycle snapshot; never returns or inspects the signing-key bytes. */
    isActive(): boolean {
        return this.#key !== undefined;
    }

    /** Reopen issuance and verification after an orderly stop with fresh in-memory authority. */
    start(key?: Uint8Array): void {
        if (this.#key) return;
        this.#key = key === undefined ? randomBytes(32) : validatedKey(key);
    }

    /** Revoke every outstanding URL without retaining the old key bytes. */
    rotate(key?: Uint8Array): void {
        const replacement = key === undefined ? randomBytes(32) : validatedKey(key);
        const previous = this.#key;
        this.#key = replacement;
        previous?.fill(0);
    }

    /** Close admission and erase the exact key this instance owned. */
    stop(): void {
        const previous = this.#key;
        this.#key = undefined;
        previous?.fill(0);
    }

    /** Compatibility alias for older lifecycle wiring. */
    destroy(): void {
        this.stop();
    }

    #sign(
        key: Buffer,
        target: DownloadGrantTarget,
        routePattern: string,
        resourceId: string,
        expiresSeconds: number
    ): string {
        const encodedResource = Buffer.from(resourceId, "utf8").toString("base64url");
        const canonical = [
            "bbd-download-grant",
            VERSION,
            "GET",
            target,
            routePattern,
            encodedResource,
            expiresSeconds
        ].join("\n");
        return createHmac("sha256", key).update(canonical, "utf8").digest("base64url");
    }
}

export function isValidDownloadGrantResourceId(value: string): boolean {
    // Canonical RCS IDs are ASCII and leave ample room in the output URL for their full epoch
    // and owner pair. Keep the existing byte bound for arbitrary identifiers.
    if (value.length <= RCS_ATTACHMENT_GUID_MAX_LENGTH && (parseRcsAttachmentGuid(value) || parseRcsChatGuid(value)))
        return true;
    if (
        value.length === 0 ||
        value === "." ||
        value === ".." ||
        Buffer.byteLength(value, "utf8") > MAX_RESOURCE_ID_BYTES
    ) {
        return false;
    }
    // This deny-list intentionally matches control bytes before signing a caller-owned resource ID.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
    // encodeURIComponent rejects lone UTF-16 surrogate code units. Check them here so issuance is
    // a normal validation failure rather than an unexpected URIError.
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
            index += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return false;
        }
    }
    return true;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function validatedKey(key: Uint8Array): Buffer {
    if (key.byteLength !== 32) throw new Error("download grant key must contain exactly 32 bytes");
    return Buffer.from(key);
}

function decodeSignature(value: string): Buffer | undefined {
    try {
        const decoded = Buffer.from(value, "base64url");
        return decoded.byteLength === 32 && decoded.toString("base64url") === value ? decoded : undefined;
    } catch {
        return undefined;
    }
}

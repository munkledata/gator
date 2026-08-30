import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    discardOutboundResponse,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout,
    type OutboundResponseLike
} from "./outboundRequest";

/** Fetch shape used by the bounded response reader, injectable for tests. */
export type CfFetch = (
    url: string,
    init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
        redirect: "manual";
    }
) => Promise<OutboundResponseLike>;

type CloudflareDnsOperation = "zone_lookup" | "record_create" | "record_delete";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

function httpStatus(value: number): number {
    return Number.isInteger(value) && value >= 100 && value <= 999 ? value : 0;
}

function safeBoundaryCode(error: unknown): string {
    const outboundCode = safeOutboundErrorCode(error);
    if (outboundCode !== "NETWORK_ERROR") return outboundCode;
    const safeMetadata = formatSafeErrorMetadata(error);
    return /^code=([A-Z0-9_]+)(?:\s|$)/.exec(safeMetadata)?.[1] ?? outboundCode;
}

class CloudflareDnsError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code: string, status?: number) {
        super(message);
        this.name = "CloudflareDnsError";
        this.code = code === "TIMEOUT" ? "ETIMEDOUT" : code;
        if (status !== undefined) this.status = httpStatus(status);
    }
}

/** Nominal guard for the fixed, non-reflective errors emitted by this client. */
export function isReviewedCloudflareDnsError(error: unknown): error is Error {
    return error instanceof CloudflareDnsError;
}

type CloudflareResponse = Record<string, unknown>;

function asResponse(value: unknown): CloudflareResponse | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as CloudflareResponse;
}

function hasOwn(response: CloudflareResponse, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(response, key);
}

function providerErrorCode(data: CloudflareResponse): number | null {
    if (!hasOwn(data, "errors") || !Array.isArray(data["errors"])) return null;
    const firstError = asResponse(data["errors"][0]);
    if (!firstError || !hasOwn(firstError, "code")) return null;
    const code = firstError["code"];
    return typeof code === "number" && Number.isSafeInteger(code) && code >= 0 ? code : null;
}

function cloudflareError(
    operation: CloudflareDnsOperation,
    code: string,
    status?: number,
    providerCode?: number | null
): Error {
    const statusMetadata = status === undefined ? "" : `; status=${httpStatus(status)}`;
    const providerMetadata = providerCode === null || providerCode === undefined
        ? ""
        : `; provider_code=${providerCode}`;
    return new CloudflareDnsError(
        `Cloudflare DNS request failed; operation=${operation}${statusMetadata}; code=${code}${providerMetadata}`,
        code,
        status
    );
}

const CF_API = "https://api.cloudflare.com/client/v4";

/**
 * Manages the `_acme-challenge.<domain>` TXT record for the ACME dns-01 challenge via the
 * Cloudflare API — reusing the same token the DDNS feature already stores. dns-01 (rather
 * than http-01) means issuance works behind NAT with no inbound port 80, which is the
 * common home-server case for a Gator deployment.
 */
export class CloudflareDns01 {
    readonly #fetch: CfFetch;
    readonly #token: string;
    readonly #zone: string;
    readonly #logger?: Logger;
    readonly #requestTimeoutMs: number;
    readonly #maxResponseBytes: number;
    readonly #signal?: AbortSignal;
    readonly #ownedRecordIds = new Set<string>();
    readonly #cleanupInFlight = new Map<string, Promise<void>>();
    #zoneIdCache: string | null = null;

    constructor(opts: {
        token: string;
        zone: string;
        fetch?: CfFetch;
        logger?: Logger;
        requestTimeoutMs?: number;
        maxResponseBytes?: number;
        /** Lifecycle cancellation composed with each request's independent deadline. */
        signal?: AbortSignal;
    }) {
        this.#token = opts.token;
        this.#zone = opts.zone;
        this.#fetch = opts.fetch ?? globalThis.fetch;
        this.#logger = opts.logger?.child({ component: "cloudflare-dns01" });
        this.#requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        this.#signal = opts.signal;
    }

    /** Create the challenge TXT record; returns its record id for later cleanup. */
    async setChallenge(domain: string, value: string): Promise<string> {
        const zoneId = await this.#zoneId();
        const name = `_acme-challenge.${domain}`;
        const body = JSON.stringify({ type: "TXT", name, content: value, ttl: 60 });
        const data = await this.#cf(
            `/zones/${encodeURIComponent(zoneId)}/dns_records`,
            "record_create",
            { method: "POST", body }
        );
        const result = hasOwn(data, "result") ? asResponse(data["result"]) : null;
        const recordId = result && hasOwn(result, "id") ? result["id"] : undefined;
        if (typeof recordId !== "string" || !recordId) {
            throw cloudflareError("record_create", "INVALID_RESPONSE");
        }
        // Only IDs returned by a successful create on this instance are eligible for cleanup.
        // Pre-existing TXT records may belong to another ACME client or a concurrent issuance.
        this.#ownedRecordIds.add(recordId);
        this.#logger?.debug("cloudflare dns challenge record created");
        return recordId;
    }

    async removeChallenge(recordId: string): Promise<void> {
        const existing = this.#cleanupInFlight.get(recordId);
        if (existing) {
            await existing;
            return;
        }
        if (!this.#ownedRecordIds.has(recordId)) return;

        const cleanup = this.#removeOwnedChallenge(recordId);
        this.#cleanupInFlight.set(recordId, cleanup);
        try {
            await cleanup;
        } finally {
            if (this.#cleanupInFlight.get(recordId) === cleanup) {
                this.#cleanupInFlight.delete(recordId);
            }
        }
    }

    async #removeOwnedChallenge(recordId: string): Promise<void> {
        try {
            const zoneId = await this.#zoneId();
            await this.#cf(
                `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
                "record_delete",
                { method: "DELETE" }
            );
            this.#ownedRecordIds.delete(recordId);
        } catch (e) {
            this.#logger?.debug(
                `cloudflare dns challenge cleanup failed; ${formatSafeErrorMetadata(e)}`
            );
        }
    }

    async #zoneId(): Promise<string> {
        if (this.#zoneIdCache) return this.#zoneIdCache;
        const zone = this.#zone.trim();
        if (!zone) throw new Error("ACME dns-01 needs a Cloudflare zone");
        const data = await this.#cf(`/zones?name=${encodeURIComponent(zone)}`, "zone_lookup");
        if (!hasOwn(data, "result") || !Array.isArray(data["result"])) {
            throw cloudflareError("zone_lookup", "INVALID_RESPONSE");
        }
        if (data["result"].length === 0) {
            throw cloudflareError("zone_lookup", "ZONE_NOT_FOUND");
        }
        const firstZone = asResponse(data["result"][0]);
        const id = firstZone && hasOwn(firstZone, "id") ? firstZone["id"] : undefined;
        if (typeof id !== "string" || !id) throw cloudflareError("zone_lookup", "INVALID_RESPONSE");
        this.#zoneIdCache = id;
        return id;
    }

    async #cf(
        path: string,
        operation: CloudflareDnsOperation,
        init: { method?: string; body?: string } = {}
    ): Promise<CloudflareResponse> {
        let response: Awaited<ReturnType<CfFetch>>;
        let text: string;
        try {
            ({ response, text } = await withOutboundTimeout(
                this.#requestTimeoutMs,
                async signal => {
                    const res = await this.#fetch(`${CF_API}${path}`, {
                        method: init.method ?? "GET",
                        headers: {
                            Authorization: `Bearer ${this.#token}`,
                            "Content-Type": "application/json"
                        },
                        body: init.body,
                        signal,
                        redirect: "manual"
                    });
                    if (!res.ok) {
                        await discardOutboundResponse(res);
                        return { response: res, text: "" };
                    }
                    return {
                        response: res,
                        text: await readBoundedResponseText(res, this.#maxResponseBytes)
                    };
                },
                this.#signal
            ));
        } catch (error) {
            throw cloudflareError(operation, safeBoundaryCode(error));
        }
        if (!response.ok) {
            throw cloudflareError(operation, "HTTP_ERROR", response.status);
        }
        let parsed: unknown;
        try {
            parsed = text ? JSON.parse(text) as unknown : null;
        } catch {
            throw cloudflareError(operation, "INVALID_RESPONSE", response.status);
        }
        const data = asResponse(parsed);
        if (!data || !hasOwn(data, "success")) {
            throw cloudflareError(operation, "INVALID_RESPONSE", response.status);
        }
        if (data["success"] === false) {
            throw cloudflareError(
                operation,
                "API_REJECTED",
                response.status,
                providerErrorCode(data)
            );
        }
        if (data["success"] !== true) {
            throw cloudflareError(operation, "INVALID_RESPONSE", response.status);
        }
        return data;
    }
}

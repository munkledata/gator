import { X509Certificate, type KeyObject } from "node:crypto";
import { formatSafeErrorMetadata } from "../../core/safeError";
import {
    discardOutboundResponse,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout,
    type OutboundResponseLike
} from "../outboundRequest";
import { signJws, publicJwk, jwkThumbprint, dns01TxtValue, type EcJwk } from "./jws";

/** A fetch that exposes response headers (ACME needs Replay-Nonce / Location). */
export type AcmeFetch = (
    url: string,
    init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        redirect?: "manual";
        signal?: AbortSignal;
    }
) => Promise<OutboundResponseLike & {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
}>;

type AcmeOperation = "directory" | "new_nonce" | "signed_post";
type ResponseBodyPolicy = "read" | "read_success" | "discard";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const BAD_NONCE_TYPE = "urn:ietf:params:acme:error:badNonce";
const MAX_ACME_URL_LENGTH = 4_096;
const MAX_AUTHORIZATION_URLS = 64;
const MAX_CHALLENGES = 64;
const MAX_IDENTIFIER_LENGTH = 253;
const MAX_CHALLENGE_TOKEN_LENGTH = 2_048;
const ACME_RESOURCE_STATUSES = new Set([
    "pending",
    "ready",
    "processing",
    "valid",
    "invalid",
    "deactivated",
    "expired",
    "revoked"
]);

function httpStatus(value: number): number {
    return Number.isInteger(value) && value >= 100 && value <= 999 ? value : 0;
}

function safeBoundaryCode(error: unknown): string {
    const outboundCode = safeOutboundErrorCode(error);
    if (outboundCode !== "NETWORK_ERROR") return outboundCode;
    const safeMetadata = formatSafeErrorMetadata(error);
    return /^code=([A-Z0-9_]+)(?:\s|$)/.exec(safeMetadata)?.[1] ?? outboundCode;
}

class AcmeRequestError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code: string, status?: number) {
        super(message);
        this.name = "AcmeRequestError";
        this.code = code === "TIMEOUT" ? "ETIMEDOUT" : code;
        if (status !== undefined) this.status = httpStatus(status);
    }
}

/** Nominal guard for the fixed, non-reflective errors emitted by this client. */
export function isReviewedAcmeRequestError(error: unknown): error is Error {
    return error instanceof AcmeRequestError;
}

function acmeRequestError(
    operation: AcmeOperation,
    code: string,
    status?: number
): Error {
    const statusMetadata = status === undefined ? "" : `; status=${httpStatus(status)}`;
    return new AcmeRequestError(
        `ACME request failed; operation=${operation}${statusMetadata}; code=${code}`,
        code,
        status
    );
}

function parseJson(text: string): unknown {
    try {
        return text ? JSON.parse(text) : null;
    } catch {
        return undefined;
    }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function canonicalHttpsUrl(raw: unknown, expectedOrigin?: string): URL | null {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ACME_URL_LENGTH) return null;
    try {
        const parsed = new URL(raw);
        if (
            parsed.protocol !== "https:" ||
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.hash !== "" ||
            (expectedOrigin !== undefined && parsed.origin !== expectedOrigin)
        ) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

/** Canonical complete directory authority shared with persisted certificate provenance. */
export function canonicalAcmeDirectoryUrl(raw: unknown): string | null {
    return canonicalHttpsUrl(raw)?.href ?? null;
}

function reviewedAcmeStatus(value: unknown): string | null {
    return typeof value === "string" && ACME_RESOURCE_STATUSES.has(value) ? value : null;
}

function reviewedDnsIdentifier(value: unknown): string | null {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_IDENTIFIER_LENGTH ||
        // eslint-disable-next-line no-control-regex -- Intentional C0/space deny-list prevents unsafe ACME identifiers.
        /[\u0000-\u0020\u007f/@?#]/.test(value)
    ) {
        return null;
    }
    return value;
}

function validCertificateChainPem(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0) return false;
    const blockPattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    const matches = [...value.matchAll(blockPattern)];
    if (matches.length === 0) return false;

    let cursor = 0;
    try {
        for (const match of matches) {
            const index = match.index ?? -1;
            if (index < cursor || value.slice(cursor, index).trim() !== "") return false;
            new X509Certificate(match[0]);
            cursor = index + match[0].length;
        }
    } catch {
        return false;
    }
    return value.slice(cursor).trim() === "";
}

export interface AcmeDirectory {
    newNonce: string;
    newAccount: string;
    newOrder: string;
}

export interface AcmeChallenge {
    type: string;
    url: string;
    token: string;
    status: string;
}

export interface AcmeOrder {
    url: string;
    status: string;
    authorizations: string[];
    finalize: string;
    certificate?: string;
}

export interface AcmeStatusResource {
    status: string;
    certificate?: string;
}

/** Let's Encrypt production + staging directory URLs. */
export const LETS_ENCRYPT_PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory";
export const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

/**
 * A small ACME (RFC 8555) client: directory + nonce handling, account registration,
 * order creation, dns-01 authorization, finalize, and certificate download. All HTTP is
 * through an injected fetch so the full flow is unit-testable without a real CA.
 */
export class AcmeClient {
    readonly #fetch: AcmeFetch;
    readonly #key: KeyObject;
    readonly #jwk: EcJwk;
    readonly #directoryUrl: string;
    readonly #directoryOrigin: string;
    readonly #requestTimeoutMs: number;
    readonly #maxResponseBytes: number;
    readonly #signal?: AbortSignal;
    #directory: AcmeDirectory | null = null;
    #nonce: string | null = null;
    #kid: string | null = null;

    constructor(opts: {
        fetch: AcmeFetch;
        accountKey: KeyObject;
        directoryUrl: string;
        requestTimeoutMs?: number;
        maxResponseBytes?: number;
        /** Lifecycle cancellation composed with each request's independent deadline. */
        signal?: AbortSignal;
    }) {
        const directoryUrl = canonicalHttpsUrl(opts.directoryUrl);
        if (!directoryUrl) throw acmeRequestError("directory", "INVALID_URL");
        this.#fetch = opts.fetch;
        this.#key = opts.accountKey;
        this.#jwk = publicJwk(opts.accountKey);
        this.#directoryUrl = directoryUrl.href;
        this.#directoryOrigin = directoryUrl.origin;
        this.#requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        this.#signal = opts.signal;
    }

    /** The account's JWK thumbprint, for building dns-01 TXT values. */
    thumbprint(): string {
        return jwkThumbprint(this.#jwk);
    }

    dns01Value(token: string): string {
        return dns01TxtValue(token, this.thumbprint());
    }

    async #dir(): Promise<AcmeDirectory> {
        if (this.#directory) return this.#directory;
        const { response, text } = await this.#request(
            "directory",
            this.#directoryUrl,
            {},
            "read_success"
        );
        if (!response.ok) {
            throw acmeRequestError("directory", "HTTP_ERROR", response.status);
        }
        const parsed = parseJson(text);
        const data = objectRecord(parsed);
        const newNonce = this.#endpoint(data?.newNonce);
        const newAccount = this.#endpoint(data?.newAccount);
        const newOrder = this.#endpoint(data?.newOrder);
        if (!newNonce || !newAccount || !newOrder) {
            throw acmeRequestError("directory", "INVALID_RESPONSE", response.status);
        }
        this.#directory = { newNonce, newAccount, newOrder };
        return this.#directory;
    }

    async #freshNonce(): Promise<string> {
        if (this.#nonce) {
            const n = this.#nonce;
            this.#nonce = null;
            return n;
        }
        const dir = await this.#dir();
        const { response } = await this.#request(
            "new_nonce",
            dir.newNonce,
            { method: "HEAD" },
            "discard"
        );
        if (!response.ok) {
            throw acmeRequestError("new_nonce", "HTTP_ERROR", response.status);
        }
        const nonce = response.headers.get("replay-nonce");
        if (!nonce) throw new Error("ACME newNonce returned no Replay-Nonce");
        return nonce;
    }

    /** Signed POST (or POST-as-GET when payload === ""), with one retry on a bad-nonce error. */
    async #post(url: string, payload: unknown, useJwk = false): Promise<{ status: number; body: unknown; location: string | null }> {
        const endpoint = this.#endpoint(url);
        if (!endpoint) throw acmeRequestError("signed_post", "UNSAFE_URL");
        for (let attempt = 0; attempt < 2; attempt++) {
            const nonce = await this.#freshNonce();
            const jws = signJws({
                key: this.#key,
                url: endpoint,
                nonce,
                payload,
                ...(useJwk ? { jwk: this.#jwk } : { kid: this.#kid ?? undefined })
            });
            const { response, text } = await this.#request(
                "signed_post",
                endpoint,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/jose+json" },
                    body: JSON.stringify(jws)
                },
                "read"
            );
            const next = response.headers.get("replay-nonce");
            if (next) this.#nonce = next;

            const parsed = parseJson(text);
            const body: unknown = parsed === undefined ? text : parsed;
            const isBadNonce = !response.ok && objectRecord(body)?.type === BAD_NONCE_TYPE;
            if (isBadNonce && attempt === 0) {
                continue; // retry once with a fresh nonce
            }
            if (!response.ok) {
                throw acmeRequestError(
                    "signed_post",
                    isBadNonce ? "BAD_NONCE" : "ACME_REJECTED",
                    response.status
                );
            }
            return {
                status: response.status,
                body,
                location: response.headers.get("location")
            };
        }
        throw acmeRequestError("signed_post", "BAD_NONCE");
    }

    async #request(
        operation: AcmeOperation,
        url: string,
        init: { method?: string; headers?: Record<string, string>; body?: string },
        bodyPolicy: ResponseBodyPolicy
    ): Promise<{
        response: Awaited<ReturnType<AcmeFetch>>;
        text: string;
    }> {
        const endpoint = this.#endpoint(url);
        if (!endpoint) throw acmeRequestError(operation, "UNSAFE_URL");
        try {
            return await withOutboundTimeout(this.#requestTimeoutMs, async signal => {
                const response = await this.#fetch(endpoint, { ...init, redirect: "manual", signal });
                if (
                    !Number.isInteger(response.status) ||
                    response.status < 100 ||
                    response.status > 599
                ) {
                    await discardOutboundResponse(response);
                    throw acmeRequestError(operation, "INVALID_RESPONSE");
                }
                if (response.status >= 300 && response.status < 400) {
                    await discardOutboundResponse(response);
                    throw acmeRequestError(operation, "UNEXPECTED_REDIRECT", response.status);
                }
                if (response.url !== undefined) {
                    const actual = canonicalHttpsUrl(response.url, this.#directoryOrigin);
                    if (!actual || actual.href !== endpoint) {
                        await discardOutboundResponse(response);
                        throw acmeRequestError(operation, "UNEXPECTED_REDIRECT", response.status);
                    }
                }
                const shouldRead = bodyPolicy === "read" || (bodyPolicy === "read_success" && response.ok);
                if (!shouldRead) {
                    await discardOutboundResponse(response);
                    return { response, text: "" };
                }
                const text = await readBoundedResponseText(response, this.#maxResponseBytes);
                return { response, text };
            }, this.#signal);
        } catch (error) {
            if (error instanceof AcmeRequestError) throw error;
            throw acmeRequestError(operation, safeBoundaryCode(error));
        }
    }

    #endpoint(value: unknown): string | null {
        return canonicalHttpsUrl(value, this.#directoryOrigin)?.href ?? null;
    }

    #authorizationEndpoints(value: unknown): string[] | null {
        try {
            if (!Array.isArray(value)) return null;
            const length = value.length;
            if (
                !Number.isSafeInteger(length) ||
                length < 1 ||
                length > MAX_AUTHORIZATION_URLS
            ) {
                return null;
            }

            const endpoints: string[] = [];
            for (let index = 0; index < length; index += 1) {
                if (!Object.hasOwn(value, index)) return null;
                const endpoint = this.#endpoint(value[index]);
                if (!endpoint) return null;
                endpoints.push(endpoint);
            }
            return endpoints;
        } catch {
            return null;
        }
    }

    #dns01Challenge(value: unknown): AcmeChallenge | null {
        try {
            if (!Array.isArray(value)) return null;
            const length = value.length;
            if (!Number.isSafeInteger(length) || length < 1 || length > MAX_CHALLENGES) {
                return null;
            }
            for (let index = 0; index < length; index += 1) {
                if (!Object.hasOwn(value, index)) return null;
            }
            for (let index = 0; index < length; index += 1) {
                const candidate = objectRecord(value[index]);
                if (candidate?.type !== "dns-01") continue;
                const url = this.#endpoint(candidate.url);
                const token = candidate.token;
                const status = reviewedAcmeStatus(candidate.status);
                if (
                    !url ||
                    typeof token !== "string" ||
                    token.length === 0 ||
                    token.length > MAX_CHALLENGE_TOKEN_LENGTH ||
                    !status
                ) {
                    return null;
                }
                return { type: "dns-01", url, token, status };
            }
            return null;
        } catch {
            return null;
        }
    }

    #statusResource(body: unknown, statusCode: number): AcmeStatusResource {
        const data = objectRecord(body);
        const status = reviewedAcmeStatus(data?.status);
        if (!data || !status) {
            throw acmeRequestError("signed_post", "INVALID_RESPONSE", statusCode);
        }
        if (data.certificate === undefined) return { status };
        const certificate = this.#endpoint(data.certificate);
        if (!certificate) {
            throw acmeRequestError("signed_post", "INVALID_RESPONSE", statusCode);
        }
        return { status, certificate };
    }

    /** Register (or recover) the account; stores the kid for subsequent requests. */
    async registerAccount(email: string): Promise<string> {
        const dir = await this.#dir();
        const res = await this.#post(dir.newAccount, { termsOfServiceAgreed: true, contact: [`mailto:${email}`] }, true);
        this.#statusResource(res.body, res.status);
        const accountUrl = this.#endpoint(res.location);
        if (!accountUrl) throw acmeRequestError("signed_post", "INVALID_RESPONSE", res.status);
        this.#kid = accountUrl;
        return accountUrl;
    }

    async newOrder(domains: string[]): Promise<AcmeOrder> {
        const dir = await this.#dir();
        const res = await this.#post(dir.newOrder, { identifiers: domains.map(value => ({ type: "dns", value })) });
        const data = objectRecord(res.body);
        const orderUrl = this.#endpoint(res.location);
        const status = reviewedAcmeStatus(data?.status);
        const finalize = this.#endpoint(data?.finalize);
        const authorizations = this.#authorizationEndpoints(data?.authorizations);
        const certificate = data?.certificate === undefined
            ? undefined
            : this.#endpoint(data.certificate);
        if (
            !data ||
            !orderUrl ||
            !status ||
            !finalize ||
            !authorizations ||
            (data.certificate !== undefined && !certificate)
        ) {
            throw acmeRequestError("signed_post", "INVALID_RESPONSE", res.status);
        }
        return {
            url: orderUrl,
            status,
            authorizations,
            finalize,
            ...(certificate ? { certificate } : {})
        };
    }

    /** Fetch an authorization and return its dns-01 challenge (throws if none offered). */
    async getDns01Challenge(authzUrl: string): Promise<{ challenge: AcmeChallenge; domain: string }> {
        const res = await this.#post(authzUrl, "");
        const data = objectRecord(res.body);
        const identifier = objectRecord(data?.identifier);
        const domain = reviewedDnsIdentifier(identifier?.value);
        const challenge = this.#dns01Challenge(data?.challenges);
        if (
            identifier?.type !== "dns" ||
            !domain ||
            !challenge
        ) {
            throw acmeRequestError("signed_post", "INVALID_RESPONSE", res.status);
        }
        return { challenge, domain };
    }

    /** Tell the CA the challenge is ready to be validated. */
    async submitChallenge(challengeUrl: string): Promise<void> {
        const res = await this.#post(challengeUrl, {});
        this.#statusResource(res.body, res.status);
    }

    /** Poll a resource (authz/order) until it leaves "pending"/"processing" or times out. */
    async pollStatus(
        url: string,
        opts: { attempts?: number; sleepMs?: number; sleep?: (ms: number) => Promise<void> } = {}
    ): Promise<AcmeStatusResource> {
        const attempts = opts.attempts ?? 20;
        const sleepMs = opts.sleepMs ?? 3000;
        const sleep = opts.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
        for (let i = 0; i < attempts; i++) {
            const res = await this.#post(url, "");
            const resource = this.#statusResource(res.body, res.status);
            if (resource.status !== "pending" && resource.status !== "processing") return resource;
            if (i + 1 < attempts) await sleep(sleepMs);
        }
        throw new Error("ACME polling timed out");
    }

    /** Finalize the order with a base64url DER CSR; returns the order with a certificate URL. */
    async finalize(finalizeUrl: string, csrDerB64Url: string): Promise<AcmeStatusResource> {
        const res = await this.#post(finalizeUrl, { csr: csrDerB64Url });
        return this.#statusResource(res.body, res.status);
    }

    /** Download the issued PEM certificate chain. */
    async downloadCertificate(certUrl: string): Promise<string> {
        const res = await this.#post(certUrl, "");
        if (!validCertificateChainPem(res.body)) {
            throw acmeRequestError("signed_post", "INVALID_RESPONSE", res.status);
        }
        return res.body;
    }
}

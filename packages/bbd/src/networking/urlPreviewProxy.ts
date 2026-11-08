import type { Transform } from "node:stream";
import { constants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Tokenizer, TokenizerMode, type TokenHandler } from "parse5";
import type { Service } from "../core/lifecycle";
import {
    OutboundCircuitBreaker,
    OutboundConcurrencyGate,
    OutboundRequestError,
    assertOutboundResponseTarget,
    discardOutboundResponse,
    endpointLogLabel,
    pinnedOutboundRequest,
    safeOutboundErrorCode,
    systemOutboundResolver,
    validateOutboundTarget,
    withOutboundTimeout,
    type OutboundResolver,
    type OutboundResponseLike,
    type ResolvedAddress
} from "./outboundRequest";
import { DecodingGroupIconImageValidator, type GroupIconImageValidator } from "../api/groupIconImageValidator";

export const URL_PREVIEW_MAX_URL_LENGTH = 2_048;
/** How much of a page is read: only the first 256 KiB of HTML are read and decoded. */
export const URL_PREVIEW_MAX_HTML_BYTES = 256 * 1_024;
export const URL_PREVIEW_MAX_IMAGE_BYTES = 512 * 1_024;
export const URL_PREVIEW_MAX_IMAGE_BASE64_LENGTH = 4 * Math.ceil(URL_PREVIEW_MAX_IMAGE_BYTES / 3);
export const URL_PREVIEW_MAX_IMAGE_DATA_URL_LENGTH =
    "data:image/jpeg;base64,".length + URL_PREVIEW_MAX_IMAGE_BASE64_LENGTH;
export const URL_PREVIEW_MAX_TITLE_CODE_POINTS = 300;
export const URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS = 1_000;
export const URL_PREVIEW_MAX_SITE_NAME_CODE_POINTS = 200;
/** Admission-to-abort deadline; the shared transport may use up to 500 ms more to prove teardown. */
export const URL_PREVIEW_TOTAL_TIMEOUT_MS = 10_000;
/** Independent DNS/connect/header/body deadline for each page or image hop. */
export const URL_PREVIEW_HOP_TIMEOUT_MS = 4_000;
/** Physical OS DNS calls remain capped even when their logical request has already timed out. */
export const URL_PREVIEW_MAX_PHYSICAL_DNS_RESOLUTIONS = 3;

const URL_PREVIEW_MAX_REDIRECTS = 3;
const URL_PREVIEW_MAX_IN_FLIGHT_KEYS = 15;
/** Parsing stops after this many tokens and keeps the metadata found so far. */
const URL_PREVIEW_MAX_DOCUMENT_TOKENS = 8_192;
const URL_PREVIEW_MAX_ATTRIBUTES_PER_TAG = 64;
const URL_PREVIEW_MAX_RESPONSE_CHUNKS = 4_096;
const URL_PREVIEW_MAX_IMAGE_PIXELS = 4_000_000;
const URL_PREVIEW_MAX_IMAGE_DIMENSION = 4_096;
/**
 * Preview pictures are fetched automatically for messages, so a hostile one should cost as little
 * memory as possible before it is refused. Keep jpeg-js's limit at 64 MiB here instead of the
 * larger limit worked out from the pixel cap: a few rare 3-4 MP 4:4:4 or CMYK pictures show no
 * preview image, as before.
 */
const URL_PREVIEW_JPEG_MEMORY_LIMIT_MB = 64;

const HTML_HEADERS = Object.freeze({
    Accept: "text/html, application/xhtml+xml;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "User-Agent": "Gator-Link-Preview/1.0"
});
const IMAGE_HEADERS = Object.freeze({
    Accept: "image/jpeg, image/png;q=0.9",
    "Accept-Encoding": "identity",
    "User-Agent": "Gator-Link-Preview/1.0"
});

export type UrlPreviewFailureType = "url_preview_blocked" | "url_preview_too_large" | "url_preview_unavailable";

const URL_PREVIEW_FAILURES = Object.freeze({
    url_preview_blocked: {
        status: 400 as const,
        retryable: false,
        message: "URL preview target is not allowed"
    },
    url_preview_too_large: {
        status: 413 as const,
        retryable: false,
        message: "URL preview content exceeds the size limit"
    },
    url_preview_unavailable: {
        status: 503 as const,
        retryable: true,
        message: "URL preview is temporarily unavailable"
    }
});

export class UrlPreviewProxyError extends Error {
    readonly status: 400 | 413 | 503;
    readonly retryable: boolean;

    constructor(readonly type: UrlPreviewFailureType) {
        const failure = URL_PREVIEW_FAILURES[type];
        super(failure.message);
        this.name = "UrlPreviewProxyError";
        this.status = failure.status;
        this.retryable = failure.retryable;
    }
}

export function urlPreviewFailureContract(type: UrlPreviewFailureType) {
    return URL_PREVIEW_FAILURES[type];
}

export interface UrlPreviewResult {
    url: string;
    title: string | null;
    description: string | null;
    siteName: string | null;
    imageDataUrl: string | null;
}

interface ParsedPreviewMetadata {
    title: string | null;
    description: string | null;
    siteName: string | null;
    imageUrl: string | null;
}

type PreviewHopResult<T> =
    | { kind: "redirect"; next: URL }
    | { kind: "final"; url: URL; bytes: Buffer; inspected: T; circuitAttempt: PreviewCircuitAttempt };

export interface UrlPreviewRateLimiterOptions {
    maxPerSource?: number;
    maxGlobally?: number;
    windowMs?: number;
    maxSources?: number;
    now?: () => number;
}

/** Fixed-memory admission limiter for automatic preview loads. */
export class UrlPreviewRateLimiter {
    readonly #sourceCounts = new Map<string, number>();
    readonly #maxPerSource: number;
    readonly #maxGlobally: number;
    readonly #windowMs: number;
    readonly #maxSources: number;
    readonly #now: () => number;
    #windowStartedAt: number | undefined;
    #globalCount = 0;
    #overflowCount = 0;

    constructor(options: UrlPreviewRateLimiterOptions = {}) {
        this.#maxPerSource = positiveInteger(options.maxPerSource, 60, "maxPerSource");
        this.#maxGlobally = positiveInteger(options.maxGlobally, 240, "maxGlobally");
        this.#windowMs = positiveInteger(options.windowMs, 60_000, "windowMs");
        this.#maxSources = positiveInteger(options.maxSources, 256, "maxSources");
        this.#now = options.now ?? Date.now;
    }

    tryConsume(sourceKey: string): boolean {
        const now = this.#now();
        if (
            this.#windowStartedAt === undefined ||
            now < this.#windowStartedAt ||
            now - this.#windowStartedAt >= this.#windowMs
        ) {
            this.#windowStartedAt = now;
            this.#sourceCounts.clear();
            this.#globalCount = 0;
            this.#overflowCount = 0;
        }
        if (this.#globalCount >= this.#maxGlobally) return false;

        const key = boundedSourceKey(sourceKey);
        const current = this.#sourceCounts.get(key);
        if (current !== undefined) {
            if (current >= this.#maxPerSource) return false;
            this.#sourceCounts.set(key, current + 1);
            this.#globalCount += 1;
            return true;
        }
        if (this.#sourceCounts.size < this.#maxSources) {
            this.#sourceCounts.set(key, 1);
            this.#globalCount += 1;
            return true;
        }
        if (this.#overflowCount >= this.#maxPerSource) return false;
        this.#overflowCount += 1;
        this.#globalCount += 1;
        return true;
    }
}

/**
 * Non-queued owner for physical DNS work. Logical timeout, shutdown, and restart do not release a
 * slot; only settlement of the exact underlying resolver promise does.
 */
export class UrlPreviewDnsResolutionGate {
    readonly #maxActive: number;
    #active = 0;

    constructor(maxActive: number = URL_PREVIEW_MAX_PHYSICAL_DNS_RESOLUTIONS) {
        this.#maxActive = positiveInteger(maxActive, URL_PREVIEW_MAX_PHYSICAL_DNS_RESOLUTIONS, "maxActive");
    }

    resolve(resolver: OutboundResolver, hostname: string): Promise<readonly ResolvedAddress[]> {
        if (this.#active >= this.#maxActive) {
            return Promise.reject(new OutboundRequestError("CONCURRENCY_LIMIT"));
        }
        this.#active += 1;
        const physicalResolution = Promise.resolve().then(() => resolver(hostname));
        return physicalResolution.finally(() => {
            this.#active -= 1;
        });
    }
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved < 1) {
        throw new RangeError(`${name} must be a positive safe integer`);
    }
    return resolved;
}

function boundedSourceKey(value: string): string {
    if (value.length === 0 || value.length > 128 || Buffer.byteLength(value, "utf8") > 128) {
        return "overflow";
    }
    return value;
}

type OutboundRequester = typeof pinnedOutboundRequest;

interface PreviewConcurrencyGate {
    run<T>(operation: () => Promise<T>): Promise<T>;
}

interface PreviewCircuitBreaker {
    tryAcquire(endpointKey: string): boolean;
    recordSuccess(endpointKey: string): void;
    recordFailure(endpointKey: string): void;
}

/** One exactly-once settlement for a successful circuit admission. */
class PreviewCircuitAttempt {
    #breaker: PreviewCircuitBreaker | undefined;
    #endpointKey: string | undefined;
    #signal: AbortSignal | undefined;
    #onAbort: (() => void) | undefined;
    #settled = false;

    acquire(breaker: PreviewCircuitBreaker, endpointKey: string, signal: AbortSignal): boolean {
        if (!breaker.tryAcquire(endpointKey)) {
            this.#settled = true;
            return false;
        }
        this.#breaker = breaker;
        this.#endpointKey = endpointKey;
        this.#signal = signal;
        this.#onAbort = () => this.failure();
        signal.addEventListener("abort", this.#onAbort, { once: true });
        if (signal.aborted) this.failure();
        return true;
    }

    success(): void {
        this.#settle("success");
    }

    failure(): void {
        this.#settle("failure");
    }

    #settle(outcome: "success" | "failure"): void {
        if (this.#settled || !this.#breaker || !this.#endpointKey) return;
        this.#settled = true;
        if (this.#signal && this.#onAbort) this.#signal.removeEventListener("abort", this.#onAbort);
        if (outcome === "success") this.#breaker.recordSuccess(this.#endpointKey);
        else this.#breaker.recordFailure(this.#endpointKey);
    }
}

interface UrlPreviewGeneration {
    readonly id: number;
    readonly controller: AbortController;
    readonly circuitBreaker: PreviewCircuitBreaker;
}

interface UrlPreviewProxyInternalOptions {
    resolver?: OutboundResolver;
    request?: OutboundRequester;
    imageValidator?: GroupIconImageValidator;
    gate?: PreviewConcurrencyGate;
    circuitBreakerFactory?: () => PreviewCircuitBreaker;
    dnsResolutionGate?: UrlPreviewDnsResolutionGate;
    rateLimiter?: UrlPreviewRateLimiter;
    totalTimeoutMs?: number;
    hopTimeoutMs?: number;
}

export interface UrlPreviewProxy {
    readonly service: Service;
    preview(url: string, sourceKey: string): Promise<UrlPreviewResult>;
}

class DefaultUrlPreviewProxy implements UrlPreviewProxy {
    readonly #resolver: OutboundResolver;
    readonly #request: OutboundRequester;
    readonly #imageValidator: GroupIconImageValidator;
    readonly #gate: PreviewConcurrencyGate;
    readonly #createCircuitBreaker: () => PreviewCircuitBreaker;
    readonly #dnsResolutionGate: UrlPreviewDnsResolutionGate;
    readonly #rateLimiter: UrlPreviewRateLimiter;
    readonly #totalTimeoutMs: number;
    readonly #hopTimeoutMs: number;
    readonly #inFlight = new Set<Promise<UrlPreviewResult>>();
    readonly #coalescedByExactUrl = new Map<string, Promise<UrlPreviewResult>>();
    #generationSequence = 0;
    #generation: UrlPreviewGeneration;
    #accepting = false;

    readonly service: Service = {
        name: "url-preview-proxy",
        start: () => {
            if (this.#accepting) return;
            if (this.#generation.controller.signal.aborted) this.#generation = this.#newGeneration();
            this.#accepting = true;
        },
        stop: async () => {
            const generation = this.#generation;
            this.#accepting = false;
            generation.controller.abort();
            await Promise.allSettled([...this.#inFlight]);
        }
    };

    constructor(options: UrlPreviewProxyInternalOptions = {}) {
        this.#resolver = options.resolver ?? systemOutboundResolver;
        this.#request = options.request ?? pinnedOutboundRequest;
        this.#imageValidator =
            options.imageValidator ??
            new DecodingGroupIconImageValidator({
                maxInputBytes: URL_PREVIEW_MAX_IMAGE_BYTES,
                maxPixels: URL_PREVIEW_MAX_IMAGE_PIXELS,
                maxDimension: URL_PREVIEW_MAX_IMAGE_DIMENSION,
                jpegMemoryLimitMb: URL_PREVIEW_JPEG_MEMORY_LIMIT_MB
            });
        this.#gate = options.gate ?? new OutboundConcurrencyGate(3, 12);
        this.#createCircuitBreaker =
            options.circuitBreakerFactory ??
            (() =>
                new OutboundCircuitBreaker({
                    failureThreshold: 3,
                    cooldownMs: 30_000,
                    failureWindowMs: 60_000,
                    maxEntries: 256
                }));
        this.#dnsResolutionGate = options.dnsResolutionGate ?? new UrlPreviewDnsResolutionGate();
        this.#rateLimiter = options.rateLimiter ?? new UrlPreviewRateLimiter();
        this.#totalTimeoutMs = options.totalTimeoutMs ?? URL_PREVIEW_TOTAL_TIMEOUT_MS;
        this.#hopTimeoutMs = options.hopTimeoutMs ?? URL_PREVIEW_HOP_TIMEOUT_MS;
        this.#generation = this.#newGeneration();
    }

    preview(url: string, sourceKey: string): Promise<UrlPreviewResult> {
        const generation = this.#generation;
        if (!this.#accepting || generation.controller.signal.aborted || !this.#rateLimiter.tryConsume(sourceKey)) {
            return Promise.reject(new UrlPreviewProxyError("url_preview_unavailable"));
        }
        let coalescingKey: string;
        try {
            // WHATWG normalization folds scheme/host case and explicit default ports; fragments do
            // not affect fetched content and are stripped by strictPreviewUrl.
            coalescingKey = strictPreviewUrl(url).href;
        } catch (error) {
            return Promise.reject(classifyPreviewError(error));
        }
        const existing = this.#coalescedByExactUrl.get(coalescingKey);
        if (existing) return existing;
        if (this.#coalescedByExactUrl.size >= URL_PREVIEW_MAX_IN_FLIGHT_KEYS) {
            return Promise.reject(new UrlPreviewProxyError("url_preview_unavailable"));
        }
        const lifecycleSignal = generation.controller.signal;
        // Start the total deadline before entering the concurrency queue. Queue pressure therefore
        // consumes the same fixed budget as DNS, redirects, response bodies, and metadata work.
        const task = withOutboundTimeout(
            this.#totalTimeoutMs,
            signal => this.#gate.run(() => this.#load(generation, url, signal)),
            lifecycleSignal
        ).catch(error => {
            throw classifyPreviewError(error);
        });
        this.#inFlight.add(task);
        this.#coalescedByExactUrl.set(coalescingKey, task);
        void task
            .finally(() => {
                this.#inFlight.delete(task);
                if (this.#coalescedByExactUrl.get(coalescingKey) === task) {
                    this.#coalescedByExactUrl.delete(coalescingKey);
                }
            })
            .catch(() => undefined);
        return task;
    }

    async #load(generation: UrlPreviewGeneration, rawUrl: string, signal: AbortSignal): Promise<UrlPreviewResult> {
        throwIfAborted(signal);
        const page = await this.#requestFollowingRedirects(
            rawUrl,
            HTML_HEADERS,
            URL_PREVIEW_MAX_HTML_BYTES,
            "truncate",
            response => {
                assertHtmlContentType(response);
                return {
                    contentType: response.headers?.get("content-type"),
                    contentEncoding: response.headers?.get("content-encoding")
                };
            },
            generation,
            signal
        );
        let metadata: ParsedPreviewMetadata;
        try {
            throwIfAborted(signal);
            const htmlBytes = await decodeHtmlPrefix(page.bytes, page.inspected.contentEncoding);
            const html = decodeUtf8Html(htmlBytes, page.inspected.contentType);
            metadata = parsePreviewMetadata(html);
            throwIfAborted(signal);
            page.circuitAttempt.success();
        } catch (error) {
            page.circuitAttempt.failure();
            throw error;
        }
        let imageDataUrl: string | null = null;
        if (metadata.imageUrl) {
            try {
                imageDataUrl = await this.#loadImage(generation, metadata.imageUrl, page.url, signal);
            } catch (error) {
                if (signal.aborted) throw error;
                // Text metadata remains useful when an optional image is unsafe or unavailable.
            }
        }
        if (signal.aborted) throw new OutboundRequestError("CANCELLED");
        return {
            url: page.url.href,
            title: metadata.title,
            description: metadata.description,
            siteName: metadata.siteName,
            imageDataUrl
        };
    }

    async #loadImage(
        generation: UrlPreviewGeneration,
        rawImageUrl: string,
        pageUrl: URL,
        signal: AbortSignal
    ): Promise<string> {
        const resolved = resolvePreviewUrl(rawImageUrl, pageUrl);
        if (pageUrl.protocol === "https:" && resolved.protocol !== "https:") {
            throw new UrlPreviewProxyError("url_preview_blocked");
        }
        const image = await this.#requestFollowingRedirects(
            resolved.href,
            IMAGE_HEADERS,
            URL_PREVIEW_MAX_IMAGE_BYTES,
            "reject",
            imageContentType,
            generation,
            signal
        );
        try {
            throwIfAborted(signal);
            if (pageUrl.protocol === "https:" && image.url.protocol !== "https:") {
                throw new UrlPreviewProxyError("url_preview_blocked");
            }
            const validated = await this.#imageValidator.validate(image.bytes);
            throwIfAborted(signal);
            if (validated.mimeType !== image.inspected) {
                throw new UrlPreviewProxyError("url_preview_blocked");
            }
            const encoded = image.bytes.toString("base64");
            if (encoded.length > URL_PREVIEW_MAX_IMAGE_BASE64_LENGTH) {
                throw new UrlPreviewProxyError("url_preview_too_large");
            }
            image.circuitAttempt.success();
            return `data:${validated.mimeType};base64,${encoded}`;
        } catch (error) {
            image.circuitAttempt.failure();
            throw error;
        }
    }

    async #requestFollowingRedirects<T>(
        rawUrl: string,
        headers: Readonly<Record<string, string>>,
        maxBytes: number,
        overLimit: "reject" | "truncate",
        inspect: (response: OutboundResponseLike) => T,
        generation: UrlPreviewGeneration,
        signal: AbortSignal
    ): Promise<Extract<PreviewHopResult<T>, { kind: "final" }>> {
        let current = strictPreviewUrl(rawUrl);
        for (let redirectCount = 0; redirectCount <= URL_PREVIEW_MAX_REDIRECTS; redirectCount += 1) {
            throwIfAborted(signal);
            const hopUrl = current.href;
            const circuitAttempt = new PreviewCircuitAttempt();
            let hop: PreviewHopResult<T>;
            try {
                hop = await withOutboundTimeout(
                    this.#hopTimeoutMs,
                    hopSignal =>
                        this.#requestHop(
                            generation,
                            circuitAttempt,
                            hopUrl,
                            headers,
                            maxBytes,
                            overLimit,
                            inspect,
                            hopSignal
                        ),
                    signal
                );
                throwIfAborted(signal);
            } catch (error) {
                circuitAttempt.failure();
                throw error;
            }
            if (hop.kind === "final") return hop;
            if (redirectCount >= URL_PREVIEW_MAX_REDIRECTS) {
                throw new UrlPreviewProxyError("url_preview_blocked");
            }
            current = hop.next;
        }
        throw new UrlPreviewProxyError("url_preview_blocked");
    }

    async #requestHop<T>(
        generation: UrlPreviewGeneration,
        circuitAttempt: PreviewCircuitAttempt,
        rawUrl: string,
        headers: Readonly<Record<string, string>>,
        maxBytes: number,
        overLimit: "reject" | "truncate",
        inspect: (response: OutboundResponseLike) => T,
        signal: AbortSignal
    ): Promise<PreviewHopResult<T>> {
        const target = await validateOutboundTarget(rawUrl, {
            resolver: hostname => this.#dnsResolutionGate.resolve(this.#resolver, hostname),
            httpsOnly: false
        });
        // DNS itself is not cancellable on every supported Node host. This post-await fence keeps
        // an old stopped generation from acquiring shared breaker state or opening a request.
        throwIfAborted(signal);
        const circuitKey = endpointLogLabel(target.url.href).id;
        if (!circuitAttempt.acquire(generation.circuitBreaker, circuitKey, signal)) {
            throwIfAborted(signal);
            throw new OutboundRequestError("CIRCUIT_OPEN");
        }

        let response: OutboundResponseLike | undefined;
        try {
            response = await this.#request(target, {
                method: "GET",
                headers: { ...headers },
                body: new Uint8Array(0),
                redirect: "manual",
                signal
            });
            throwIfAborted(signal);
            assertOutboundResponseTarget(response, target);
        } catch (error) {
            if (response) await discardOutboundResponse(response);
            circuitAttempt.failure();
            throw error;
        }

        if (isRedirectStatus(response.status)) {
            try {
                const location = response.headers?.get("location");
                await discardOutboundResponse(response);
                throwIfAborted(signal);
                if (!location) throw new UrlPreviewProxyError("url_preview_blocked");
                const next = resolvePreviewUrl(location, target.url);
                if (target.url.protocol === "https:" && next.protocol !== "https:") {
                    throw new UrlPreviewProxyError("url_preview_blocked");
                }
                circuitAttempt.success();
                return { kind: "redirect", next };
            } catch (error) {
                circuitAttempt.failure();
                throw error;
            }
        }
        if (response.status !== 200) {
            await discardOutboundResponse(response);
            throwIfAborted(signal);
            circuitAttempt.failure();
            throw new UrlPreviewProxyError("url_preview_unavailable");
        }

        try {
            const inspected = inspect(response);
            const bytes = await readBoundedResponseBytes(response, maxBytes, overLimit);
            throwIfAborted(signal);
            return { kind: "final", url: target.url, bytes, inspected, circuitAttempt };
        } catch (error) {
            await discardOutboundResponse(response);
            circuitAttempt.failure();
            throw error;
        }
    }

    #newGeneration(): UrlPreviewGeneration {
        return {
            id: ++this.#generationSequence,
            controller: new AbortController(),
            circuitBreaker: this.#createCircuitBreaker()
        };
    }
}

export function createUrlPreviewProxy(): UrlPreviewProxy {
    return new DefaultUrlPreviewProxy();
}

/** Explicit test seam; production composition must use {@link createUrlPreviewProxy}. */
export const urlPreviewProxyTestAdapter = Object.freeze({
    create(options: UrlPreviewProxyInternalOptions): UrlPreviewProxy {
        return new DefaultUrlPreviewProxy(options);
    }
});

function strictPreviewUrl(raw: string): URL {
    if (raw.length < 1 || raw.length > URL_PREVIEW_MAX_URL_LENGTH || raw.trim() !== raw) {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username !== "" ||
        url.password !== "" ||
        url.port !== ""
    ) {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    url.hash = "";
    if (url.href.length > URL_PREVIEW_MAX_URL_LENGTH) {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    return url;
}

function resolvePreviewUrl(raw: string, base: URL): URL {
    if (raw.length < 1 || raw.length > URL_PREVIEW_MAX_URL_LENGTH) {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    let resolved: URL;
    try {
        resolved = new URL(raw, base);
    } catch {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    return strictPreviewUrl(resolved.href);
}

function isRedirectStatus(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new OutboundRequestError("CANCELLED");
}

function classifyPreviewError(error: unknown): UrlPreviewProxyError {
    if (error instanceof UrlPreviewProxyError) return error;
    const code = safeOutboundErrorCode(error);
    if (code === "REQUEST_TOO_LARGE" || code === "RESPONSE_TOO_LARGE") {
        return new UrlPreviewProxyError("url_preview_too_large");
    }
    if (
        code === "INVALID_URL" ||
        code === "DISALLOWED_SCHEME" ||
        code === "URL_USERINFO" ||
        code === "RESERVED_HOSTNAME" ||
        code === "ALLOWLIST_REJECTED" ||
        code === "NON_PUBLIC_ADDRESS" ||
        code === "PEER_ADDRESS_MISMATCH" ||
        code === "UNEXPECTED_REDIRECT"
    ) {
        return new UrlPreviewProxyError("url_preview_blocked");
    }
    return new UrlPreviewProxyError("url_preview_unavailable");
}

/**
 * Read at most `limit` bytes. With "reject", a larger response is an error. With "truncate", the
 * first `limit` bytes are kept and the rest of the response is not read.
 */
async function readBoundedResponseBytes(
    response: OutboundResponseLike,
    limit: number,
    overLimit: "reject" | "truncate"
): Promise<Buffer> {
    const declaredHeader = response.headers?.get("content-length");
    if (overLimit === "reject" && declaredHeader && /^\d+$/.test(declaredHeader)) {
        const declared = Number(declaredHeader);
        if (!Number.isSafeInteger(declared) || declared > limit) {
            await discardOutboundResponse(response);
            throw new OutboundRequestError("RESPONSE_TOO_LARGE");
        }
    }
    if (!response.body) {
        await discardOutboundResponse(response);
        throw new OutboundRequestError("RESPONSE_READ_FAILED");
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) {
                await response.closed;
                break;
            }
            const value = chunk.value;
            if (!value || value.byteLength === 0 || chunks.length >= URL_PREVIEW_MAX_RESPONSE_CHUNKS) {
                await reader.cancel().catch(() => undefined);
                throw new OutboundRequestError("RESPONSE_READ_FAILED");
            }
            if (value.byteLength > limit - total) {
                if (overLimit === "reject") {
                    await reader.cancel().catch(() => undefined);
                    throw new OutboundRequestError("RESPONSE_TOO_LARGE");
                }
                chunks.push(Buffer.from(value.subarray(0, limit - total)));
                total = limit;
                await reader.cancel().catch(() => undefined);
                await response.closed?.catch(() => undefined);
                break;
            }
            total += value.byteLength;
            chunks.push(Buffer.from(value));
        }
    } catch (error) {
        await response.closed?.catch(() => undefined);
        if (error instanceof OutboundRequestError) throw error;
        throw new OutboundRequestError("RESPONSE_READ_FAILED");
    }
    return Buffer.concat(chunks, total);
}

function assertHtmlContentType(response: OutboundResponseLike): void {
    const type = normalizedMediaType(response.headers?.get("content-type"));
    if (type !== "text/html" && type !== "application/xhtml+xml") {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
}

function imageContentType(response: OutboundResponseLike): "image/jpeg" | "image/png" {
    if (normalizedContentEncoding(response.headers?.get("content-encoding")) !== "identity") {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    const type = normalizedMediaType(response.headers?.get("content-type"));
    if (type === "image/jpeg" || type === "image/png") return type;
    throw new UrlPreviewProxyError("url_preview_blocked");
}

function normalizedMediaType(value: string | null | undefined): string {
    if (!value || value.length > 256) return "";
    const [type] = value.split(";", 1);
    return type?.trim().toLowerCase() ?? "";
}

function normalizedContentEncoding(value: string | null | undefined): string {
    if (!value) return "identity";
    const encoding = value.trim().toLowerCase();
    if (encoding.length > 32 || encoding.includes(",")) {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    return encoding || "identity";
}

/**
 * Preview metadata sits near the top of a page, so only the first 256 KiB are read and decoded.
 * A cut-off compressed stream does not error, and output stops at 256 KiB, so a compression bomb
 * cannot grow memory.
 */
async function decodeHtmlPrefix(encoded: Buffer, header: string | null | undefined): Promise<Buffer> {
    const encoding = normalizedContentEncoding(header);
    if (encoding === "identity") return encoded.subarray(0, URL_PREVIEW_MAX_HTML_BYTES);
    let decoder: Transform;
    if (encoding === "gzip" || encoding === "x-gzip") {
        decoder = createGunzip({ finishFlush: constants.Z_SYNC_FLUSH });
    } else if (encoding === "deflate") {
        decoder = createInflate({ finishFlush: constants.Z_SYNC_FLUSH });
    } else if (encoding === "br") {
        decoder = createBrotliDecompress({ finishFlush: constants.BROTLI_OPERATION_FLUSH });
    } else {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        decoder.end(encoded);
        for await (const chunk of decoder) {
            const kept = (chunk as Buffer).subarray(0, URL_PREVIEW_MAX_HTML_BYTES - total);
            chunks.push(kept);
            total += kept.byteLength;
            if (total >= URL_PREVIEW_MAX_HTML_BYTES) break;
        }
    } catch {
        throw new UrlPreviewProxyError("url_preview_blocked");
    } finally {
        decoder.destroy();
    }
    return Buffer.concat(chunks, total);
}

function decodeUtf8Html(bytes: Buffer, contentType: string | null | undefined): string {
    const charset = contentType?.match(/(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
    const label = (charset?.[1] ?? charset?.[2] ?? charset?.[3] ?? "utf-8").toLowerCase();
    if (label !== "utf-8" && label !== "utf8" && label !== "us-ascii") {
        throw new UrlPreviewProxyError("url_preview_blocked");
    }
    return bytes.toString("utf8");
}

/** Thrown from inside the tokenizer to stop parsing once the token budget is used up. */
class PreviewTokenBudgetReached extends Error {}

export function parsePreviewMetadata(html: string): ParsedPreviewMetadata {
    if (html.length > URL_PREVIEW_MAX_HTML_BYTES) html = html.slice(0, URL_PREVIEW_MAX_HTML_BYTES);
    let documentTitle: string | null = null;
    let openGraphTitle: string | null = null;
    let twitterTitle: string | null = null;
    let openGraphDescription: string | null = null;
    let twitterDescription: string | null = null;
    let plainDescription: string | null = null;
    let siteName: string | null = null;
    let secureImage: string | null = null;
    let openGraphImage: string | null = null;
    let twitterImage: string | null = null;
    let tokenCount = 0;
    let titleText: string | null = null;
    const tokenizerRef: { current?: Tokenizer } = {};

    const countToken = (): void => {
        tokenCount += 1;
        if (tokenCount > URL_PREVIEW_MAX_DOCUMENT_TOKENS) {
            throw new PreviewTokenBudgetReached();
        }
    };
    const appendTitle = (value: string): void => {
        if (titleText === null || titleText.length >= 2_048) return;
        titleText += value.slice(0, 2_048 - titleText.length);
    };
    const finishTitle = (): void => {
        if (titleText === null) return;
        documentTitle = boundedMetadataText(titleText, URL_PREVIEW_MAX_TITLE_CODE_POINTS);
        titleText = null;
    };
    const handler: TokenHandler = {
        onStartTag(token) {
            countToken();
            if (token.attrs.length > URL_PREVIEW_MAX_ATTRIBUTES_PER_TAG) {
                throw new UrlPreviewProxyError("url_preview_too_large");
            }
            const tag = token.tagName.toLowerCase();
            if (tag === "title" && documentTitle === null && titleText === null) {
                titleText = "";
            } else if (tag === "meta") {
                const attributes = new Map(
                    token.attrs.map(attribute => [attribute.name.toLowerCase(), attribute.value])
                );
                const key = (attributes.get("property") ?? attributes.get("name") ?? "").trim().toLowerCase();
                const content = attributes.get("content") ?? "";
                if (key === "og:title" && openGraphTitle === null) {
                    openGraphTitle = boundedMetadataText(content, URL_PREVIEW_MAX_TITLE_CODE_POINTS);
                } else if (key === "twitter:title" && twitterTitle === null) {
                    twitterTitle = boundedMetadataText(content, URL_PREVIEW_MAX_TITLE_CODE_POINTS);
                } else if (key === "og:description" && openGraphDescription === null) {
                    openGraphDescription = boundedMetadataText(content, URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS);
                } else if (key === "twitter:description" && twitterDescription === null) {
                    twitterDescription = boundedMetadataText(content, URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS);
                } else if (key === "description" && plainDescription === null) {
                    plainDescription = boundedMetadataText(content, URL_PREVIEW_MAX_DESCRIPTION_CODE_POINTS);
                } else if (key === "og:site_name" && siteName === null) {
                    siteName = boundedMetadataText(content, URL_PREVIEW_MAX_SITE_NAME_CODE_POINTS);
                } else if (key === "og:image:secure_url" && secureImage === null) {
                    secureImage = boundedImageUrl(content);
                } else if ((key === "og:image" || key === "og:image:url") && openGraphImage === null) {
                    openGraphImage = boundedImageUrl(content);
                } else if ((key === "twitter:image" || key === "twitter:image:src") && twitterImage === null) {
                    twitterImage = boundedImageUrl(content);
                }
            }

            const textMode = HTML_TEXT_TOKENIZER_MODES.get(tag);
            if (textMode !== undefined) tokenizerRef.current!.state = textMode;
        },
        onEndTag(token) {
            countToken();
            const tag = token.tagName.toLowerCase();
            if (tag === "title") finishTitle();
        },
        onCharacter(token) {
            countToken();
            appendTitle(token.chars);
        },
        onWhitespaceCharacter(token) {
            countToken();
            appendTitle(token.chars);
        },
        onNullCharacter(token) {
            countToken();
            appendTitle(token.chars);
        },
        onComment() {
            countToken();
        },
        onDoctype() {
            countToken();
        },
        onEof() {
            countToken();
            finishTitle();
        },
        onParseError: null
    };
    const tokenizer = new Tokenizer({ sourceCodeLocationInfo: false }, handler);
    tokenizerRef.current = tokenizer;
    try {
        tokenizer.write(html, true);
    } catch (error) {
        // Metadata sits near the top of a page, so a page that uses up the budget keeps what was found.
        if (!(error instanceof PreviewTokenBudgetReached)) throw error;
        finishTitle();
    }

    return {
        title: openGraphTitle ?? twitterTitle ?? documentTitle,
        description: openGraphDescription ?? twitterDescription ?? plainDescription,
        siteName,
        imageUrl: secureImage ?? openGraphImage ?? twitterImage
    };
}

const HTML_TEXT_TOKENIZER_MODES = new Map<string, (typeof TokenizerMode)[keyof typeof TokenizerMode]>([
    ["title", TokenizerMode.RCDATA],
    ["textarea", TokenizerMode.RCDATA],
    ["style", TokenizerMode.RAWTEXT],
    ["xmp", TokenizerMode.RAWTEXT],
    ["iframe", TokenizerMode.RAWTEXT],
    ["noembed", TokenizerMode.RAWTEXT],
    ["noframes", TokenizerMode.RAWTEXT],
    ["noscript", TokenizerMode.RAWTEXT],
    ["script", TokenizerMode.SCRIPT_DATA],
    ["plaintext", TokenizerMode.PLAINTEXT]
]);

function boundedMetadataText(value: string, maxCodePoints: number): string | null {
    const normalized = [...value]
        .map(character => (isUnsafeMetadataCodePoint(character.codePointAt(0)!) ? " " : character))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
    if (!normalized) return null;
    return [...normalized].slice(0, maxCodePoints).join("");
}

function isUnsafeMetadataCodePoint(point: number): boolean {
    return (
        point <= 0x1f ||
        (point >= 0x7f && point <= 0x9f) ||
        point === 0x061c ||
        (point >= 0x200b && point <= 0x200f) ||
        (point >= 0x202a && point <= 0x202e) ||
        (point >= 0x2060 && point <= 0x2069) ||
        point === 0xfeff
    );
}

function boundedImageUrl(value: string): string | null {
    const normalized = value.trim();
    return normalized.length > 0 && normalized.length <= URL_PREVIEW_MAX_URL_LENGTH ? normalized : null;
}

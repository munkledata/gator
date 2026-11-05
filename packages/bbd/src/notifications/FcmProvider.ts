import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";

import { type Result, ok, err } from "../core/result";
import {
    discardOutboundResponse,
    OutboundRequestError,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout,
    type OutboundResponseLike
} from "../networking/outboundRequest";
import { PushHttpError } from "./pushErrors";
import type { NotificationProvider } from "./NotificationProvider";
import type { FcmDevice, NotificationPayload } from "./types";
import type { FcmServiceAccount } from "./fcm/serviceAccount";
import type { JwtSigner } from "./fcm/sign";

/**
 * Firebase Cloud Messaging over the **HTTP v1 API** — fully self-contained, no
 * `firebase-admin` dependency.
 *
 * The legacy server-key API Google shut down in July 2024 is gone; v1 requires an
 * OAuth2 bearer token minted from the service account. So sending is two hops:
 *   1. sign a short-lived JWT with the service-account private key and exchange it
 *      at Google's token endpoint for an access token (cached until it nears expiry);
 *   2. POST a data-only message to `…/v1/projects/{projectId}/messages:send`.
 *
 * Credentials are read through a live accessor, so configuring FCM after boot takes
 * effect without restarting the daemon; the cached token is invalidated whenever the
 * service-account identity changes. The data-only `{ type, data }` shape is preserved
 * for wire-compat with existing BlueBubbles clients.
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const sendUrl = (projectId: string): string => `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

/** Refresh the access token this far before its stated expiry, to avoid edge races. */
const EXPIRY_SKEW_MS = 60_000;

/** Retry a transient FCM send this many times (in addition to the first attempt). */
const DEFAULT_MAX_RETRIES = 3;
/** Exponential-backoff base and ceiling for transient-failure retries. */
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_STOP_TIMEOUT_MS = 750;
const MAX_STOP_TIMEOUT_MS = 2_000;
const MAX_RETRIES = 5;

/**
 * Transient FCM statuses that warrant a retry with backoff — 408 (timeout), 429 (quota), and any
 * 5xx (UNAVAILABLE/INTERNAL). FCM v1 explicitly instructs clients to retry these with exponential
 * backoff. 400/401/403 are config/payload errors (retrying re-fails); 404/410 are dead targets
 * (pruned by the registry) — none of those are retried here.
 */
const isTransient = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** Minimal `fetch` shape, declared locally so the package needs no DOM lib types. */
export interface FcmResponse extends OutboundResponseLike {
    text(): Promise<string>;
    json?(): Promise<unknown>;
    /** Optional response headers (the real fetch Response has these); read to honor `Retry-After`. */
    headers?: { get(name: string): string | null };
}
export type FcmFetch = (
    url: string,
    init: {
        method: string;
        headers: Record<string, string>;
        body: string;
        signal: AbortSignal;
        redirect: "manual";
    }
) => Promise<FcmResponse>;

export interface FcmProviderDeps {
    /** Live accessor for the configured service account (null when FCM is unconfigured). */
    credentials: () => FcmServiceAccount | null;
    fetch: FcmFetch;
    sign: JwtSigner;
    now?: () => number;
    /**
     * Optional per-device payload encryptor. When it returns a value, the `data` body is shipped
     * encrypted with `encrypted:'true'` + `encryptionType`; returning null for a device without
     * a supported key sends metadata only. `type` remains plaintext for routing and is supplied
     * to the encryptor so the V2 frame can authenticate it as associated data.
     */
    encryptData?: (
        device: FcmDevice,
        payloadData: unknown,
        eventType: string,
        identity: NotificationPayload["fcmV3Identity"]
    ) => { data: string; encryptionType: string } | null;
    /** Sleep between retries. Injected so tests run instantly; defaults to an abort-aware timer. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** How many times to retry a transient send failure. Defaults to {@link DEFAULT_MAX_RETRIES}. */
    maxRetries?: number;
    /** Hard wall-clock deadline for each token/send request. */
    requestTimeoutMs?: number;
    /** Maximum OAuth response bytes accepted before the response is cancelled. */
    maxResponseBytes?: number;
    /** Bounded shutdown drain. Tests shorten it for deliberately abort-ignoring dependencies. */
    stopTimeoutMs?: number;
}

interface CachedToken {
    token: string;
    expiresAt: number;
    /** Non-secret fingerprint of every credential field that owned this mint. */
    credentialIdentity: string;
}

interface FcmGeneration {
    readonly controller: AbortController;
    readonly pendingTokens: Map<string, Promise<string>>;
    readonly tasks: Set<Promise<unknown>>;
    cache: CachedToken | null;
    closed: boolean;
    readinessRevision: number;
    readiness: FcmReadinessEvidence | null;
}

export type FcmLifecyclePhase = "open" | "stopping" | "stopped";
export type FcmCredentialReadiness = "unconfigured" | "unverified" | "pending" | "ready" | "failed";

interface FcmReadinessEvidence {
    revision: number;
    credentialIdentity: string;
    state: "pending" | "ready" | "failed";
}

/** Credential- and target-free lifecycle/readiness facts for the supervised registry adapter. */
export interface FcmProviderStatus {
    phase: FcmLifecyclePhase;
    hasCurrentWork: boolean;
    hasRetiredWork: boolean;
    readiness: FcmCredentialReadiness;
}

const b64url = (s: string): string => Buffer.from(s, "utf8").toString("base64url");

/**
 * Stable, non-secret ownership key for a service-account snapshot. Hash the private key first so
 * neither the raw key nor a reversible concatenation of credential fields is retained as identity.
 */
function credentialIdentity(creds: FcmServiceAccount): string {
    const privateKeyFingerprint = createHash("sha256").update(creds.privateKey, "utf8").digest("base64url");
    return createHash("sha256")
        .update(JSON.stringify([creds.projectId, creds.clientEmail, privateKeyFingerprint]), "utf8")
        .digest("base64url");
}

/** Own the three credential values synchronously; a live accessor may reuse a mutable object. */
function snapshotCredentials(creds: FcmServiceAccount): FcmServiceAccount {
    return {
        projectId: creds.projectId,
        clientEmail: creds.clientEmail,
        privateKey: creds.privateKey
    };
}

/** Marker for reviewed failure text that is safe to return to callers. */
class SafeFcmError extends Error {}

/**
 * Google's OAuth token endpoint refused the service account itself (HTTP 400, 401 or 403): for
 * example a deleted key, a disabled account or a clock far off. Not a push target error, so it is
 * never a reason to prune a device.
 */
class FcmTokenRefusedError extends SafeFcmError {}

/**
 * Did Google refuse this server's pushes for a setup reason, rather than the network or a dead
 * device token failing? True for a refused OAuth token request, and for a send refused with HTTP
 * 401 or 403 (bad credentials, or a token from another Firebase project). The caller decides what a
 * single device's refusal means.
 */
export function isFcmCredentialRefusal(error: unknown): boolean {
    return (
        error instanceof FcmTokenRefusedError ||
        (error instanceof PushHttpError && (error.status === 401 || error.status === 403))
    );
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function safeHttpStatus(status: number): string {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "invalid";
}

type TokenResponseClassification =
    { ok: true; token: string; expiresIn: number } | { ok: false; reason: "invalid" | "missing_access_token" };

function classifyTokenResponse(value: unknown): TokenResponseClassification {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
        return { ok: false, reason: "invalid" };
    }
    try {
        const record = value as Record<string, unknown>;
        const tokenProperty = Object.getOwnPropertyDescriptor(record, "access_token");
        if (
            !tokenProperty ||
            !Object.hasOwn(tokenProperty, "value") ||
            typeof tokenProperty.value !== "string" ||
            tokenProperty.value.length === 0
        ) {
            return { ok: false, reason: "missing_access_token" };
        }

        const expiryProperty = Object.getOwnPropertyDescriptor(record, "expires_in");
        const expiry = expiryProperty && Object.hasOwn(expiryProperty, "value") ? expiryProperty.value : undefined;
        const expiresIn =
            typeof expiry === "number" && Number.isFinite(expiry) && expiry > 0 ? Math.min(expiry, 86_400) : 3600;
        return { ok: true, token: tokenProperty.value, expiresIn };
    } catch {
        return { ok: false, reason: "invalid" };
    }
}

export class FcmProvider implements NotificationProvider<FcmDevice> {
    readonly name = "fcm" as const;
    readonly #deps: FcmProviderDeps;
    #generation: FcmGeneration | null;
    #stopPromise: Promise<void> | null = null;
    #stopAdmission = false;
    #phase: FcmLifecyclePhase = "open";
    readonly #allTasks = new Set<Promise<unknown>>();

    constructor(deps: FcmProviderDeps) {
        this.#deps = deps;
        // Preserve the provider's historical standalone behavior: a newly constructed instance is
        // immediately usable. The supervised registry calls start() too; that call is idempotent.
        this.#generation = this.#createGeneration();
    }

    start(): void {
        if (this.#stopAdmission) return;
        if (this.#generation && !this.#generation.closed) return;
        this.#generation = this.#createGeneration();
        this.#stopPromise = null;
        this.#phase = "open";
    }

    /** Close admission synchronously, abort this generation, and finitely own admitted work. */
    stop(): Promise<void> {
        const generation = this.#generation;
        if (!generation) return this.#stopPromise ?? Promise.resolve();

        this.#stopAdmission = true;
        try {
            generation.closed = true;
            this.#generation = null;
            generation.cache = null;
            generation.pendingTokens.clear();
            this.#phase = "stopping";
            // Publish the exact barrier before abort callbacks run. A reentrant stop shares it,
            // while a reentrant start is ignored until this final stop admission returns.
            const stopPromise = Promise.resolve().then(async () => {
                try {
                    await this.#drainGeneration(generation);
                } finally {
                    this.#finishStop(generation, stopPromise);
                }
            });
            this.#stopPromise = stopPromise;
            generation.controller.abort();
            return stopPromise;
        } finally {
            this.#stopAdmission = false;
        }
    }

    send(device: FcmDevice, payload: NotificationPayload): Promise<Result<void, Error>> {
        const generation = this.#admit();
        if (!generation) return Promise.resolve(err(new SafeFcmError("FCM provider is stopped")));
        // Track before invoking any accessor/signer/encryptor/transport. A same-turn stop therefore
        // owns this exact admission even when an injected dependency re-enters lifecycle methods.
        return this.#track(
            generation,
            Promise.resolve().then(() => this.#send(generation, device, payload))
        );
    }

    async #send(
        generation: FcmGeneration,
        device: FcmDevice,
        payload: NotificationPayload
    ): Promise<Result<void, Error>> {
        try {
            this.#assertActive(generation);
            const configured = this.#deps.credentials();
            if (!configured) return err(new Error("FCM is not configured (no service account)"));
            const creds = snapshotCredentials(configured);

            this.#assertActive(generation);
            const accessToken = await this.#accessToken(generation, creds);
            this.#assertActive(generation);
            // Data-only message; all values must be strings. `type` stays plaintext for
            // client-side routing. If encryption is unavailable, preserve the legacy parseable
            // `data` field but send an empty object so sender/message content never crosses FCM
            // in plaintext. Avoid serializing the private payload at all when no encryptor exists.
            const type = payload.type;
            const payloadData = payload.data;
            const identity = payload.fcmV3Identity;
            const enc = this.#deps.encryptData ? this.#deps.encryptData(device, payloadData, type, identity) : null;
            this.#assertActive(generation);
            const data: Record<string, string> = enc
                ? { type, data: enc.data, encrypted: "true", encryptionType: enc.encryptionType }
                : { type, data: "{}" };
            const priority = payload.priority;
            this.#assertActive(generation);
            const body = JSON.stringify({
                message: {
                    token: device.token,
                    data,
                    android: { priority: priority === "high" ? "high" : "normal" }
                }
            });
            this.#assertActive(generation);
            return await this.#postWithRetry(generation, sendUrl(creds.projectId), accessToken, body);
        } catch (e) {
            if (e instanceof SafeFcmError) return err(e);
            return err(new SafeFcmError("FCM send failed; details=omitted"));
        }
    }

    /**
     * Pre-mint the OAuth token OFF the send hot path (call at boot / after FCM is configured), so
     * the first real push after an idle stretch doesn't pay a blocking token exchange in front of
     * delivery. Best-effort — a failure here just means the first send mints on demand as before.
     */
    warmUp(): Promise<void> {
        const generation = this.#admit();
        if (!generation) return Promise.resolve();
        return this.#track(
            generation,
            Promise.resolve().then(async () => {
                try {
                    this.#assertActive(generation);
                    const configured = this.#deps.credentials();
                    if (!configured) return;
                    const creds = snapshotCredentials(configured);
                    this.#assertActive(generation);
                    await this.#accessToken(generation, creds);
                } catch {
                    /* first real send will mint (and retry), unless this generation stopped */
                }
            })
        );
    }

    /** Compare retained proof only with the caller's already-parsed current credential snapshot. */
    status(credentials: FcmServiceAccount | null): FcmProviderStatus {
        const generation = this.#generation;
        const currentTaskCount = generation?.tasks.size ?? 0;
        let readiness: FcmCredentialReadiness = credentials ? "unverified" : "unconfigured";
        if (credentials && generation?.readiness) {
            const identity = credentialIdentity(credentials);
            if (generation.readiness.credentialIdentity === identity) {
                readiness = generation.readiness.state;
            }
        }
        return {
            phase: this.#phase,
            hasCurrentWork: currentTaskCount > 0,
            hasRetiredWork: this.#allTasks.size > currentTaskCount,
            readiness
        };
    }

    /**
     * POST the message, retrying a transient failure (408/429/5xx or a network throw) with
     * exponential backoff + full jitter, honoring a `Retry-After` header when present. A permanent
     * status (400/401/403/404/410) or exhausted retries returns `err` immediately. Without this a
     * single FCM/network blip permanently dropped the notification — and for a backgrounded app FCM
     * is the ONLY delivery path, so the alert was simply lost.
     */
    async #postWithRetry(
        generation: FcmGeneration,
        url: string,
        accessToken: string,
        body: string
    ): Promise<Result<void, Error>> {
        const max = boundedInteger(this.#deps.maxRetries, DEFAULT_MAX_RETRIES, 0, MAX_RETRIES);
        const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
        for (let attempt = 0; ; attempt++) {
            this.#assertActive(generation);
            let response: { ok: boolean; status: number; retryAfter: string | null | undefined };
            try {
                response = await withOutboundTimeout(
                    this.#requestTimeoutMs(),
                    async signal => {
                        this.#assertActive(generation);
                        const res = await this.#deps.fetch(url, {
                            method: "POST",
                            headers,
                            body,
                            signal,
                            redirect: "manual"
                        });
                        const retryAfter = res.headers?.get?.("retry-after");
                        await discardOutboundResponse(res);
                        return { ok: res.ok, status: res.status, retryAfter };
                    },
                    generation.controller.signal
                );
                this.#assertActive(generation);
            } catch (e) {
                if (!this.#isActive(generation)) {
                    return err(new SafeFcmError("FCM send cancelled; provider stopped"));
                }
                // Network error (DNS/ECONNRESET/timeout) — retryable until the budget is spent.
                if (attempt >= max) {
                    return err(new SafeFcmError(`FCM send failed; code=${safeOutboundErrorCode(e)}`));
                }
                await this.#sleep(generation, this.#backoffMs(attempt, undefined));
                continue;
            }
            if (response.ok) return ok(undefined);
            if (!isTransient(response.status) || attempt >= max) {
                const status = safeHttpStatus(response.status);
                // Carry the HTTP status so the registry can prune a dead token (404 UNREGISTERED)
                // without string-matching. 401/403/400 stay non-prunable (config/payload issues).
                if (status !== "invalid") {
                    return err(new PushHttpError(`FCM send failed; http_status=${status}`, response.status));
                }
                return err(new SafeFcmError("FCM send failed; http_status=invalid"));
            }
            await this.#sleep(generation, this.#backoffMs(attempt, response.retryAfter));
        }
    }

    /** Backoff for retry `attempt`: a `Retry-After` (seconds) if the server sent one, else jittered exponential. */
    #backoffMs(attempt: number, retryAfter: string | null | undefined): number {
        if (retryAfter) {
            const secs = Number(retryAfter);
            if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, RETRY_CAP_MS);
        }
        const backoff = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
        // Full jitter (backoff/2 + random up to backoff/2) so a shared FCM outage doesn't produce a
        // synchronized retry stampede across every queued push.
        return Math.floor(backoff / 2 + Math.random() * (backoff / 2));
    }

    /** Return a valid OAuth access token, minting (and caching) a new one if needed. */
    async #accessToken(generation: FcmGeneration, creds: FcmServiceAccount): Promise<string> {
        this.#assertActive(generation);
        const now = (this.#deps.now ?? Date.now)();
        const identity = credentialIdentity(creds);
        const readinessRevision = ++generation.readinessRevision;
        generation.readiness = { revision: readinessRevision, credentialIdentity: identity, state: "pending" };
        try {
            if (
                generation.cache &&
                generation.cache.credentialIdentity === identity &&
                generation.cache.expiresAt - EXPIRY_SKEW_MS > now
            ) {
                this.#publishReadiness(generation, readinessRevision, identity, "ready");
                return generation.cache.token;
            }
            // Coalesce concurrent mints: when the cache is cold and a message fans out to N devices
            // (or a burst arrives right after expiry), every send would otherwise mint its own token.
            // Every joining caller still owns a newer health revision, so the shared completion cannot
            // let an older observer overwrite a later credential attempt.
            let tokenTask = generation.pendingTokens.get(identity);
            if (!tokenTask) {
                const ownedMint = this.#mintToken(generation, creds, now, identity).finally(() => {
                    if (generation.pendingTokens.get(identity) === ownedMint) {
                        generation.pendingTokens.delete(identity);
                    }
                });
                generation.pendingTokens.set(identity, ownedMint);
                tokenTask = ownedMint;
            }
            const token = await tokenTask;
            this.#publishReadiness(generation, readinessRevision, identity, "ready");
            return token;
        } catch (error) {
            this.#publishReadiness(generation, readinessRevision, identity, "failed");
            throw error;
        }
    }

    /** Sign a JWT, exchange it for an access token at Google's OAuth endpoint, and cache it. */
    async #mintToken(
        generation: FcmGeneration,
        creds: FcmServiceAccount,
        now: number,
        identity: string
    ): Promise<string> {
        this.#assertActive(generation);
        const iat = Math.floor(now / 1000);
        const claims = { iss: creds.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 };
        const signingInput = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
        const assertion = `${signingInput}.${this.#deps.sign(signingInput, creds.privateKey)}`;
        this.#assertActive(generation);

        let text: string;
        try {
            text = await withOutboundTimeout(
                this.#requestTimeoutMs(),
                async signal => {
                    this.#assertActive(generation);
                    const res = await this.#deps.fetch(TOKEN_URL, {
                        method: "POST",
                        headers: { "Content-Type": "application/x-www-form-urlencoded" },
                        body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
                        signal,
                        redirect: "manual"
                    });
                    if (!res.ok) {
                        const status = safeHttpStatus(res.status);
                        await discardOutboundResponse(res);
                        const message = `Google OAuth token request failed; http_status=${status}`;
                        if (res.status === 400 || res.status === 401 || res.status === 403) {
                            throw new FcmTokenRefusedError(message);
                        }
                        throw new SafeFcmError(message);
                    }
                    return readBoundedResponseText(res, this.#maxResponseBytes());
                },
                generation.controller.signal
            );
            this.#assertActive(generation);
        } catch (e) {
            if (e instanceof SafeFcmError) throw e;
            throw new SafeFcmError(`Google OAuth token request failed; code=${safeOutboundErrorCode(e)}`);
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(text) as unknown;
        } catch {
            throw new SafeFcmError("Google OAuth token response was invalid");
        }
        const tokenResponse = classifyTokenResponse(parsed);
        if (!tokenResponse.ok && tokenResponse.reason === "invalid") {
            throw new SafeFcmError("Google OAuth token response was invalid");
        }
        if (!tokenResponse.ok) {
            throw new SafeFcmError("Google OAuth token response missing access_token");
        }

        this.#assertActive(generation);
        generation.cache = {
            token: tokenResponse.token,
            expiresAt: now + tokenResponse.expiresIn * 1000,
            credentialIdentity: identity
        };
        return tokenResponse.token;
    }

    async #sleep(generation: FcmGeneration, ms: number): Promise<void> {
        this.#assertActive(generation);
        const signal = generation.controller.signal;
        const sleeper = Promise.resolve((this.#deps.sleep ?? defaultAbortableSleep)(ms, signal));
        // Keep the dependency observed even if it ignores abort and settles after this generation.
        void sleeper.catch(() => undefined);
        let onAbort: (() => void) | undefined;
        const cancelled = new Promise<never>((_, reject) => {
            onAbort = (): void => reject(new OutboundRequestError("CANCELLED"));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
            await Promise.race([sleeper, cancelled]);
        } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
        }
        this.#assertActive(generation);
    }

    #createGeneration(): FcmGeneration {
        return {
            controller: new AbortController(),
            pendingTokens: new Map(),
            tasks: new Set(),
            cache: null,
            closed: false,
            readinessRevision: 0,
            readiness: null
        };
    }

    #publishReadiness(generation: FcmGeneration, revision: number, identity: string, state: "ready" | "failed"): void {
        if (!this.#isActive(generation)) return;
        const current = generation.readiness;
        if (!current || current.revision !== revision || current.credentialIdentity !== identity) return;
        generation.readiness = { revision, credentialIdentity: identity, state };
    }

    #finishStop(generation: FcmGeneration, stopPromise: Promise<void>): void {
        if (
            this.#generation === null &&
            this.#stopPromise === stopPromise &&
            generation.closed &&
            this.#phase === "stopping"
        ) {
            this.#phase = "stopped";
        }
    }

    #admit(): FcmGeneration | null {
        const generation = this.#generation;
        return generation && !generation.closed && !generation.controller.signal.aborted ? generation : null;
    }

    #isActive(generation: FcmGeneration): boolean {
        return this.#generation === generation && !generation.closed && !generation.controller.signal.aborted;
    }

    #assertActive(generation: FcmGeneration): void {
        if (!this.#isActive(generation)) throw new OutboundRequestError("CANCELLED");
    }

    #track<T>(generation: FcmGeneration, task: Promise<T>): Promise<T> {
        generation.tasks.add(task);
        this.#allTasks.add(task);
        void task.then(
            () => {
                generation.tasks.delete(task);
                this.#allTasks.delete(task);
            },
            () => {
                generation.tasks.delete(task);
                this.#allTasks.delete(task);
            }
        );
        return task;
    }

    async #drainGeneration(generation: FcmGeneration): Promise<void> {
        const settled = Promise.allSettled([...generation.tasks]);
        let timer: NodeJS.Timeout | undefined;
        try {
            const drained = await Promise.race([
                settled.then(() => true),
                new Promise<false>(resolve => {
                    timer = setTimeout(() => resolve(false), this.#stopTimeoutMs());
                })
            ]);
            if (!drained) throw new Error("FCM provider shutdown did not complete");
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    #requestTimeoutMs(): number {
        return boundedInteger(this.#deps.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1, 30_000);
    }

    #maxResponseBytes(): number {
        return boundedInteger(this.#deps.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1, DEFAULT_MAX_RESPONSE_BYTES);
    }

    #stopTimeoutMs(): number {
        return boundedInteger(this.#deps.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS, 1, MAX_STOP_TIMEOUT_MS);
    }
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new OutboundRequestError("CANCELLED"));
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            reject(new OutboundRequestError("CANCELLED"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
    });
}

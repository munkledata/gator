import { type Result, ok, err, toError } from "../core/result";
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

/**
 * Transient FCM statuses that warrant a retry with backoff — 408 (timeout), 429 (quota), and any
 * 5xx (UNAVAILABLE/INTERNAL). FCM v1 explicitly instructs clients to retry these with exponential
 * backoff. 400/401/403 are config/payload errors (retrying re-fails); 404/410 are dead targets
 * (pruned by the registry) — none of those are retried here.
 */
const isTransient = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** Minimal `fetch` shape, declared locally so the package needs no DOM lib types. */
export interface FcmResponse {
    ok: boolean;
    status: number;
    text(): Promise<string>;
    json(): Promise<unknown>;
    /** Optional response headers (the real fetch Response has these); read to honor `Retry-After`. */
    headers?: { get(name: string): string | null };
}
export type FcmFetch = (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string }
) => Promise<FcmResponse>;

export interface FcmProviderDeps {
    /** Live accessor for the configured service account (null when FCM is unconfigured). */
    credentials: () => FcmServiceAccount | null;
    fetch: FcmFetch;
    sign: JwtSigner;
    now?: () => number;
    /**
     * Optional live payload encryptor (honors the `encryptComs` setting). When it returns a
     * value, the `data` body is shipped encrypted with `encrypted:'true'` + `encryptionType`;
     * returning null (encryptComs off / no password) sends plaintext. `type` is never
     * encrypted so the client can route the event before decrypting.
     */
    encryptData?: (plaintextJson: string) => { data: string; encryptionType: string } | null;
    /** Sleep between retries. Injected so tests run instantly; defaults to a real `setTimeout`. */
    sleep?: (ms: number) => Promise<void>;
    /** How many times to retry a transient send failure. Defaults to {@link DEFAULT_MAX_RETRIES}. */
    maxRetries?: number;
}

interface CachedToken {
    token: string;
    expiresAt: number;
    /** The identity the token was minted for; a change invalidates the cache. */
    clientEmail: string;
}

const b64url = (s: string): string => Buffer.from(s, "utf8").toString("base64url");

export class FcmProvider implements NotificationProvider<FcmDevice> {
    readonly name = "fcm" as const;
    readonly #deps: FcmProviderDeps;
    #cache: CachedToken | null = null;
    /** In-flight token mint, shared by concurrent callers so a cold burst mints exactly once. */
    #pendingToken: Promise<string> | null = null;

    constructor(deps: FcmProviderDeps) {
        this.#deps = deps;
    }

    async send(device: FcmDevice, payload: NotificationPayload): Promise<Result<void, Error>> {
        try {
            const creds = this.#deps.credentials();
            if (!creds) return err(new Error("FCM is not configured (no service account)"));

            const accessToken = await this.#accessToken(creds);
            // Data-only message (legacy wire shape); all values must be strings. `type` stays
            // plaintext for client-side routing; the `data` body is encrypted when encryptComs
            // is on (the encryptor returns null otherwise → plaintext).
            const bodyJson = JSON.stringify(payload.data);
            const enc = this.#deps.encryptData?.(bodyJson) ?? null;
            const data: Record<string, string> = enc
                ? { type: payload.type, data: enc.data, encrypted: "true", encryptionType: enc.encryptionType }
                : { type: payload.type, data: bodyJson };
            const body = JSON.stringify({
                message: {
                    token: device.token,
                    data,
                    android: { priority: payload.priority === "high" ? "high" : "normal" }
                }
            });
            return await this.#postWithRetry(sendUrl(creds.projectId), accessToken, body);
        } catch (e) {
            return err(toError(e));
        }
    }

    /**
     * Pre-mint the OAuth token OFF the send hot path (call at boot / after FCM is configured), so
     * the first real push after an idle stretch doesn't pay a blocking token exchange in front of
     * delivery. Best-effort — a failure here just means the first send mints on demand as before.
     */
    async warmUp(): Promise<void> {
        const creds = this.#deps.credentials();
        if (!creds) return;
        try {
            await this.#accessToken(creds);
        } catch {
            /* first real send will mint (and retry) */
        }
    }

    /**
     * POST the message, retrying a transient failure (408/429/5xx or a network throw) with
     * exponential backoff + full jitter, honoring a `Retry-After` header when present. A permanent
     * status (400/401/403/404/410) or exhausted retries returns `err` immediately. Without this a
     * single FCM/network blip permanently dropped the notification — and for a backgrounded app FCM
     * is the ONLY delivery path, so the alert was simply lost.
     */
    async #postWithRetry(url: string, accessToken: string, body: string): Promise<Result<void, Error>> {
        const max = this.#deps.maxRetries ?? DEFAULT_MAX_RETRIES;
        const sleep = this.#deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
        const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
        for (let attempt = 0; ; attempt++) {
            let res: FcmResponse;
            try {
                res = await this.#deps.fetch(url, { method: "POST", headers, body });
            } catch (e) {
                // Network error (DNS/ECONNRESET/timeout) — retryable until the budget is spent.
                if (attempt >= max) return err(toError(e));
                await sleep(this.#backoffMs(attempt, undefined));
                continue;
            }
            if (res.ok) return ok(undefined);
            if (!isTransient(res.status) || attempt >= max) {
                const text = await res.text().catch(() => "");
                // Carry the HTTP status so the registry can prune a dead token (404 UNREGISTERED)
                // without string-matching. 401/403/400 stay non-prunable (config/payload issues).
                return err(new PushHttpError(`FCM send returned HTTP ${res.status}${text ? `: ${text}` : ""}`, res.status));
            }
            await sleep(this.#backoffMs(attempt, res.headers?.get?.("retry-after")));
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
    async #accessToken(creds: FcmServiceAccount): Promise<string> {
        const now = (this.#deps.now ?? Date.now)();
        if (this.#cache && this.#cache.clientEmail === creds.clientEmail && this.#cache.expiresAt - EXPIRY_SKEW_MS > now) {
            return this.#cache.token;
        }
        // Coalesce concurrent mints: when the cache is cold and a message fans out to N devices (or a
        // burst arrives right after expiry), every send would otherwise mint its own token, firing N
        // requests at Google's token endpoint. Share one in-flight mint instead.
        if (this.#pendingToken) return this.#pendingToken;
        this.#pendingToken = this.#mintToken(creds, now).finally(() => {
            this.#pendingToken = null;
        });
        return this.#pendingToken;
    }

    /** Sign a JWT, exchange it for an access token at Google's OAuth endpoint, and cache it. */
    async #mintToken(creds: FcmServiceAccount, now: number): Promise<string> {
        const iat = Math.floor(now / 1000);
        const claims = { iss: creds.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 };
        const signingInput = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
        const assertion = `${signingInput}.${this.#deps.sign(signingInput, creds.privateKey)}`;

        const res = await this.#deps.fetch(TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString()
        });
        if (!res.ok) {
            const body = await res.text().catch(() => "");
            throw new Error(`Google OAuth token request failed: HTTP ${res.status}${body ? `: ${body}` : ""}`);
        }
        const json = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!json.access_token) throw new Error("Google OAuth token response missing access_token");

        this.#cache = {
            token: json.access_token,
            expiresAt: now + (json.expires_in ?? 3600) * 1000,
            clientEmail: creds.clientEmail
        };
        return json.access_token;
    }
}

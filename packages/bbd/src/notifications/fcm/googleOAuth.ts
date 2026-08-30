import { types as utilTypes } from "node:util";
import { buildAuthorizationUrl, buildTokenExchangeBody } from "../../networking/oauthPkce";
import {
    discardOutboundResponse,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout,
    type OutboundResponseLike
} from "../../networking/outboundRequest";

/**
 * Google-specific layer over the shared {@link ../../networking/oauthPkce} helpers,
 * for the automatic Firebase setup. Uses the PKCE authorization-code flow so it works
 * with a user-registered "Desktop app" OAuth client (public, no secret, loopback
 * redirect). An optional client secret is supported for "Web application" clients.
 *
 * Fetch-injected so the token exchange unit-tests without real network.
 */

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

/** Scopes needed to create a project, enable APIs, add Firebase, and mint a key. */
export const FIREBASE_SETUP_SCOPES = [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/firebase",
    "https://www.googleapis.com/auth/service.management"
];

export interface OAuthFetchResponse extends OutboundResponseLike {
    text(): Promise<string>;
    json?(): Promise<unknown>;
}
export type OAuthFetch = (
    url: string,
    init: {
        method: string;
        headers: Record<string, string>;
        body?: string;
        signal: AbortSignal;
        redirect: "manual";
    }
) => Promise<OAuthFetchResponse>;

export interface GoogleAuthUrlParams {
    clientId: string;
    redirectUri: string;
    challenge: string;
    state: string;
    scopes?: string[];
}

/** Build the Google consent URL the user opens in their browser. */
export function buildGoogleAuthUrl(params: GoogleAuthUrlParams): string {
    const url = buildAuthorizationUrl({
        authorizationEndpoint: AUTH_ENDPOINT,
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        scope: (params.scopes ?? FIREBASE_SETUP_SCOPES).join(" "),
        challenge: params.challenge,
        state: params.state
    });
    // Google extras: request a refresh token and always show the consent screen.
    return `${url}&access_type=offline&prompt=consent`;
}

export interface GoogleExchangeParams {
    code: string;
    verifier: string;
    clientId: string;
    redirectUri: string;
    /** Only "Web application" clients need a secret; Desktop clients omit it. */
    clientSecret?: string;
    fetch: OAuthFetch;
    /** Hard wall-clock deadline for the token request. */
    requestTimeoutMs?: number;
    /** Maximum token-response bytes accepted before cancellation. */
    maxResponseBytes?: number;
}

/** Marker for reviewed failure text that cannot contain OAuth secrets or provider prose. */
class SafeGoogleOAuthError extends Error {}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function safeHttpStatus(status: number): string {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "invalid";
}

type AccessTokenClassification =
    | { ok: true; token: string }
    | { ok: false; reason: "invalid" | "missing_access_token" };

function classifyAccessTokenResponse(value: unknown): AccessTokenClassification {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
        return { ok: false, reason: "invalid" };
    }
    try {
        const tokenProperty = Object.getOwnPropertyDescriptor(value, "access_token");
        if (
            !tokenProperty ||
            !Object.hasOwn(tokenProperty, "value") ||
            typeof tokenProperty.value !== "string" ||
            tokenProperty.value.length === 0
        ) {
            return { ok: false, reason: "missing_access_token" };
        }
        return { ok: true, token: tokenProperty.value };
    } catch {
        return { ok: false, reason: "invalid" };
    }
}

/** Exchange the authorization code for an access token. */
export async function exchangeCodeForToken(params: GoogleExchangeParams): Promise<string> {
    try {
        let body = buildTokenExchangeBody({
            tokenEndpoint: TOKEN_ENDPOINT,
            clientId: params.clientId,
            redirectUri: params.redirectUri,
            code: params.code,
            verifier: params.verifier
        });
        if (params.clientSecret) body += `&client_secret=${encodeURIComponent(params.clientSecret)}`;

        let text: string;
        try {
            text = await withOutboundTimeout(
                boundedInteger(params.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1, 30_000),
                async signal => {
                    const res = await params.fetch(TOKEN_ENDPOINT, {
                        method: "POST",
                        headers: { "Content-Type": "application/x-www-form-urlencoded" },
                        body,
                        signal,
                        redirect: "manual"
                    });
                    if (!res.ok) {
                        const status = safeHttpStatus(res.status);
                        await discardOutboundResponse(res);
                        throw new SafeGoogleOAuthError(`Google token exchange failed; http_status=${status}`);
                    }
                    return readBoundedResponseText(
                        res,
                        boundedInteger(params.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1, DEFAULT_MAX_RESPONSE_BYTES)
                    );
                }
            );
        } catch (error) {
            if (error instanceof SafeGoogleOAuthError) throw error;
            throw new SafeGoogleOAuthError(`Google token exchange failed; code=${safeOutboundErrorCode(error)}`);
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(text) as unknown;
        } catch {
            throw new SafeGoogleOAuthError("Google token response was invalid");
        }
        const tokenResponse = classifyAccessTokenResponse(parsed);
        if (!tokenResponse.ok && tokenResponse.reason === "invalid") {
            throw new SafeGoogleOAuthError("Google token response was invalid");
        }
        if (!tokenResponse.ok) {
            throw new SafeGoogleOAuthError("Google token response missing access_token");
        }
        return tokenResponse.token;
    } catch (error) {
        if (error instanceof SafeGoogleOAuthError) throw error;
        throw new SafeGoogleOAuthError("Google token exchange failed; details=omitted");
    }
}

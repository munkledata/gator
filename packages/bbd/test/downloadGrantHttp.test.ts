import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { RateLimiter } from "../src/api/auth";
import { DownloadGrantService } from "../src/api/downloadGrant";
import { defineContractOperation } from "../src/api/Operation";
import { buildDownloadGrantOperations } from "../src/api/operations/downloadGrantOperations";
import {
    authenticateFastifyRequest,
    getFastifyRequestAuth,
    mountFastify
} from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import type { AuthConfig } from "../src/api/execute";
import type { Logger } from "../src/core/logger";

const PASSWORD = "download-grant-test-password";
const KEY = Buffer.alloc(32, 0x4a);
const silent: Logger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
    child() {
        return this;
    }
};

function buildApp(options: { now: () => number; legacyQueryAuth?: boolean; limiter?: RateLimiter }): {
    app: FastifyInstance;
    grants: DownloadGrantService;
} {
    const auth: AuthConfig = {
        password: PASSWORD,
        legacyQueryAuth: options.legacyQueryAuth,
        rateLimiter: options.limiter
    };
    const grants = new DownloadGrantService({ key: KEY, now: options.now });
    const probe = defineContractOperation({
        name: "grant-auth-probe",
        method: "GET",
        path: "/api/v1/grant-auth-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.literal(true) }).strict(),
        handler: () => ({ ok: true as const })
    });
    const registry = new OperationRegistry()
        .registerAll(buildDownloadGrantOperations(grants))
        .register(probe);
    const app = Fastify();
    mountFastify(app, registry, { logger: silent, auth, downloadGrants: grants });

    // Mirrors a separately-mounted production byte route. Calling the normal auth helper again
    // proves the global hook's grant result is cached without exposing the token as a credential.
    app.get("/api/v1/attachment/:guid/download", async (request, reply) => {
        const state = authenticateFastifyRequest(request, auth);
        assert.equal(state, getFastifyRequestAuth(request));
        reply.header("Cache-Control", "private, max-age=86400");
        return {
            guid: (request.params as { guid: string }).guid,
            source: state.credentialSource,
            hasCredential: state.credential !== undefined,
            trusted: state.trusted,
            range: request.headers.range ?? null
        };
    });
    return { app, grants };
}

async function mint(app: FastifyInstance, resourceId = "attachment-123"): Promise<{ url: string; expiresAt: number }> {
    const response = await app.inject({
        method: "POST",
        url: "/api/v1/download-grants",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { target: "attachment-download", resourceId }
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    return response.json().data as { url: string; expiresAt: number };
}

test("authenticated clients mint relative scoped URLs reusable for GET, HEAD, and ranges", async () => {
    let now = 1_800_000_000_000;
    const { app } = buildApp({ now: () => now, legacyQueryAuth: false });
    try {
        const issued = await mint(app);
        assert.equal(issued.expiresAt, now + 120_000);
        assert.match(issued.url, /^\/api\/v1\/attachment\/attachment-123\/download\?downloadGrant=/);
        assert.doesNotMatch(issued.url, /[?&](?:password|guid|token)=/i);

        const first = await app.inject({ method: "GET", url: issued.url });
        assert.equal(first.statusCode, 200, first.body);
        assert.deepEqual(first.json(), {
            guid: "attachment-123",
            source: "download-grant",
            hasCredential: false,
            trusted: false,
            range: null
        });
        assert.equal(first.headers["cache-control"], "no-store", "the final hook overrides route caching");
        assert.equal(first.headers["referrer-policy"], "no-referrer");

        const head = await app.inject({ method: "HEAD", url: issued.url });
        assert.equal(head.statusCode, 200);
        assert.equal(head.body, "");

        const range = await app.inject({
            method: "GET",
            url: `${issued.url}&width=320&quality=80`,
            headers: { range: "bytes=10-19" }
        });
        assert.equal(range.statusCode, 200);
        assert.equal(range.json().range, "bytes=10-19");

        now = issued.expiresAt;
        const expired = await app.inject({ method: "GET", url: issued.url });
        assert.equal(expired.statusCode, 404);
        assert.equal(expired.headers["cache-control"], "no-store");
    } finally {
        await app.close();
    }
});

test("Authorization owns the decision and cannot downgrade to an otherwise valid grant", async () => {
    const { app } = buildApp({ now: () => 1_800_000_000_000 });
    try {
        const issued = await mint(app);
        const malformedHeader = await app.inject({
            method: "GET",
            url: issued.url,
            headers: { authorization: "Basic not-a-bearer-credential" }
        });
        assert.equal(malformedHeader.statusCode, 404);

        const wrongBearer = await app.inject({
            method: "GET",
            url: issued.url,
            headers: { authorization: "Bearer wrong-password" }
        });
        assert.equal(wrongBearer.statusCode, 404);

        const grantAlone = await app.inject({ method: "GET", url: issued.url });
        assert.equal(grantAlone.statusCode, 200);
    } finally {
        await app.close();
    }
});

test("invalid or mixed grants never fall back to query auth and never mutate the password limiter", async () => {
    const limiter = new RateLimiter(1, 60_000, () => 1_800_000_000_000);
    const { app } = buildApp({ now: () => 1_800_000_000_000, limiter });
    try {
        const issued = await mint(app);
        const tampered = issued.url.replace(/.$/, character => (character === "A" ? "B" : "A"));
        const invalid = await app.inject({ method: "GET", url: tampered });
        assert.equal(invalid.statusCode, 404);

        const mixed = await app.inject({
            method: "GET",
            url: `${issued.url}&password=${encodeURIComponent(PASSWORD)}`
        });
        assert.equal(mixed.statusCode, 404, "a grant-shaped request cannot fall back to a shared-password URL");

        const duplicate = await app.inject({
            method: "GET",
            url: `${issued.url}&downloadGrant=duplicate`
        });
        assert.equal(duplicate.statusCode, 404);

        const bearerStillWorks = await app.inject({
            method: "GET",
            url: "/api/v1/grant-auth-probe",
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(bearerStillWorks.statusCode, 200, "grant failures did not consume the one-attempt limiter");

        const nonByte = await app.inject({
            method: "GET",
            url: `/api/v1/grant-auth-probe?${issued.url.split("?")[1]}&token=${encodeURIComponent(PASSWORD)}`
        });
        assert.equal(nonByte.statusCode, 401, "a grant cannot authorize another API operation");
    } finally {
        await app.close();
    }
});

test("anonymous callers cannot mint grants and an unwired listener rejects grant-shaped requests", async () => {
    const now = () => 1_800_000_000_000;
    const { app } = buildApp({ now });
    try {
        const anonymousMint = await app.inject({
            method: "POST",
            url: "/api/v1/download-grants",
            payload: { target: "attachment-download", resourceId: "attachment-123" }
        });
        assert.equal(anonymousMint.statusCode, 401);
    } finally {
        await app.close();
    }

    const unwired = Fastify();
    const auth: AuthConfig = { password: PASSWORD };
    mountFastify(unwired, new OperationRegistry(), { logger: silent, auth });
    unwired.get("/api/v1/attachment/:guid/download", async () => ({ exposed: true }));
    try {
        const issued = new DownloadGrantService({ key: KEY, now }).issue("attachment-download", "attachment-123");
        const response = await unwired.inject({ method: "GET", url: issued.url });
        assert.equal(response.statusCode, 404);
    } finally {
        await unwired.close();
    }
});

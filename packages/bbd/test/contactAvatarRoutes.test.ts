import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mountContactAvatarRoutes } from "../src/api/contactAvatarRoutes";
import type { ContactsService, AvatarSize } from "../src/contacts/ContactsService";
import { RateLimiter } from "../src/api/auth";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const AVATAR_CSP = "default-src 'none'; sandbox";
const PASSWORD_HEADERS = { authorization: "Bearer pw" };

function assertAvatarSecurityHeaders(response: { headers: Record<string, number | string | string[] | undefined> }): void {
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["content-security-policy"], AVATAR_CSP);
    assert.equal(response.headers["referrer-policy"], "no-referrer");
}

function fakeContacts(avatars: Record<string, Buffer>) {
    const calls: { id: string; size: AvatarSize }[] = [];
    const contacts = {
        getAvatar: async (id: string, size: AvatarSize) => {
            calls.push({ id, size });
            return avatars[id] ?? null;
        }
    } as unknown as ContactsService;
    return { contacts, calls };
}

function buildApp(avatars: Record<string, Buffer>, rateLimiter?: RateLimiter) {
    const app = Fastify();
    const { contacts, calls } = fakeContacts(avatars);
    mountContactAvatarRoutes(app, { contacts, auth: { password: "pw", rateLimiter } });
    return { app, calls };
}

test("serves avatar bytes with the mime sniffed from magic bytes (PNG vs JPEG)", async () => {
    const { app } = buildApp({ png: PNG, jpg: JPEG });
    try {
        const png = await app.inject({ method: "GET", url: "/api/v1/contact/png/avatar", headers: PASSWORD_HEADERS });
        assert.equal(png.statusCode, 200);
        assert.equal(png.headers["content-type"], "image/png");
        assert.match(png.headers["cache-control"] as string, /max-age=86400/);
        assertAvatarSecurityHeaders(png);
        assert.deepEqual(png.rawPayload, PNG);

        const jpg = await app.inject({ method: "GET", url: "/api/v1/contact/jpg/avatar", headers: PASSWORD_HEADERS });
        assert.equal(jpg.headers["content-type"], "image/jpeg");
        assertAvatarSecurityHeaders(jpg);
        assert.deepEqual(jpg.rawPayload, JPEG);
    } finally {
        await app.close();
    }
});

test("size defaults to thumb; only an explicit size=full upgrades (junk stays thumb)", async () => {
    const { app, calls } = buildApp({ c1: JPEG });
    try {
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar", headers: PASSWORD_HEADERS });
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?size=full", headers: PASSWORD_HEADERS });
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?size=banana", headers: PASSWORD_HEADERS });
        assert.deepEqual(
            calls.map(c => c.size),
            ["thumb", "full", "thumb"]
        );
    } finally {
        await app.close();
    }
});

test("HEAD returns no body while preserving the avatar content and security headers", async () => {
    const { app, calls } = buildApp({ c1: JPEG });
    try {
        const response = await app.inject({ method: "HEAD", url: "/api/v1/contact/c1/avatar", headers: PASSWORD_HEADERS });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "image/jpeg");
        assert.equal(response.headers["cache-control"], "private, max-age=86400");
        assertAvatarSecurityHeaders(response);
        assert.equal(response.rawPayload.length, 0);
        assert.deepEqual(calls, [{ id: "c1", size: "thumb" }]);
    } finally {
        await app.close();
    }
});

test("bad password → 404 (no password oracle) and the contacts source is never touched", async () => {
    const { app, calls } = buildApp({ c1: JPEG });
    try {
        for (const headers of [undefined, { authorization: "Bearer wrong" }]) {
            const res = await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar", headers });
            assert.equal(res.statusCode, 404);
            assertAvatarSecurityHeaders(res);
        }
        assert.equal(calls.length, 0, "unauthorized requests must not probe contact ids");
    } finally {
        await app.close();
    }
});

test("unknown contact / no photo → 404, indistinguishable from the auth failure", async () => {
    const { app } = buildApp({});
    try {
        const authed = await app.inject({ method: "GET", url: "/api/v1/contact/nobody/avatar", headers: PASSWORD_HEADERS });
        const unauthed = await app.inject({
            method: "GET",
            url: "/api/v1/contact/nobody/avatar",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(authed.statusCode, 404);
        assert.equal(unauthed.statusCode, 404);
        assertAvatarSecurityHeaders(authed);
        assertAvatarSecurityHeaders(unauthed);
        assert.deepEqual(authed.json(), unauthed.json());
    } finally {
        await app.close();
    }
});

test("repeated bad passwords lock out with 403 (audit F8)", async () => {
    const { app } = buildApp({ c1: JPEG }, new RateLimiter(1, 60_000));
    try {
        const first = await app.inject({
            method: "GET",
            url: "/api/v1/contact/c1/avatar",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(first.statusCode, 404);
        assertAvatarSecurityHeaders(first);
        const locked = await app.inject({
            method: "GET",
            url: "/api/v1/contact/c1/avatar",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(locked.statusCode, 403);
        assertAvatarSecurityHeaders(locked);
        assert.equal(locked.json().error.type, "rate_limit");
    } finally {
        await app.close();
    }
});

test("an avatar-source failure retains the security headers on the error response", async () => {
    const app = Fastify();
    const contacts = {
        getAvatar: async () => {
            throw new Error("avatar source unavailable");
        }
    } as unknown as ContactsService;
    mountContactAvatarRoutes(app, { contacts, auth: { password: "pw" } });
    try {
        const response = await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar", headers: PASSWORD_HEADERS });
        assert.equal(response.statusCode, 500);
        assertAvatarSecurityHeaders(response);
    } finally {
        await app.close();
    }
});

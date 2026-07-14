import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mountContactAvatarRoutes } from "../src/api/contactAvatarRoutes";
import type { ContactsService, AvatarSize } from "../src/contacts/ContactsService";
import { RateLimiter } from "../src/api/auth";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);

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
        const png = await app.inject({ method: "GET", url: "/api/v1/contact/png/avatar?password=pw" });
        assert.equal(png.statusCode, 200);
        assert.equal(png.headers["content-type"], "image/png");
        assert.match(png.headers["cache-control"] as string, /max-age=86400/);
        assert.deepEqual(png.rawPayload, PNG);

        const jpg = await app.inject({ method: "GET", url: "/api/v1/contact/jpg/avatar?password=pw" });
        assert.equal(jpg.headers["content-type"], "image/jpeg");
        assert.deepEqual(jpg.rawPayload, JPEG);
    } finally {
        await app.close();
    }
});

test("size defaults to thumb; only an explicit size=full upgrades (junk stays thumb)", async () => {
    const { app, calls } = buildApp({ c1: JPEG });
    try {
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?password=pw" });
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?password=pw&size=full" });
        await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?password=pw&size=banana" });
        assert.deepEqual(
            calls.map(c => c.size),
            ["thumb", "full", "thumb"]
        );
    } finally {
        await app.close();
    }
});

test("bad password → 404 (no password oracle) and the contacts source is never touched", async () => {
    const { app, calls } = buildApp({ c1: JPEG });
    try {
        for (const url of ["/api/v1/contact/c1/avatar", "/api/v1/contact/c1/avatar?password=wrong"]) {
            const res = await app.inject({ method: "GET", url });
            assert.equal(res.statusCode, 404);
        }
        assert.equal(calls.length, 0, "unauthorized requests must not probe contact ids");
    } finally {
        await app.close();
    }
});

test("unknown contact / no photo → 404, indistinguishable from the auth failure", async () => {
    const { app } = buildApp({});
    try {
        const authed = await app.inject({ method: "GET", url: "/api/v1/contact/nobody/avatar?password=pw" });
        const unauthed = await app.inject({ method: "GET", url: "/api/v1/contact/nobody/avatar?password=wrong" });
        assert.equal(authed.statusCode, 404);
        assert.equal(unauthed.statusCode, 404);
        assert.deepEqual(authed.json(), unauthed.json());
    } finally {
        await app.close();
    }
});

test("repeated bad passwords lock out with 403 (audit F8)", async () => {
    const { app } = buildApp({ c1: JPEG }, new RateLimiter(1, 60_000));
    try {
        const first = await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?password=wrong" });
        assert.equal(first.statusCode, 404);
        const locked = await app.inject({ method: "GET", url: "/api/v1/contact/c1/avatar?password=wrong" });
        assert.equal(locked.statusCode, 403);
        assert.equal(locked.json().error.type, "rate_limit");
    } finally {
        await app.close();
    }
});

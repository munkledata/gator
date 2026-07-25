import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mountFirebaseSetupRoutes } from "../src/api/firebaseSetupRoutes";
import type { FirebaseSetupService } from "../src/notifications/fcm/FirebaseSetupService";

function fakeService() {
    const calls = {
        complete: [] as { code: string; state: string }[],
        errors: [] as string[]
    };
    const service = {
        complete: async (code: string, state: string) => {
            calls.complete.push({ code, state });
        },
        markError: (message: string) => {
            calls.errors.push(message);
        }
    } as unknown as FirebaseSetupService;
    return { service, calls };
}

function buildApp() {
    const { service, calls } = fakeService();
    const app = Fastify();
    mountFirebaseSetupRoutes(app, service);
    return { app, calls };
}

const LOOPBACK = "127.0.0.1";

test("a non-loopback caller gets a plain 404 and provisioning is never invoked (audit S12)", async () => {
    const { app, calls } = buildApp();
    try {
        const res = await app.inject({
            method: "GET",
            url: "/oauth/callback?code=abc&state=xyz",
            remoteAddress: "8.8.8.8"
        });
        assert.equal(res.statusCode, 404);
        assert.match(res.headers["content-type"] as string, /text\/plain/);
        assert.equal(calls.complete.length, 0, "off-host callers must not reach provisioning");
        assert.equal(calls.errors.length, 0);
    } finally {
        await app.close();
    }
});

test("loopback + code&state kicks off provisioning and returns the setup HTML with the security headers", async () => {
    const { app, calls } = buildApp();
    try {
        const res = await app.inject({
            method: "GET",
            url: "/oauth/callback?code=the-code&state=the-state",
            remoteAddress: LOOPBACK
        });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] as string, /text\/html/);
        assert.ok(res.headers["content-security-policy"], "CSP header present (audit S9)");
        assert.equal(res.headers["x-frame-options"], "DENY");
        assert.match(res.body, /setting up Firebase/i);
        assert.deepEqual(calls.complete, [{ code: "the-code", state: "the-state" }]);
        assert.equal(calls.errors.length, 0);
    } finally {
        await app.close();
    }
});

test("a rejecting complete() is swallowed: the browser still gets 200 + the setup page, no error surfaced", async () => {
    // The endpoint fires provisioning and forgets it (void … .catch(() => undefined)) because
    // it runs for minutes and reports progress over the socket. If complete() rejects, the
    // browser must NOT see a 500 — the catch keeps the fire-and-forget failure off the response.
    const calls = {
        complete: [] as { code: string; state: string }[],
        errors: [] as string[]
    };
    let rejected: () => void = () => undefined;
    const rejection = new Promise<void>(resolve => {
        rejected = resolve;
    });
    const service = {
        complete: async (code: string, state: string) => {
            calls.complete.push({ code, state });
            rejected();
            throw new Error("provisioning blew up");
        },
        markError: (message: string) => {
            calls.errors.push(message);
        }
    } as unknown as FirebaseSetupService;
    const app = Fastify();
    mountFirebaseSetupRoutes(app, service);
    try {
        const res = await app.inject({
            method: "GET",
            url: "/oauth/callback?code=the-code&state=the-state",
            remoteAddress: LOOPBACK
        });
        assert.equal(res.statusCode, 200, "a background provisioning failure must not fail the browser response");
        assert.match(res.headers["content-type"] as string, /text\/html/);
        assert.match(res.body, /setting up Firebase/i);
        assert.deepEqual(calls.complete, [{ code: "the-code", state: "the-state" }]);
        // Wait for the rejected promise to actually settle so an unhandled rejection would have
        // been raised by now; the .catch() must have absorbed it.
        await rejection;
        assert.equal(calls.errors.length, 0, "the fire-and-forget catch must not route through markError");
    } finally {
        await app.close();
    }
});

test("?error=access_denied renders the failure page and marks the error WITHOUT provisioning", async () => {
    const { app, calls } = buildApp();
    try {
        const res = await app.inject({
            method: "GET",
            url: "/oauth/callback?error=access_denied",
            remoteAddress: LOOPBACK
        });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] as string, /text\/html/);
        assert.match(res.body, /cancelled/i);
        assert.equal(calls.complete.length, 0, "a denied consent must not call complete()");
        assert.equal(calls.errors.length, 1);
        assert.match(calls.errors[0] ?? "", /access_denied/);
    } finally {
        await app.close();
    }
});

test("loopback but missing code/state → the 'something went wrong' page, no provisioning", async () => {
    const { app, calls } = buildApp();
    try {
        // code with no state, state with no code, and neither — all take the same branch.
        for (const query of ["?code=only-code", "?state=only-state", ""]) {
            const res = await app.inject({
                method: "GET",
                url: `/oauth/callback${query}`,
                remoteAddress: LOOPBACK
            });
            assert.equal(res.statusCode, 200, query);
            assert.match(res.headers["content-type"] as string, /text\/html/, query);
            assert.match(res.body, /Something went wrong/i, query);
        }
        assert.equal(calls.complete.length, 0, "incomplete callbacks must not provision");
        assert.equal(calls.errors.length, 0);
    } finally {
        await app.close();
    }
});

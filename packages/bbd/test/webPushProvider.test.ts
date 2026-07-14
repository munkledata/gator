import { test } from "node:test";
import assert from "node:assert/strict";
import { WebPushProvider, type WebPushTransport } from "../src/notifications/WebPushProvider";
import type { NotificationPayload, WebPushDevice } from "../src/notifications/types";

const device: WebPushDevice = {
    id: "d1",
    name: "Laptop",
    provider: "webpush",
    subscription: { endpoint: "https://push.example.com/sub/abc", keys: { p256dh: "pub", auth: "secret" } },
    createdAt: 0
};

const payload = (priority: "normal" | "high"): NotificationPayload => ({
    type: "new-message",
    data: { guid: "g1" },
    priority
});

/** A fake transport recording its arguments; resolves by default. */
function fakeTransport() {
    const calls: { subscription: unknown; body: string; opts: { urgency: string } }[] = [];
    const transport: WebPushTransport = async (subscription, body, opts) => {
        calls.push({ subscription, body, opts });
    };
    return { calls, transport };
}

test("send serializes the payload as JSON {type, data} and forwards the subscription + urgency", async () => {
    const t = fakeTransport();
    const provider = new WebPushProvider(t.transport);

    const r = await provider.send(device, payload("high"));
    assert.equal(r.ok, true);
    assert.equal(t.calls.length, 1);

    const call = t.calls[0]!;
    // The subscription passed through is the device's own subscription object.
    assert.equal(call.subscription, device.subscription);
    // Body is exactly JSON.stringify({ type, data }) — no priority leaks into the body.
    assert.deepEqual(JSON.parse(call.body), { type: "new-message", data: { guid: "g1" } });
    assert.equal(call.body, JSON.stringify({ type: "new-message", data: { guid: "g1" } }));
});

test("urgency mirrors the payload priority — high", async () => {
    const t = fakeTransport();
    const r = await new WebPushProvider(t.transport).send(device, payload("high"));
    assert.equal(r.ok, true);
    assert.equal(t.calls[0]!.opts.urgency, "high");
});

test("urgency mirrors the payload priority — normal", async () => {
    const t = fakeTransport();
    const r = await new WebPushProvider(t.transport).send(device, payload("normal"));
    assert.equal(r.ok, true);
    assert.equal(t.calls[0]!.opts.urgency, "normal");
});

test("a transport rejection comes back as err(...) rather than throwing across the boundary", async () => {
    const boom = new Error("push endpoint 410 gone");
    const provider = new WebPushProvider(async () => {
        throw boom;
    });

    const r = await provider.send(device, payload("normal"));
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.error, boom);
});

test("a non-Error thrown value is normalized to an Error in the err result", async () => {
    const provider = new WebPushProvider(async () => {
        throw "string failure";
    });

    const r = await provider.send(device, payload("high"));
    assert.equal(r.ok, false);
    assert.ok(r.ok === false && r.error instanceof Error);
    assert.equal(r.ok === false && r.error.message, "string failure");
});

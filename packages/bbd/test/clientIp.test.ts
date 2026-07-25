import { test } from "node:test";
import assert from "node:assert/strict";
import { clientIpForRateLimit } from "../src/api/auth";

// The rate-limit key resolver (audit S3): behind a loopback reverse proxy (Caddy/zrok) every
// remote client's TCP peer is 127.0.0.1, so the limiter must key on the client IP the proxy
// records in X-Forwarded-For — while refusing to let a client pick its own key by spoofing XFF.

test("a direct (non-loopback) peer is the client; its XFF is ignored (can't self-spoof)", () => {
    assert.equal(clientIpForRateLimit("203.0.113.7", undefined), "203.0.113.7");
    assert.equal(clientIpForRateLimit("203.0.113.7", "1.2.3.4"), "203.0.113.7");
});

test("behind a loopback proxy, the client IP comes from X-Forwarded-For", () => {
    assert.equal(clientIpForRateLimit("127.0.0.1", "203.0.113.9"), "203.0.113.9");
    assert.equal(clientIpForRateLimit("::1", "203.0.113.9"), "203.0.113.9");
    assert.equal(clientIpForRateLimit("::ffff:127.0.0.1", "203.0.113.9"), "203.0.113.9");
});

test("a client-spoofed left-most XFF cannot choose the key (proxy appends the true client on the right)", () => {
    // Attacker pre-seeds "X-Forwarded-For: 9.9.9.9"; the proxy appends the real peer.
    assert.equal(clientIpForRateLimit("127.0.0.1", "9.9.9.9, 203.0.113.9"), "203.0.113.9");
    // Attacker tries to frame a victim's IP — still keyed on the real (right-most) client.
    assert.equal(clientIpForRateLimit("127.0.0.1", "198.51.100.1, 203.0.113.9"), "203.0.113.9");
    // Attacker pads with fake loopback hops — the right-most NON-loopback still wins.
    assert.equal(clientIpForRateLimit("127.0.0.1", "127.0.0.1, 203.0.113.9"), "203.0.113.9");
});

test("distinct clients get distinct keys — one attacker can't lock everyone out (the S3 bug)", () => {
    assert.notEqual(
        clientIpForRateLimit("127.0.0.1", "203.0.113.1"),
        clientIpForRateLimit("127.0.0.1", "203.0.113.2")
    );
});

test("a genuine local request (loopback peer, no XFF) keys on loopback", () => {
    assert.equal(clientIpForRateLimit("127.0.0.1", undefined), "127.0.0.1");
});

test("an XFF containing only loopback hops falls back to the loopback peer", () => {
    // XFF is present but every hop is loopback: the right-to-left scan finds no non-loopback
    // candidate and must fall through to the peer, distinct from the no-XFF fallback above.
    assert.equal(clientIpForRateLimit("127.0.0.1", "127.0.0.1"), "127.0.0.1");
    assert.equal(clientIpForRateLimit("127.0.0.1", "::1, 127.0.0.1"), "127.0.0.1");
});

test("XFF surfaced as an array (multiple headers) is handled", () => {
    assert.equal(clientIpForRateLimit("127.0.0.1", ["9.9.9.9", "203.0.113.9"]), "203.0.113.9");
});

test("an IPv4-mapped IPv6 XFF entry is normalized", () => {
    assert.equal(clientIpForRateLimit("127.0.0.1", "::ffff:203.0.113.9"), "203.0.113.9");
});

test("missing/empty peer -> 'global', never throws", () => {
    assert.equal(clientIpForRateLimit(undefined, undefined), "global");
    assert.equal(clientIpForRateLimit("", "203.0.113.9"), "global");
});

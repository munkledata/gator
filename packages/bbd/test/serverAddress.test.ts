import { test } from "node:test";
import assert from "node:assert/strict";
import { isInsecurePublicUrl, assertSecureServerAddress, isSecureServerAddress } from "../src/config/serverAddress";

test("https public URLs are allowed", () => {
    assert.equal(isInsecurePublicUrl("https://my.ddns.net:1234"), false);
    assert.equal(isInsecurePublicUrl("https://bluebubbles.example.com"), false);
});

test("http public URLs are rejected", () => {
    assert.equal(isInsecurePublicUrl("http://my.ddns.net:1234"), true);
    assert.equal(isInsecurePublicUrl("http://1.2.3.4:1234"), true);
    assert.equal(isInsecurePublicUrl("http://not a url"), true);
});

test("http loopback / private-LAN URLs are allowed (the LAN-URL case)", () => {
    assert.equal(isInsecurePublicUrl("http://localhost:1234"), false);
    assert.equal(isInsecurePublicUrl("http://127.0.0.1:1234"), false);
    assert.equal(isInsecurePublicUrl("http://192.168.1.50:1234"), false);
    assert.equal(isInsecurePublicUrl("http://10.0.0.5:1234"), false);
    assert.equal(isInsecurePublicUrl("http://172.16.4.2:1234"), false);
    // IPv6 loopback — the bracketed form must be unwrapped and matched against ::1.
    assert.equal(isInsecurePublicUrl("http://[::1]:1234"), false);
});

test("172.16.0.0/12 boundary: addresses just outside the private range are public", () => {
    // Inside the range stays allowed (the low and high edges of the block).
    assert.equal(isInsecurePublicUrl("http://172.16.0.1:1234"), false);
    assert.equal(isInsecurePublicUrl("http://172.31.255.254:1234"), false);
    // Just outside the block on either side must be treated as insecure public hosts.
    assert.equal(isInsecurePublicUrl("http://172.15.0.1:1234"), true);
    assert.equal(isInsecurePublicUrl("http://172.32.0.1:1234"), true);
});

test("non-address values are ignored", () => {
    assert.equal(isInsecurePublicUrl(undefined), false);
    assert.equal(isInsecurePublicUrl(""), false);
    assert.equal(isInsecurePublicUrl("https://x"), false);
});

test("assertSecureServerAddress throws only for insecure public URLs", () => {
    assert.throws(() => assertSecureServerAddress("http://public.example.com"));
    assert.doesNotThrow(() => assertSecureServerAddress("https://public.example.com"));
    assert.doesNotThrow(() => assertSecureServerAddress("http://localhost:1234"));
});

test("persisted server addresses reject query and fragment components", () => {
    for (const value of [
        "https://public.example.test?password=private",
        "https://public.example.test/path?guid=private",
        "https://public.example.test/?token=private",
        "https://public.example.test/?downloadGrant=temporary",
        "https://public.example.test?",
        "https://public.example.test#private",
        "http://192.168.1.50:1234/?password=private"
    ]) {
        assert.equal(isSecureServerAddress(value), false, value);
    }

    assert.equal(isSecureServerAddress("https://public.example.test/path"), true);
    assert.equal(isSecureServerAddress("http://192.168.1.50:1234/path"), true);
});

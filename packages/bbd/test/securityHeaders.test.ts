import { test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyReply } from "fastify";
import { setSecurityHeaders } from "../src/api/securityHeaders";

/** Minimal reply fake that just records what was set. */
function fakeReply() {
    const headers: Record<string, string> = {};
    const reply = {
        header(name: string, value: string) {
            headers[name] = value;
            return reply;
        }
    };
    return { reply: reply as unknown as FastifyReply, headers };
}

test("setSecurityHeaders sets the full header set for served HTML (audit S9)", () => {
    const { reply, headers } = fakeReply();
    setSecurityHeaders(reply);
    assert.equal(typeof headers["Content-Security-Policy"], "string");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["X-Frame-Options"], "DENY");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
});

test("the CSP is tight: no inline/eval scripts, no framing, no foreign connects", () => {
    const { reply, headers } = fakeReply();
    setSecurityHeaders(reply);
    const csp = headers["Content-Security-Policy"]!;
    const directives = new Map(
        csp.split(";").map(d => {
            const [name, ...rest] = d.trim().split(/\s+/);
            return [name!, rest.join(" ")] as const;
        })
    );
    assert.equal(directives.get("default-src"), "'self'");
    // Scripts strictly same-origin — the whole point of replacing file:// integrity.
    assert.equal(directives.get("script-src"), "'self'");
    assert.doesNotMatch(csp, /unsafe-eval/);
    assert.doesNotMatch(directives.get("script-src")!, /unsafe-inline/);
    // Styles may be inline (Mantine injects <style> elements at runtime), but only from our origin.
    assert.equal(directives.get("style-src"), "'self' 'unsafe-inline'");
    assert.equal(directives.get("connect-src"), "'self'");
    assert.equal(directives.get("object-src"), "'none'");
    assert.equal(directives.get("base-uri"), "'self'");
    assert.equal(directives.get("form-action"), "'self'");
    assert.equal(directives.get("frame-ancestors"), "'none'");
});

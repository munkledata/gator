import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { startBbdBackend } from "../src/backend";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

const hasOpenssl = (() => {
    try {
        execFileSync("openssl", ["version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
})();

/** GET over HTTPS, ignoring the self-signed cert (we only verify the listener serves TLS). */
function httpsGet(url: string): Promise<{ status: number }> {
    return new Promise(resolve => {
        https
            .get(url, { rejectUnauthorized: false }, res => {
                res.resume();
                resolve({ status: res.statusCode ?? 0 });
            })
            .on("error", () => resolve({ status: 0 }));
    });
}

/**
 * Boots the REAL composition root (startBbdBackend) over a real loopback socket and
 * exercises the wired auth, not just components in isolation — the gap the audit flagged
 * (no test imported backend.ts, so "tested but never mounted" controls were invisible).
 */
test("composition root boots; ping/health open, password + local-token trusted, anon rejected", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-smoke-"));
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"), // absent chat.db -> read path degrades gracefully
        port: 0, // OS-assigned free port
        password: "smoke-pass-123",
        localAuthToken: "smoke-local-token",
        logger: silent
    });
    try {
        const base = `http://127.0.0.1:${running.port}`;

        // Liveness probes are open.
        assert.equal((await fetch(`${base}/api/v1/ping`)).status, 200);
        const health = (await (await fetch(`${base}/api/v1/health`)).json()) as { ok: boolean; degraded: boolean };
        assert.equal(health.ok, true);
        assert.equal(health.degraded, true, "read path degraded without chat.db");

        // Auth-gated op: anonymous -> 401.
        assert.equal((await fetch(`${base}/api/v1/config`)).status, 401);
        // Loopback IP alone is NOT trusted (audit S1).
        // (the request above already came from 127.0.0.1 and still got 401)

        // Correct password (Bearer header) -> 200, secrets stripped.
        const withPw = await fetch(`${base}/api/v1/config`, { headers: { authorization: "Bearer smoke-pass-123" } });
        assert.equal(withPw.status, 200);
        const cfg = (await withPw.json()) as { data: Record<string, unknown> };
        assert.equal(cfg.data.password, undefined, "password not leaked");

        // Local-trust token -> 200 without a password.
        const withTok = await fetch(`${base}/api/v1/config`, { headers: { "x-bbd-local-auth": "smoke-local-token" } });
        assert.equal(withTok.status, 200);

        // The loopback (withUi:true) listener still mounts the OAuth callback for the local
        // Firebase setup flow — a missing code yields the "something went wrong" page, NOT a 404
        // (which would mean the route is absent). This proves withUi:true still serves it while
        // the tunnel/TLS (withUi:false) listeners do not (audit F17).
        const callback = await fetch(`${base}/oauth/callback`);
        assert.equal(callback.status, 200, "OAuth callback is mounted on the local UI listener");

        // The daemon surfaces the shell-only settings it reports to the Electron host in its
        // `ready` message (dock/window/OS behaviors the shell applies). Default config → all false.
        assert.deepEqual(running.shellSettings, { hideDockIcon: false, startMinimized: false, autoLockMac: false });
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// audit 2026-07-30. `auth.password` used to be a boot-time snapshot of config.password, so
// rotating a compromised password left the RUNNING daemon still accepting the old one until the
// next restart — silently, with no signal that the revocation hadn't taken. This was confirmed
// live on production: after the rotation the leaked password still returned 200. Rotation must
// be effective immediately, and the old credential must stop working.
test("rotating the password takes effect immediately on the running daemon (no restart)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rotate-"));
    const store = new DrizzleConfigStore(path.join(dir, "config.db"));
    await store.setConfig({ password: "original-pass-123" });
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        // NOTE: no `password` option — the daemon must read it from the store, as in production.
        localAuthToken: "rotate-local-token",
        logger: silent
    });
    try {
        const base = `http://127.0.0.1:${running.port}`;
        const get = (pw: string) => fetch(`${base}/api/v1/config`, { headers: { authorization: `Bearer ${pw}` } });

        assert.equal((await get("original-pass-123")).status, 200, "original password works");

        // Rotate through the REAL production path: the local-trusted admin `set-config` channel,
        // which is how the dashboard persists a new password.
        const rotate = await fetch(`${base}/api/v1/admin/command`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "rotate-local-token" },
            body: JSON.stringify({ channel: "set-config", data: { password: "rotated-pass-456" } })
        });
        assert.equal(rotate.status, 200, "admin set-config accepted over the trusted local channel");

        assert.equal((await get("rotated-pass-456")).status, 200, "new password works right away");
        assert.equal(
            (await get("original-pass-123")).status,
            401,
            "the OLD password must be revoked immediately — a stale snapshot would still accept it"
        );
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("misconfigured Let's Encrypt (no email) falls back to self-signed instead of crashing the daemon", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tlsfallback-"));
    const tlsPort = 18445;
    try {
        // tlsMode=letsencrypt with no acmeEmail/domain — issuance must fail, but boot must not.
        await new DrizzleConfigStore(path.join(dir, "config.db")).setConfig({
            tlsEnabled: true,
            tlsMode: "letsencrypt",
            tlsPort
        });
        const running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "smoke-pass-123",
            logger: silent
        });
        try {
            // Daemon booted (no throw) and the HTTPS listener is up on the self-signed fallback.
            assert.equal((await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/ping`)).status, 200);
        } finally {
            await running.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("built-in TLS listener serves HTTPS when enabled (audit S4 / restored self-signed cert)", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tls-"));
    const tlsPort = 18443;
    try {
        // Pre-seed config so the daemon brings up the TLS listener on boot.
        await new DrizzleConfigStore(path.join(dir, "config.db")).setConfig({ tlsEnabled: true, tlsPort });

        const running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "smoke-pass-123",
            logger: silent
        });
        try {
            // ping is open and now answered over HTTPS on the TLS port.
            const ping = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/ping`);
            assert.equal(ping.status, 200, "TLS listener answers ping over HTTPS");
            // auth still enforced on the TLS endpoint.
            const cfg = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/config`);
            assert.equal(cfg.status, 401, "auth enforced over TLS");
            // The OAuth callback is a LOCAL-UI-ONLY surface: the TLS/tunnel listeners mount
            // withUi:false, so /oauth/callback must be ABSENT (404) here — not the 200 the
            // loopback UI listener serves (audit F17). If this listener ever mounted it, the
            // unauthenticated callback (whose isLoopback guard is meaningless for same-host
            // tunnel traffic) would be reachable through the public endpoint.
            const callback = await httpsGet(`https://127.0.0.1:${tlsPort}/oauth/callback`);
            assert.equal(callback.status, 404, "OAuth callback is NOT mounted on the withUi:false TLS listener");
        } finally {
            await running.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("toggling Hide Dock Icon at runtime pushes updated shell settings to the host (#105)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-dock-"));
    const pushed: Array<{ hideDockIcon: boolean }> = [];
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "smoke-pass-123",
        localAuthToken: "smoke-local-token",
        logger: silent,
        onShellSettingsChanged: s => pushed.push({ hideDockIcon: s.hideDockIcon })
    });
    try {
        const base = `http://127.0.0.1:${running.port}`;
        assert.equal(running.shellSettings.hideDockIcon, false, "starts shown");

        // Flip the toggle through the REAL admin set-config path (local-trusted, exactly like the UI).
        const setHidden = await fetch(`${base}/api/v1/admin/command`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ channel: "set-config", data: { hide_dock_icon: true } })
        });
        assert.equal(setHidden.status, 200, "set-config accepted on the local-trusted channel");
        // The daemon pushed the new shell settings so the shell hides the Dock live — no relaunch.
        assert.deepEqual(pushed, [{ hideDockIcon: true }]);

        // Flipping it back pushes hideDockIcon:false so the shell un-hides the Dock.
        await fetch(`${base}/api/v1/admin/command`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ channel: "set-config", data: { hide_dock_icon: false } })
        });
        assert.deepEqual(pushed, [{ hideDockIcon: true }, { hideDockIcon: false }]);
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

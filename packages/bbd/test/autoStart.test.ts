import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoStartService, AUTO_START_LABEL, type AutoStartFs } from "../src/host-platform/autoStart";
import type { Logger } from "../src/core/logger";

// A no-op logger whose child() returns itself — enough for the service under test.
const nullLogger: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return nullLogger; }
};

/** In-memory AutoStartFs that records every call and backs `exists` with a Set of paths. */
function fakeFs(present: string[] = []) {
    const files = new Set(present);
    const writes: { path: string; content: string }[] = [];
    const removed: string[] = [];
    const mkdirs: string[] = [];
    const fs: AutoStartFs = {
        mkdir: async dir => void mkdirs.push(dir),
        writeFile: async (path, content) => { files.add(path); writes.push({ path, content }); },
        remove: async path => { files.delete(path); removed.push(path); },
        exists: async path => files.has(path)
    };
    return { fs, writes, removed, mkdirs, files };
}

const AGENT_DIR = "/Users/x/Library/LaunchAgents";
const PLIST = `${AGENT_DIR}/${AUTO_START_LABEL}.plist`;

test("login-item writes a plist that starts at login WITHOUT crash-restart (KeepAlive false)", async () => {
    const f = fakeFs();
    const svc = new AutoStartService({ programPath: "/Applications/Gator.app/Contents/MacOS/Gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("login-item");
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0]!.path, PLIST);
    assert.deepEqual(f.mkdirs, [AGENT_DIR]);
    assert.match(f.writes[0]!.content, /<string>\/Applications\/Gator\.app\/Contents\/MacOS\/Gator<\/string>/);
    assert.match(f.writes[0]!.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(f.writes[0]!.content, /<key>KeepAlive<\/key>\s*<false\/>/);
});

test("unset removes an installed plist", async () => {
    const f = fakeFs([PLIST]);
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("unset");
    assert.deepEqual(f.removed, [PLIST]);
    assert.equal(f.writes.length, 0);
});

test("unset on a server that never had auto-start is a no-op (no remove, no error)", async () => {
    const f = fakeFs();
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("unset");
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.writes, []);
});

test("no program path (headless/dev, BBD_APP_EXE unset) disables the feature — nothing is written", async () => {
    const f = fakeFs();
    const svc = new AutoStartService({ programPath: undefined, logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("login-item");
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.mkdirs, []);
});

test("enable is best-effort: a failing writeFile is swallowed, apply() never throws (daemon can't crash on config change)", async () => {
    const f = fakeFs();
    const boom = new Error("EACCES: permission denied, open plist");
    f.fs.writeFile = async () => { throw boom; };
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    // Would reject if the try/catch in apply() were removed; must resolve to undefined instead.
    await assert.doesNotReject(() => svc.apply("login-item"));
    assert.equal(await svc.apply("login-item"), undefined);
});

test("disable is best-effort: a failing remove is swallowed, apply('unset') never throws", async () => {
    const f = fakeFs([PLIST]);
    f.fs.remove = async () => { throw new Error("EIO: i/o error removing plist"); };
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await assert.doesNotReject(() => svc.apply("unset"));
});

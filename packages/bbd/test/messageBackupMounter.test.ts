import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    FolderMounter,
    SmbMounter,
    escapeAppleScriptString,
    normalizeSmbUrl,
    type SmbMounterIo
} from "../src/message-backup/SmbMounter";

// ---------- helpers ----------

/** Fake AppleScript runner + io capturing every call. */
function makeFakes(
    opts: {
        mountOutput?: string;
        osascriptResult?: string;
        osascriptError?: string;
        statFails?: Set<string>;
        statHangs?: Set<string>;
        mountExecFails?: boolean;
    } = {}
) {
    const calls: { scripts: string[]; execs: string[][]; stats: string[] } = { scripts: [], execs: [], stats: [] };
    const runner = {
        async run(script: string): Promise<string> {
            calls.scripts.push(script);
            if (opts.osascriptError) throw new Error(opts.osascriptError);
            return opts.osascriptResult ?? "/Volumes/share\n";
        }
    };
    const io: SmbMounterIo = {
        async exec(cmd, args) {
            calls.execs.push([cmd, ...args]);
            if (cmd === "mount") {
                if (opts.mountExecFails) throw new Error("mount: command failed");
                return opts.mountOutput ?? "";
            }
            return "";
        },
        stat(p) {
            calls.stats.push(p);
            // A mounted-but-hung share: the health probe never resolves (relies on the timeout).
            if (opts.statHangs?.has(p)) return new Promise<void>(() => {});
            if (opts.statFails?.has(p)) return Promise.reject(new Error("stale"));
            return Promise.resolve();
        }
    };
    return { runner, io, calls };
}

// ---------- url + escaping ----------

test("normalizeSmbUrl accepts smb://, //, and Windows \\\\ forms", () => {
    assert.equal(normalizeSmbUrl("smb://nas/backups"), "smb://nas/backups");
    assert.equal(normalizeSmbUrl("//nas/backups/"), "smb://nas/backups");
    assert.equal(normalizeSmbUrl("\\\\nas\\backups"), "smb://nas/backups");
    assert.throws(() => normalizeSmbUrl("   "), /No SMB share address/);
});

test("escapeAppleScriptString escapes backslashes and quotes", () => {
    assert.equal(escapeAppleScriptString('pa"ss\\word'), 'pa\\"ss\\\\word');
});

// ---------- SmbMounter ----------

test("mounts with credentials in the script text (stdin), never in exec argv", async () => {
    const f = makeFakes();
    const mounter = new SmbMounter({
        url: "//nas/backups",
        username: "gator",
        password: 'p"w\\d',
        runner: f.runner,
        io: f.io
    });
    const handle = await mounter.prepare();

    assert.equal(handle.root, "/Volumes/share");
    assert.equal(f.calls.scripts.length, 1);
    const script = f.calls.scripts[0]!;
    assert.ok(script.includes('mount volume "smb://nas/backups"'), script);
    assert.ok(script.includes('as user name "gator"'), script);
    assert.ok(script.includes('with password "p\\"w\\\\d"'), script);
    // The password appears in NO exec argv (process-list safety).
    assert.ok(f.calls.execs.every(argv => argv.every(a => !a.includes("w\\d"))), JSON.stringify(f.calls.execs));
});

test("cleanup unmounts what we mounted; a pre-existing healthy mount is reused and left alone", async () => {
    // Case 1: we mounted → cleanup runs diskutil unmount.
    const f1 = makeFakes();
    const h1 = await new SmbMounter({ url: "//nas/backups", username: "u", password: "p", runner: f1.runner, io: f1.io }).prepare();
    await h1.cleanup();
    assert.deepEqual(f1.calls.execs.at(-1), ["diskutil", "unmount", "/Volumes/share"]);

    // Case 2: already mounted (user's Finder mount) → reused, no osascript, cleanup is a no-op.
    const f2 = makeFakes({ mountOutput: "//gator@nas/backups on /Volumes/backups (smbfs, nodev, nosuid)\n" });
    const h2 = await new SmbMounter({ url: "smb://NAS/Backups", username: "u", password: "p", runner: f2.runner, io: f2.io }).prepare();
    assert.equal(h2.root, "/Volumes/backups");
    assert.equal(f2.calls.scripts.length, 0, "no mount attempted");
    await h2.cleanup();
    assert.ok(!f2.calls.execs.some(argv => argv[0] === "diskutil"), "user's mount must not be unmounted");
});

test("a stale pre-existing mount is force-unmounted and remounted", async () => {
    const f = makeFakes({
        mountOutput: "//gator@nas/backups on /Volumes/backups (smbfs)\n",
        statFails: new Set(["/Volumes/backups"])
    });
    const handle = await new SmbMounter({ url: "//nas/backups", username: "u", password: "p", runner: f.runner, io: f.io }).prepare();

    assert.ok(f.calls.execs.some(argv => argv.join(" ") === "diskutil unmount force /Volumes/backups"));
    assert.equal(f.calls.scripts.length, 1, "remounted fresh");
    assert.equal(handle.root, "/Volumes/share");
});

test("a mounted-but-hung share (health probe never returns) is treated as stale via the timeout", async () => {
    const f = makeFakes({
        mountOutput: "//gator@nas/backups on /Volumes/backups (smbfs)\n",
        statHangs: new Set(["/Volumes/backups"])
    });
    const handle = await new SmbMounter({
        url: "//nas/backups",
        username: "u",
        password: "p",
        runner: f.runner,
        io: f.io,
        probeTimeoutMs: 5
    }).prepare();

    // The probe was attempted, timed out, and the hung mount was force-unmounted + remounted.
    assert.ok(f.calls.stats.includes("/Volumes/backups"), "health probe should have run");
    assert.ok(f.calls.execs.some(argv => argv.join(" ") === "diskutil unmount force /Volumes/backups"));
    assert.equal(f.calls.scripts.length, 1, "remounted fresh");
    assert.equal(handle.root, "/Volumes/share");
});

test("a failed `mount` listing still leads to a successful fresh mount", async () => {
    const f = makeFakes({ mountExecFails: true });
    const handle = await new SmbMounter({
        url: "//nas/backups",
        username: "u",
        password: "p",
        runner: f.runner,
        io: f.io
    }).prepare();

    // The `mount` probe threw → no existing mount detected → prepare falls through to a fresh mount.
    assert.ok(f.calls.execs.some(argv => argv[0] === "mount"), "mount listing was attempted");
    assert.equal(f.calls.scripts.length, 1, "mounted fresh after the failed listing");
    assert.equal(handle.root, "/Volumes/share");
});

test("wrong credentials / network down surfaces the osascript error with the share url", async () => {
    const f = makeFakes({ osascriptError: "The operation couldn't be completed. (error -5000)" });
    const mounter = new SmbMounter({ url: "//nas/backups", username: "u", password: "bad", runner: f.runner, io: f.io });
    await assert.rejects(() => mounter.prepare(), /Could not connect to smb:\/\/nas\/backups.*-5000/);
});

test("an unexpected osascript result (not a path) is rejected", async () => {
    const f = makeFakes({ osascriptResult: "true\n" });
    const mounter = new SmbMounter({ url: "//nas/backups", username: "u", password: "p", runner: f.runner, io: f.io });
    await assert.rejects(() => mounter.prepare(), /Unexpected mount result/);
});

// ---------- FolderMounter ----------

test("FolderMounter validates existence, dir-ness, and writability", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-mount-"));
    try {
        const good = path.join(root, "dest");
        mkdirSync(good);
        const handle = await new FolderMounter(good).prepare();
        assert.equal(handle.root, good);
        await handle.cleanup(); // no-op

        await assert.rejects(() => new FolderMounter("").prepare(), /No backup folder/);
        await assert.rejects(() => new FolderMounter(path.join(root, "missing")).prepare(), /does not exist/);

        const file = path.join(root, "a-file");
        writeFileSync(file, "x");
        await assert.rejects(() => new FolderMounter(file).prepare(), /not a folder/);

        const locked = path.join(root, "locked");
        mkdirSync(locked);
        chmodSync(locked, 0o500);
        try {
            await assert.rejects(() => new FolderMounter(locked).prepare(), /not writable/);
        } finally {
            chmodSync(locked, 0o700);
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

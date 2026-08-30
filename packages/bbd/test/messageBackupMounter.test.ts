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
            if (cmd === "/sbin/mount") {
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

test("normalizeSmbUrl retains every existing credential-free address form", () => {
    const accepted = [
        ["smb://nas/backups", "smb://nas/backups"],
        [" //nas/backups/ ", "smb://nas/backups"],
        ["\\\\nas\\backups", "smb://nas/backups"],
        ["nas/backups", "smb://nas/backups"],
        ["nas", "smb://nas"],
        ["smb://nas/", "smb://nas"],
        ["SMB://NAS:445/Backup Folder/Nightly/", "smb://NAS:445/Backup Folder/Nightly"],
        ["smb://[2001:db8::1]/backups", "smb://[2001:db8::1]/backups"],
        ["smb://nas/share/@archive", "smb://nas/share/@archive"],
        ["smb://nas/%3Fencoded-path-byte", "smb://nas/%3Fencoded-path-byte"]
    ] as const;

    for (const [input, normalized] of accepted) assert.equal(normalizeSmbUrl(input), normalized, input);
    assert.throws(
        () => normalizeSmbUrl("   "),
        error => error instanceof Error && error.message === "No SMB share address is configured."
    );
});

test("unsafe SMB addresses fail synchronously before runner or mount probing", () => {
    const privateCanary = "SMB_URL_PASSWORD_CANARY_4fd1";
    const passwordCanary = "SMB_OPTION_PASSWORD_CANARY_98a2";
    const rejected = [
        `smb://user:${privateCanary}@nas/share`,
        `//user:${privateCanary}@nas/share`,
        "smb://@nas/share",
        "smb://user%40nas/share",
        `smb://user%3A${privateCanary}%40nas/share`,
        `smb://nas/share?token=${privateCanary}`,
        `smb://nas/share#${privateCanary}`,
        `smb://nas/share\n${privateCanary}`,
        `smb://nas/share\r${privateCanary}`,
        `smb://nas/share\u0000${privateCanary}`,
        "https://nas/share",
        "file:///Users/private/backups",
        "ftp://nas/share",
        "/Users/private/backups",
        "\\Users\\private\\backups",
        "smb://[broken/share",
        "smb://nas%2Elocal/share",
        "smb://"
    ];

    for (const url of rejected) {
        const f = makeFakes({
            osascriptError: `SMB_RUNNER_ERROR_CANARY /Users/private/${privateCanary}`,
            osascriptResult: `SMB_RESULT_CANARY /Volumes/${privateCanary}`
        });
        let thrown: unknown;
        try {
            new SmbMounter({
                url,
                username: `user-${privateCanary}`,
                password: passwordCanary,
                runner: f.runner,
                io: f.io
            });
        } catch (error) {
            thrown = error;
        }

        assert.ok(thrown instanceof Error, `${url} must throw synchronously`);
        assert.equal(thrown.message, "The SMB share address is invalid.");
        const retained = `${String(thrown)} ${JSON.stringify(thrown)}`;
        for (const canary of [privateCanary, passwordCanary, url]) {
            assert.equal(retained.includes(canary), false, `error retained private input for ${url}`);
        }
        assert.deepEqual(f.calls, { scripts: [], execs: [], stats: [] }, "rejection must precede all I/O");
    }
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
    assert.ok(
        f.calls.execs.every(argv => argv.every(a => !a.includes("w\\d"))),
        JSON.stringify(f.calls.execs)
    );
});

test("cleanup unmounts what we mounted; a pre-existing healthy mount is reused and left alone", async () => {
    // Case 1: we mounted → cleanup runs diskutil unmount.
    const f1 = makeFakes();
    const h1 = await new SmbMounter({
        url: "//nas/backups",
        username: "u",
        password: "p",
        runner: f1.runner,
        io: f1.io
    }).prepare();
    await h1.cleanup();
    assert.deepEqual(f1.calls.execs.at(-1), ["/usr/sbin/diskutil", "unmount", "/Volumes/share"]);

    // Case 2: already mounted (user's Finder mount) → reused, no osascript, cleanup is a no-op.
    const f2 = makeFakes({ mountOutput: "//gator@nas/backups on /Volumes/backups (smbfs, nodev, nosuid)\n" });
    const h2 = await new SmbMounter({
        url: "smb://NAS/Backups",
        username: "u",
        password: "p",
        runner: f2.runner,
        io: f2.io
    }).prepare();
    assert.equal(h2.root, "/Volumes/backups");
    assert.equal(f2.calls.scripts.length, 0, "no mount attempted");
    await h2.cleanup();
    assert.ok(!f2.calls.execs.some(argv => argv[0] === "/usr/sbin/diskutil"), "user's mount must not be unmounted");
});

test("a stale pre-existing mount is force-unmounted and remounted", async () => {
    const f = makeFakes({
        mountOutput: "//gator@nas/backups on /Volumes/backups (smbfs)\n",
        statFails: new Set(["/Volumes/backups"])
    });
    const handle = await new SmbMounter({
        url: "//nas/backups",
        username: "u",
        password: "p",
        runner: f.runner,
        io: f.io
    }).prepare();

    assert.ok(f.calls.execs.some(argv => argv.join(" ") === "/usr/sbin/diskutil unmount force /Volumes/backups"));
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
    assert.ok(f.calls.execs.some(argv => argv.join(" ") === "/usr/sbin/diskutil unmount force /Volumes/backups"));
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
    assert.ok(
        f.calls.execs.some(argv => argv[0] === "/sbin/mount"),
        "mount listing was attempted"
    );
    assert.equal(f.calls.scripts.length, 1, "mounted fresh after the failed listing");
    assert.equal(handle.root, "/Volumes/share");
});

test("mount failures return fixed guidance without reflecting URL, password, path, or dependency errors", async () => {
    const canaries = {
        url: "SMB_SAFE_URL_PATH_CANARY_77af",
        password: "SMB_PASSWORD_CANARY_a0e3",
        path: "/Users/private/SMB_ERROR_PATH_CANARY_631d",
        error: "SMB_DEPENDENCY_ERROR_CANARY_1b5c"
    };
    const f = makeFakes({ osascriptError: `${canaries.error} ${canaries.path} password=${canaries.password}` });
    const mounter = new SmbMounter({
        url: `//nas/${canaries.url}`,
        username: "u",
        password: canaries.password,
        runner: f.runner,
        io: f.io
    });

    let failure: unknown;
    try {
        await mounter.prepare();
    } catch (error) {
        failure = error;
    }
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "Could not connect to the configured SMB share.");
    const retained = `${String(failure)} ${JSON.stringify(failure)}`;
    for (const canary of Object.values(canaries)) assert.equal(retained.includes(canary), false);
});

test("an unexpected osascript result is rejected without reflecting its bytes or configured URL", async () => {
    const resultCanary = "SMB_RESULT_CANARY_33c4";
    const pathCanary = "/Users/private/SMB_RESULT_PATH_CANARY_d802";
    const urlCanary = "SMB_RESULT_URL_CANARY_f8bb";
    const f = makeFakes({ osascriptResult: `${resultCanary} ${pathCanary}\n` });
    const mounter = new SmbMounter({
        url: `//nas/${urlCanary}`,
        username: "u",
        password: "p",
        runner: f.runner,
        io: f.io
    });

    let failure: unknown;
    try {
        await mounter.prepare();
    } catch (error) {
        failure = error;
    }
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "The SMB mount returned an invalid destination.");
    const retained = `${String(failure)} ${JSON.stringify(failure)}`;
    for (const canary of [resultCanary, pathCanary, urlCanary]) assert.equal(retained.includes(canary), false);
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

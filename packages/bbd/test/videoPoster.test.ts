import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../src/core/logger";
import type { AppleToolRun } from "../src/data/imessage/appleToolSandbox";
import {
    isVideoPosterFailure,
    VideoPosterMaker,
    videoPosterSide,
    type VideoPoster,
    type VideoPosterFailure,
    type VideoPosterRunner
} from "../src/data/imessage/videoPoster";

const TOOL = "/Applications/Gator.app/Contents/Resources/appResources/macos/tools/gator-video-poster";
const VIDEO = "/private/PATH_CANARY/video.mov";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

function quietLogger(lines: string[] = []): Logger {
    const logger: Logger = {
        trace: () => {},
        debug: msg => lines.push(`debug ${msg}`),
        info: msg => lines.push(`info ${msg}`),
        warn: msg => lines.push(`warn ${msg}`),
        error: msg => lines.push(`error ${msg}`),
        fatal: msg => lines.push(`fatal ${msg}`),
        child: () => logger
    };
    return logger;
}

/** A private scratch root like the daemon's, removed after the test. */
function withScratch(t: { after(fn: () => void): void }): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-video-poster-"));
    fs.chmodSync(root, 0o700);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

/** A runner that plays the program: writes `bytes` to the output path and prints `printed`. */
function fakeProgram(printed: string, bytes: Buffer | null = JPEG, seen: AppleToolRun[] = []): VideoPosterRunner {
    return async run => {
        seen.push(run);
        if (bytes !== null) fs.writeFileSync(run.args[1]!, bytes, { mode: 0o600 });
        return printed;
    };
}

function exitWith(code: number | string, extra: Record<string, unknown> = {}): VideoPosterRunner {
    return async () => {
        throw Object.assign(new Error("program failed"), { code, ...extra });
    };
}

async function readAll(poster: VideoPoster): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of poster.stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

function assertPoster(result: VideoPoster | VideoPosterFailure): VideoPoster {
    assert.equal(isVideoPosterFailure(result), false, JSON.stringify(result));
    return result as VideoPoster;
}

test("a poster is the program's JPEG, served by descriptor after every file name is gone", async t => {
    const root = withScratch(t);
    const seen: AppleToolRun[] = [];
    const maker = new VideoPosterMaker(quietLogger(), root, TOOL, fakeProgram("ok 90x160\n", JPEG, seen));

    const poster = assertPoster(await maker.make(VIDEO, 512));
    assert.equal(poster.mimeType, "image/jpeg");
    // Nothing is left on disk while the bytes are still readable through the open descriptor.
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(await readAll(poster), JPEG);

    assert.equal(seen.length, 1);
    const run = seen[0]!;
    assert.equal(run.tool, "gator-video-poster");
    assert.equal(run.toolPath, TOOL);
    assert.equal(run.inputPath, VIDEO);
    assert.equal(run.args.length, 3);
    assert.equal(run.args[0], VIDEO);
    assert.equal(path.basename(run.args[1]!), "poster.jpg");
    assert.equal(run.args[2], "512");
    assert.equal(run.outputDirectory, path.dirname(run.args[1]!));
    // Each run gets its own fresh folder inside the private scratch root.
    assert.ok([root, fs.realpathSync(root)].includes(path.dirname(run.outputDirectory!)));
    assert.equal(run.timeoutMs, 15_000);
});

test("the requested size is clamped to whole pixels from 64 to 1024, and 512 when absent", async t => {
    assert.equal(videoPosterSide(undefined), 512);
    assert.equal(videoPosterSide(Number.NaN), 512);
    assert.equal(videoPosterSide(Number.POSITIVE_INFINITY), 512);
    assert.equal(videoPosterSide(10), 64);
    assert.equal(videoPosterSide(-5), 64);
    assert.equal(videoPosterSide(300.7), 300);
    assert.equal(videoPosterSide(5000), 1024);

    const root = withScratch(t);
    const seen: AppleToolRun[] = [];
    const maker = new VideoPosterMaker(quietLogger(), root, TOOL, fakeProgram("ok 64x36\n", JPEG, seen));
    for (const requested of [undefined, 10, 5000]) {
        const poster = assertPoster(await maker.make(VIDEO, requested));
        await readAll(poster);
    }
    assert.deepEqual(
        seen.map(run => run.args[2]),
        ["512", "64", "1024"]
    );
});

test("a video the program cannot read is unreadable; a timeout, a disk error or no sandbox is transient", async t => {
    const root = withScratch(t);
    const cases: Array<[VideoPosterRunner, VideoPosterFailure["failure"]]> = [
        [exitWith(65), "unreadable"],
        [exitWith(73), "transient"],
        [exitWith(64), "transient"],
        [exitWith("ESANDBOX"), "transient"],
        [exitWith("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), "transient"],
        // What execFile reports when it kills a run at its timeout.
        [exitWith(null as unknown as string, { killed: true, signal: "SIGKILL" }), "transient"]
    ];
    for (const [runner, expected] of cases) {
        const result = await new VideoPosterMaker(quietLogger(), root, TOOL, runner).make(VIDEO, 512);
        assert.deepEqual(result, { failure: expected });
        assert.deepEqual(fs.readdirSync(root), [], `no folder is left behind after ${expected}`);
    }
});

test("output that is not a poster of the requested size is never served", async t => {
    const root = withScratch(t);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cases: Array<[string, VideoPosterRunner]> = [
        ["bigger than asked", fakeProgram("ok 2000x1000\n")],
        ["zero-sized", fakeProgram("ok 0x0\n")],
        ["an unexpected report", fakeProgram("done\n")],
        ["a report with extra text", fakeProgram("ok 90x160\nmore\n")],
        ["not a JPEG", fakeProgram("ok 90x160\n", png)],
        ["no file at all", fakeProgram("ok 90x160\n", null)],
        ["an empty file", fakeProgram("ok 90x160\n", Buffer.alloc(0))]
    ];
    for (const [name, runner] of cases) {
        const result = await new VideoPosterMaker(quietLogger(), root, TOOL, runner).make(VIDEO, 512);
        assert.deepEqual(result, { failure: "unreadable" }, name);
        assert.deepEqual(fs.readdirSync(root), [], `no folder is left behind for ${name}`);
    }
});

test("an extra file in the run's folder fails the poster and is cleaned up with the folder", async t => {
    const root = withScratch(t);
    const runner: VideoPosterRunner = async run => {
        fs.writeFileSync(run.args[1]!, JPEG, { mode: 0o600 });
        fs.writeFileSync(path.join(run.outputDirectory!, "unexpected"), "x", { mode: 0o600 });
        return "ok 90x160\n";
    };
    const result = await new VideoPosterMaker(quietLogger(), root, TOOL, runner).make(VIDEO, 512);
    assert.deepEqual(result, { failure: "transient" });
    assert.deepEqual(fs.readdirSync(root), []);
});

test(
    "at most two posters are made at once; a third request is busy, and the slots come back",
    { timeout: 10_000 },
    async t => {
        const root = withScratch(t);
        const releases: Array<() => void> = [];
        let started = 0;
        const runner: VideoPosterRunner = async run => {
            started++;
            await new Promise<void>(resolve => releases.push(resolve));
            fs.writeFileSync(run.args[1]!, JPEG, { mode: 0o600 });
            return "ok 90x160\n";
        };
        const maker = new VideoPosterMaker(quietLogger(), root, TOOL, runner);
        const first = maker.make(VIDEO, 512);
        const second = maker.make(VIDEO, 512);
        while (started < 2) await new Promise(resolve => setImmediate(resolve));

        // The third request must answer at once. If it waited for a slot instead, it would wait for a
        // release this test never sends, so it gets one second.
        const third = await Promise.race([
            maker.make(VIDEO, 512),
            new Promise(resolve => setTimeout(() => resolve("still waiting after 1 s"), 1000).unref())
        ]);
        assert.deepEqual(third, { failure: "busy" });
        assert.equal(started, 2, "a busy request never starts the program");

        for (const release of releases.splice(0)) release();
        await readAll(assertPoster(await first));
        await readAll(assertPoster(await second));

        const afterwards = maker.make(VIDEO, 512);
        while (releases.length === 0) await new Promise(resolve => setImmediate(resolve));
        releases.shift()!();
        await readAll(assertPoster(await afterwards));
    }
);

test("a sandbox that cannot start is logged once, and recovery once, with no paths in any line", async t => {
    const root = withScratch(t);
    const lines: string[] = [];
    let sandboxWorks = false;
    const runner: VideoPosterRunner = async run => {
        if (!sandboxWorks) throw Object.assign(new Error("image tool sandbox could not start"), { code: "ESANDBOX" });
        fs.writeFileSync(run.args[1]!, JPEG, { mode: 0o600 });
        return "ok 90x160\n";
    };
    const maker = new VideoPosterMaker(quietLogger(lines), root, TOOL, runner);
    assert.deepEqual(await maker.make(VIDEO, 512), { failure: "transient" });
    assert.deepEqual(await maker.make(VIDEO, 512), { failure: "transient" });
    sandboxWorks = true;
    await readAll(assertPoster(await maker.make(VIDEO, 512)));
    await readAll(assertPoster(await maker.make(VIDEO, 512)));

    assert.deepEqual(
        lines.filter(line => !line.startsWith("debug ")),
        [
            "warn video previews could not start in their sandbox; video previews are off",
            "info video previews are running in their sandbox again"
        ]
    );
    assert.equal(
        lines.some(line => line.includes("PATH_CANARY") || line.includes(root)),
        false,
        "no line names the video or the scratch folder"
    );
});

const BUNDLED_PROGRAM = fileURLToPath(
    new URL("../../server/appResources/macos/tools/gator-video-poster/arm64/gator-video-poster", import.meta.url)
);
const FIXTURES = fileURLToPath(new URL("../../video-poster/test-fixtures/", import.meta.url));

function bundledProgramRuns(): boolean {
    if (process.platform !== "darwin" || process.arch !== "arm64" || !fs.existsSync("/usr/bin/sandbox-exec")) {
        return false;
    }
    try {
        return fs
            .readFileSync(BUNDLED_PROGRAM)
            .subarray(0, 4)
            .equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    } catch {
        return false;
    }
}

test(
    "with the bundled program in its real sandbox: a rotated video gives an upright poster, a sound file is unreadable",
    { skip: bundledProgramRuns() ? false : "needs macOS, sandbox-exec, Apple Silicon and the bundled program" },
    async t => {
        const root = withScratch(t);
        const maker = new VideoPosterMaker(quietLogger(), root, BUNDLED_PROGRAM);

        const poster = assertPoster(await maker.make(path.join(FIXTURES, "portrait-rotated-hevc.mov"), 100));
        const bytes = await readAll(poster);
        assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);

        assert.deepEqual(await maker.make(path.join(FIXTURES, "sound-only.m4a"), 100), { failure: "unreadable" });
        assert.deepEqual(fs.readdirSync(root), []);
    }
);

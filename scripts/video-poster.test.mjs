import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Builds packages/video-poster with build.sh and runs it on the small test videos beside it.
// These checks cover what the program itself does. Running it inside Gator's sandbox is
// tested with the bbd code that starts it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.join(repoRoot, "packages", "video-poster");
const fixtures = path.join(packageDir, "test-fixtures");

// `xcode-select -p` goes first because on a Mac without developer tools a bare `xcrun` opens the
// "install developer tools" window instead of just failing.
const canBuild =
    process.platform === "darwin" &&
    spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status === 0 &&
    spawnSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" }).status === 0;
const skip = canBuild ? false : "needs macOS with Xcode's Swift compiler";

let workDir;
let poster;

before(() => {
    if (!canBuild) return;
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gator-video-poster-test-"));
    poster = build(path.join(workDir, "first-build"));
});

after(() => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

/** Build into `outputDir` and return the program's path. */
function build(outputDir) {
    const result = spawnSync("bash", [path.join(packageDir, "build.sh"), outputDir], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return path.join(outputDir, "gator-video-poster");
}

function run(...args) {
    return spawnSync(poster, args, { encoding: "utf8", timeout: 30_000 });
}

function sha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** The picture's size as Apple's own image reader sees it, so the file is a real, readable picture. */
function pictureSize(file) {
    const result = spawnSync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const width = /pixelWidth:\s*(\d+)/.exec(result.stdout)?.[1];
    const height = /pixelHeight:\s*(\d+)/.exec(result.stdout)?.[1];
    return `${width}x${height}`;
}

/** Make a poster and check it is a JPEG of the expected size. */
function assertPoster(fixture, longestSide, expectedSize) {
    const output = path.join(workDir, `${fixture}-${longestSide}.jpg`);
    const result = run(path.join(fixtures, fixture), output, String(longestSide));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `ok ${expectedSize}\n`);
    assert.deepEqual([...fs.readFileSync(output).subarray(0, 3)], [0xff, 0xd8, 0xff], "a JPEG file");
    assert.equal(pictureSize(output), expectedSize);
    return output;
}

test("a landscape video is shrunk to fit the longest side, keeping its shape", { skip }, () => {
    assertPoster("landscape-h264.mp4", 64, "64x36");
});

test("a video smaller than the requested size is not enlarged", { skip }, () => {
    assertPoster("landscape-h264.mp4", 512, "160x90");
});

test("a portrait phone video (stored sideways with a rotation tag) comes out upright", { skip }, () => {
    assertPoster("portrait-rotated-hevc.mov", 512, "90x160");
    assertPoster("portrait-rotated-hevc.mov", 64, "36x64");
});

test("a clip shorter than a second still gives a poster", { skip }, () => {
    assertPoster("short-clip.mp4", 512, "160x90");
});

test("the same video and size always give the same bytes", { skip }, () => {
    const first = assertPoster("landscape-h264.mp4", 100, "100x56");
    const again = path.join(workDir, "again.jpg");
    assert.equal(run(path.join(fixtures, "landscape-h264.mp4"), again, "100").status, 0);
    assert.equal(sha256(again), sha256(first));
});

test("files that are not readable videos fail with 65, write nothing and never print the path", { skip }, () => {
    const notVideo = path.join(workDir, "not-a-video.mov");
    fs.writeFileSync(notVideo, "plain text, not a video\n");
    const empty = path.join(workDir, "empty.mov");
    fs.writeFileSync(empty, "");
    const cutShort = path.join(workDir, "cut-short.mov");
    fs.writeFileSync(cutShort, fs.readFileSync(path.join(fixtures, "portrait-rotated-hevc.mov")).subarray(0, 4000));
    const missing = path.join(workDir, "missing.mov");
    for (const input of [path.join(fixtures, "sound-only.m4a"), notVideo, empty, cutShort, missing]) {
        const output = path.join(workDir, `${path.basename(input)}.jpg`);
        const result = run(input, output, "512");
        assert.equal(result.status, 65, `${path.basename(input)}: ${result.stderr}`);
        assert.match(result.stderr, /^not a readable video \(\S+ -?\d+\)\n$/);
        assert.equal(result.stdout, "");
        assert.equal(fs.existsSync(output), false, `${path.basename(input)} wrote a picture`);
    }
});

test("wrong arguments fail with 64", { skip }, () => {
    const input = path.join(fixtures, "landscape-h264.mp4");
    const output = path.join(workDir, "unused.jpg");
    for (const args of [[], [input, output], [input, output, "abc"], [input, output, "15"], [input, output, "2049"]]) {
        const result = run(...args);
        assert.equal(result.status, 64, JSON.stringify(args.length));
        assert.match(result.stderr, /^usage: gator-video-poster /);
    }
    assert.equal(fs.existsSync(output), false);
});

test("an output folder that does not exist fails with 73", { skip }, () => {
    const result = run(path.join(fixtures, "landscape-h264.mp4"), path.join(workDir, "no-such-folder", "p.jpg"), "64");
    assert.equal(result.status, 73, result.stderr);
    assert.equal(result.stdout, "");
});

test("building again in another folder gives the same bytes", { skip }, () => {
    const second = build(path.join(workDir, "nested", "second-build"));
    assert.equal(sha256(second), sha256(poster));
});

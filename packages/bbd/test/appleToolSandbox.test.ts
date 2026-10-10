import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
    appleToolSandboxArguments,
    appleToolSandboxProfile,
    runAppleToolInSandbox,
    type AppleToolRun
} from "../src/data/imessage/appleToolSandbox";
import { ImageProcessor, type SipsRunner } from "../src/data/imessage/imageProcessing";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const canSandbox = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const skipWithoutSandbox = canSandbox ? false : "needs macOS /usr/bin/sandbox-exec";
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8]);
const BACKGROUND_PATH = "output.layerStack/portrait-layer_background.HEIC";

/** A 64x48 RGB PNG built here, so no image fixture is needed. */
function syntheticPng(): Buffer {
    const chunk = (type: string, data: Buffer): Buffer => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(64, 0);
    header.writeUInt32BE(48, 4);
    header[8] = 8; // bits per channel
    header[9] = 2; // RGB
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, 0x80)]); // filter byte, then pixels
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", zlib.deflateSync(Buffer.concat(Array<Buffer>(48).fill(row)))),
        chunk("IEND", Buffer.alloc(0))
    ]);
}

function run(
    tool: AppleToolRun["tool"],
    args: string[],
    inputPath: string,
    outputDirectory?: string
): Promise<string> {
    return runAppleToolInSandbox({ tool, args, inputPath, outputDirectory, timeoutMs: 30_000, maxBuffer: 1024 * 1024 });
}

function makeDirectory(...parts: string[]): string {
    const directory = path.join(...parts);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

test("the sandbox profile denies by default and grants output and temp files only when needed", () => {
    const sizes = appleToolSandboxProfile("/usr/bin/sips", false);
    const sipsConversion = appleToolSandboxProfile("/usr/bin/sips", true);
    const archiveList = appleToolSandboxProfile("/usr/bin/aa", false);
    const archiveExtract = appleToolSandboxProfile("/usr/bin/aa", true);
    const outputRule = '(allow file-read* file-write* (subpath (param "OUTPUT")))';
    const tempRule =
        '(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.?[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+(-[A-Za-z0-9]+)?$"))';

    for (const profile of [sizes, sipsConversion, archiveList, archiveExtract]) {
        assert.deepEqual(profile.split("\n").slice(0, 6), [
            "(version 1)",
            "(deny default)",
            '(import "system.sb")',
            '(allow process-exec (literal (param "TOOL")))',
            '(allow file-read* (literal (param "TOOL")) (literal (param "INPUT")))',
            "(allow file-read-metadata)"
        ]);
        assert.equal(profile.includes("(allow default)"), false);
        assert.equal(profile.includes("network"), false);
        assert.equal(profile.includes("mach-lookup"), false);
        assert.equal(/\{\d/.test(profile), false, "the sandbox regex engine silently fails {n} repeat counts");
    }
    assert.equal(sizes.includes(outputRule) || archiveList.includes(outputRule), false);
    assert.equal(sipsConversion.includes(outputRule) && archiveExtract.includes(outputRule), true);
    assert.equal(sipsConversion.includes(tempRule), true);
    assert.equal(sizes.includes(tempRule) || archiveList.includes(tempRule) || archiveExtract.includes(tempRule), false);
});

test("caller paths reach the sandbox only as -D values, before the tool and its arguments", () => {
    const crafted = '/private/tmp/x") (allow default) ("y.png';
    const runWithOutput: AppleToolRun = {
        tool: "/usr/bin/sips",
        args: ["-s", "format", "jpeg", crafted, "--out", "/private/tmp/out/o.jpg"],
        inputPath: crafted,
        outputDirectory: "/private/tmp/out",
        timeoutMs: 1000,
        maxBuffer: 1024
    };
    assert.deepEqual(appleToolSandboxArguments(runWithOutput, crafted, "/private/tmp/out"), [
        "-p",
        appleToolSandboxProfile("/usr/bin/sips", true),
        "-D",
        "TOOL=/usr/bin/sips",
        "-D",
        `INPUT=${crafted}`,
        "-D",
        "OUTPUT=/private/tmp/out",
        "/usr/bin/sips",
        ...runWithOutput.args
    ]);

    const sizesOnly = appleToolSandboxArguments({ ...runWithOutput, args: ["-g", "pixelWidth", crafted] }, crafted);
    assert.deepEqual(sizesOnly, [
        "-p",
        appleToolSandboxProfile("/usr/bin/sips", false),
        "-D",
        "TOOL=/usr/bin/sips",
        "-D",
        `INPUT=${crafted}`,
        "/usr/bin/sips",
        "-g",
        "pixelWidth",
        crafted
    ]);
    assert.equal(sizesOnly[1]!.includes("/private/tmp"), false, "no caller path is written into the rules");
});

test("sips and aa work inside the sandbox but cannot read or write anything else", { skip: skipWithoutSandbox }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-apple-tool-sandbox-")));
    try {
        // A name that tries to inject rules stays a plain value, because paths travel as -D values.
        const input = path.join(root, 'input") (allow default) (".png');
        fs.writeFileSync(input, syntheticPng());

        const sizes = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", input], input);
        assert.match(sizes, /pixelWidth: 64\b/);
        assert.match(sizes, /pixelHeight: 48\b/);

        const output = makeDirectory(root, "output");
        await run(
            "/usr/bin/sips",
            ["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "32", input, "--out", path.join(output, "o.jpg")],
            input,
            output
        );
        assert.deepEqual(fs.readFileSync(path.join(output, "o.jpg")).subarray(0, 2), JPEG_SIGNATURE);

        // A file other than INPUT cannot be read: sips reports no size for it.
        const second = path.join(root, "second.png");
        fs.writeFileSync(second, syntheticPng());
        assert.doesNotMatch(await run("/usr/bin/sips", ["-g", "pixelWidth", second], input), /pixelWidth: \d/);

        // Writing outside OUTPUT fails and leaves nothing behind. That is sips' own failure, so it is
        // passed through unchanged rather than reported as a sandbox that could not start.
        const elsewhere = makeDirectory(root, "elsewhere");
        await assert.rejects(
            run("/usr/bin/sips", ["-s", "format", "jpeg", input, "--out", path.join(elsewhere, "x.jpg")], input, output),
            (error: { code?: unknown }) => typeof error.code === "number"
        );
        assert.deepEqual(fs.readdirSync(elsewhere), []);

        // HEIC, made from our own PNG with plain sips as test setup (skipped if this Mac cannot encode HEIC).
        const heic = path.join(root, "input.heic");
        let heicMade = true;
        try {
            execFileSync("/usr/bin/sips", ["-s", "format", "heic", input, "--out", heic], { stdio: "ignore" });
        } catch {
            heicMade = false;
        }
        if (heicMade) {
            const heicSizes = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", heic], heic);
            assert.match(heicSizes, /pixelWidth: 64\b/);
            assert.match(heicSizes, /pixelHeight: 48\b/);
            const rendered = makeDirectory(root, "rendered");
            await run("/usr/bin/sips", ["-s", "format", "jpeg", heic, "--out", path.join(rendered, "background.jpg")], heic, rendered);
            assert.deepEqual(fs.readFileSync(path.join(rendered, "background.jpg")).subarray(0, 2), JPEG_SIGNATURE);
        }

        // An AppleArchive shaped like a chat background, listed and extracted the way transcriptBackground does.
        const archiveSource = makeDirectory(root, "archive-source", "output.layerStack");
        fs.copyFileSync(heicMade ? heic : input, path.join(archiveSource, "portrait-layer_background.HEIC"));
        const archive = path.join(root, "background.aar");
        execFileSync("/usr/bin/aa", ["archive", "-d", path.dirname(archiveSource), "-o", archive]);
        const manifest = JSON.parse(await run("/usr/bin/aa", ["list", "-list-format", "json", "-i", archive], archive)) as {
            PAT?: string;
        }[];
        assert.ok(manifest.some(entry => entry.PAT === BACKGROUND_PATH));
        const extracted = makeDirectory(root, "extracted");
        await run(
            "/usr/bin/aa",
            [
                "extract",
                "-include-type",
                "f",
                "-include-regex",
                "^output[.]layerStack/portrait-layer_background[.]HEIC$",
                "-rename",
                BACKGROUND_PATH,
                "source.heic",
                "-ignore-cpio-hlc",
                "-exclude-field",
                "uid,gid,mod,flg,xat,acl",
                "-i",
                archive,
                "-d",
                extracted
            ],
            archive,
            extracted
        );
        assert.deepEqual(fs.readdirSync(extracted), ["source.heic"]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a tool that sandbox-exec cannot start fails with ESANDBOX and a fixed message", { skip: skipWithoutSandbox }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-apple-tool-missing-")));
    try {
        const input = path.join(root, "input.png");
        fs.writeFileSync(input, syntheticPng());
        // Only sips and aa are allowed by type; a missing tool path is the simplest real way to make
        // sandbox-exec itself report that it could not start the tool.
        const missingTool = path.join(root, "missing-tool") as AppleToolRun["tool"];
        await assert.rejects(
            runAppleToolInSandbox({ tool: missingTool, args: [], inputPath: input, timeoutMs: 30_000, maxBuffer: 1024 }),
            { code: "ESANDBOX", message: "image tool sandbox could not start" }
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("ImageProcessor's default runner reads sizes and transforms inside the sandbox", { skip: skipWithoutSandbox }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-image-sandbox-")));
    try {
        const input = path.join(root, "input.png");
        fs.writeFileSync(input, syntheticPng());
        const processor = new ImageProcessor(createConsoleLogger("t", { level: "fatal" }), makeDirectory(root, "private-temp"));

        assert.deepEqual(await processor.dimensions(input), { width: 64, height: 48 });
        const transformed = await processor.transform(input, { format: "jpeg", width: 2 });
        assert.ok(transformed);
        const chunks: Buffer[] = [];
        for await (const chunk of transformed.stream) chunks.push(chunk as Buffer);
        assert.equal(transformed.mimeType, "image/jpeg");
        assert.deepEqual(Buffer.concat(chunks).subarray(0, 2), JPEG_SIGNATURE);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("ImageProcessor logs one warning when the sandbox cannot start and one line when it recovers", async () => {
    const lines: string[] = [];
    const logger: Logger = {
        trace: () => {},
        debug: () => {},
        info: msg => lines.push(`info ${msg}`),
        warn: msg => lines.push(`warn ${msg}`),
        error: msg => lines.push(`error ${msg}`),
        fatal: msg => lines.push(`fatal ${msg}`),
        child: () => logger
    };
    let sandboxWorks = false;
    const sips: SipsRunner = async () => {
        if (!sandboxWorks) throw Object.assign(new Error("image tool sandbox could not start"), { code: "ESANDBOX" });
        return "pixelWidth: 64\npixelHeight: 48\n";
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-image-sandbox-log-"));
    try {
        const processor = new ImageProcessor(logger, root, sips);
        assert.equal(await processor.dimensions("/private/PATH_CANARY/a.png"), null);
        assert.equal(await processor.transform("/private/PATH_CANARY/a.png", { width: 10 }), null);
        assert.equal(await processor.dimensions("/private/PATH_CANARY/a.png"), null);
        sandboxWorks = true;
        assert.deepEqual(await processor.dimensions("/private/PATH_CANARY/a.png"), { width: 64, height: 48 });
        assert.deepEqual(await processor.dimensions("/private/PATH_CANARY/a.png"), { width: 64, height: 48 });

        assert.deepEqual(lines, [
            "warn image tools could not start in their sandbox; image sizes and conversions are off",
            "info image tools are running in their sandbox again"
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

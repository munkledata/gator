import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    appleToolSandboxArguments,
    appleToolSandboxProfile,
    runAppleToolInSandbox,
    type AppleToolRun
} from "../src/data/imessage/appleToolSandbox";
import { ImageProcessor, type SipsRunner } from "../src/data/imessage/imageProcessing";
import { CafAudioConverter } from "../src/data/imessage/cafAudioConversion";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { assertGrayPicture, grayPng, writeGrayHeic } from "./fixtures/grayImages";

const canSandbox = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const skipWithoutSandbox = canSandbox ? false : "needs macOS /usr/bin/sandbox-exec";
const BACKGROUND_PATH = "output.layerStack/portrait-layer_background.HEIC";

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

test("the sandbox profile denies by default and grants output, temp files and IOSurface only when needed", () => {
    const sizes = appleToolSandboxProfile("/usr/bin/sips", false);
    const sipsConversion = appleToolSandboxProfile("/usr/bin/sips", true);
    const archiveList = appleToolSandboxProfile("/usr/bin/aa", false);
    const archiveExtract = appleToolSandboxProfile("/usr/bin/aa", true);
    const outputRule = '(allow file-read* file-write* (subpath (param "OUTPUT")))';
    const tempRule =
        '(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.?[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+(-[A-Za-z0-9]+)?$"))';
    const ioSurfaceRule = '(allow iokit-open-user-client (iokit-user-client-class "IOSurfaceRootUserClient"))';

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
    // Only sips conversions may open the one graphics driver HEIC decoding needs.
    assert.equal(sipsConversion.includes(ioSurfaceRule), true);
    assert.equal(sizes.includes("iokit") || archiveList.includes("iokit") || archiveExtract.includes("iokit"), false);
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
        fs.writeFileSync(input, grayPng());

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
        assertGrayPicture(path.join(output, "o.jpg"), 32, 24);

        // A file other than INPUT cannot be read: sips reports no size for it. Up to macOS 27.0 it
        // printed no size and exited 0; from 27.2 it fails with "Error querying file" (exit 13).
        // Either way it never learns the size.
        const second = path.join(root, "second.png");
        fs.writeFileSync(second, grayPng());
        const secondSizes = await run("/usr/bin/sips", ["-g", "pixelWidth", second], input).catch(
            (error: { code?: unknown; stdout?: unknown }) => {
                assert.equal(typeof error.code, "number", "sips itself refused, not the sandbox setup");
                return typeof error.stdout === "string" ? error.stdout : "";
            }
        );
        assert.doesNotMatch(secondSizes, /pixelWidth: \d/);

        // Writing outside OUTPUT fails and leaves nothing behind. That is sips' own failure, so it is
        // passed through unchanged rather than reported as a sandbox that could not start.
        const elsewhere = makeDirectory(root, "elsewhere");
        await assert.rejects(
            run("/usr/bin/sips", ["-s", "format", "jpeg", input, "--out", path.join(elsewhere, "x.jpg")], input, output),
            (error: { code?: unknown }) => typeof error.code === "number"
        );
        assert.deepEqual(fs.readdirSync(elsewhere), []);

        // HEIC, made with plain sips as test setup (skipped if this Mac cannot encode HEIC).
        const heic = path.join(root, "input.heic");
        const heicMade = writeGrayHeic(heic);
        if (heicMade) {
            const heicSizes = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", heic], heic);
            assert.match(heicSizes, /pixelWidth: 64\b/);
            assert.match(heicSizes, /pixelHeight: 48\b/);
            // Every conversion must hold real gray pixels. Without the IOSurface driver, sips still
            // exits 0 for some of these but writes an empty JPEG or an all-black picture.
            const rendered = makeDirectory(root, "rendered");
            const conversions: Array<[string, string[], number, number]> = [
                ["background.jpg", ["-s", "format", "jpeg"], 64, 48],
                ["small.jpg", ["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "32"], 32, 24],
                ["full.gif", ["-s", "format", "gif"], 64, 48],
                ["full.png", ["-s", "format", "png"], 64, 48],
                ["small.heic", ["-Z", "32"], 32, 24]
            ];
            for (const [name, args, width, height] of conversions) {
                await run("/usr/bin/sips", [...args, heic, "--out", path.join(rendered, name)], heic, rendered);
                assertGrayPicture(path.join(rendered, name), width, height);
            }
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
        fs.writeFileSync(input, grayPng());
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
        fs.writeFileSync(input, grayPng());
        const processor = new ImageProcessor(createConsoleLogger("t", { level: "fatal" }), makeDirectory(root, "private-temp"));

        /** Run a transform and save what it would serve as `savedName`, so its pixels can be checked. */
        const transformToFile = async (
            source: string,
            options: { format: "jpeg"; width?: number },
            savedName: string
        ): Promise<string> => {
            const transformed = await processor.transform(source, options);
            assert.ok(transformed);
            assert.equal(transformed.mimeType, "image/jpeg");
            const chunks: Buffer[] = [];
            for await (const chunk of transformed.stream) chunks.push(chunk as Buffer);
            const saved = path.join(root, savedName);
            fs.writeFileSync(saved, Buffer.concat(chunks));
            return saved;
        };

        assert.deepEqual(await processor.dimensions(input), { width: 64, height: 48 });
        assertGrayPicture(await transformToFile(input, { format: "jpeg", width: 32 }, "small.jpg"), 32, 24);

        // HEIC to JPEG at full size: the sandboxed conversion that used to serve an empty JPEG.
        const heic = path.join(root, "input.heic");
        if (writeGrayHeic(heic)) {
            assert.deepEqual(await processor.dimensions(heic), { width: 64, height: 48 });
            assertGrayPicture(await transformToFile(heic, { format: "jpeg" }, "from-heic.jpg"), 64, 48);
        }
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

test("only afconvert runs may look up Apple's audio component registry", () => {
    const registryRule = '(allow mach-lookup (global-name "com.apple.audio.AudioComponentRegistrar"))';
    const conversion = appleToolSandboxProfile("/usr/bin/afconvert", true);
    assert.equal(conversion.includes(registryRule), true);
    assert.equal(
        conversion.includes("(allow default)") || conversion.includes("network") || conversion.includes("iokit"),
        false
    );
    // The registry is the only mach service afconvert gets.
    assert.equal(conversion.split("mach-lookup").length, 2);
    for (const other of [
        appleToolSandboxProfile("/usr/bin/sips", true),
        appleToolSandboxProfile("/usr/bin/aa", true)
    ]) {
        assert.equal(other.includes("mach-lookup"), false);
    }
    assert.deepEqual(
        appleToolSandboxArguments(
            {
                tool: "/usr/bin/afconvert",
                args: ["-f", "m4af", "-d", "aac", "/private/tmp/in.caf", "/private/tmp/out/out.m4a"],
                inputPath: "/private/tmp/in.caf",
                outputDirectory: "/private/tmp/out",
                timeoutMs: 1000,
                maxBuffer: 1024
            },
            "/private/tmp/in.caf",
            "/private/tmp/out"
        ).slice(-7),
        ["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", "/private/tmp/in.caf", "/private/tmp/out/out.m4a"]
    );
});

/** A short 16-bit mono 24 kHz WAV, a stand-in for a recorded voice message. */
function voiceWav(seconds: number): Buffer {
    const rate = 24_000;
    const samples = rate * seconds;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write("RIFF", 0, "latin1");
    wav.writeUInt32LE(36 + samples * 2, 4);
    wav.write("WAVEfmt ", 8, "latin1");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "latin1");
    wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) {
        wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
    }
    return wav;
}

const canAfconvert = canSandbox && fs.existsSync("/usr/bin/afconvert");

test(
    "CafAudioConverter's default runner converts a real Opus CAF to AAC .m4a inside the sandbox",
    { skip: canAfconvert ? false : "needs macOS /usr/bin/afconvert and sandbox-exec" },
    async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-afconvert-sandbox-")));
        try {
            // Test setup with plain afconvert: a WAV becomes an Opus CAF, like an iPhone voice message.
            const wav = path.join(root, "voice.wav");
            fs.writeFileSync(wav, voiceWav(2));
            const caf = path.join(root, "Audio Message.caf");
            try {
                execFileSync("/usr/bin/afconvert", ["-f", "caff", "-d", "opus", wav, caf], { stdio: "ignore" });
            } catch {
                execFileSync("/usr/bin/afconvert", ["-f", "caff", "-d", "aac", wav, caf], { stdio: "ignore" });
            }
            assert.equal(fs.readFileSync(caf).subarray(0, 4).toString("latin1"), "caff");

            const converter = new CafAudioConverter(
                createConsoleLogger("t", { level: "fatal" }),
                path.join(root, "cache")
            );
            const fd = fs.openSync(caf, "r");
            try {
                const converted = await converter.convert("real-voice", { fd });
                assert.ok(!("failure" in converted), "the sandboxed afconvert produced a usable .m4a");
                const head = Buffer.alloc(12);
                fs.readSync(converted.fd, head, 0, head.length, 0);
                fs.closeSync(converted.fd);
                assert.equal(head.toString("latin1", 4, 12), "ftypM4A ");
                assert.ok(converted.size > 1000);
                const cached = fs.readdirSync(path.join(root, "cache")).filter(name => name.endsWith(".m4a"));
                assert.equal(cached.length, 1);
                const info = execFileSync("/usr/bin/afinfo", [path.join(root, "cache", cached[0]!)], {
                    encoding: "utf8"
                });
                assert.match(info, /aac/);
            } finally {
                fs.closeSync(fd);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

// Gator's own frame grabber (packages/video-poster), as shipped in Gator.app, and its test videos.
const BUNDLED_VIDEO_POSTER = fileURLToPath(
    new URL("../../server/appResources/macos/tools/gator-video-poster/arm64/gator-video-poster", import.meta.url)
);
const VIDEO_FIXTURES = fileURLToPath(new URL("../../video-poster/test-fixtures/", import.meta.url));

/** True when the bundled program is a real Mach-O file (not a Git LFS pointer) and can run here. */
function bundledVideoPosterRuns(): boolean {
    if (!canSandbox || process.arch !== "arm64") return false;
    try {
        const magic = fs.readFileSync(BUNDLED_VIDEO_POSTER).subarray(0, 4);
        return magic.equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    } catch {
        return false;
    }
}

test("gator-video-poster gets only the base rules, its output folder and the IOSurface driver", () => {
    assert.deepEqual(appleToolSandboxProfile("gator-video-poster", true).split("\n"), [
        "(version 1)",
        "(deny default)",
        '(import "system.sb")',
        '(allow process-exec (literal (param "TOOL")))',
        '(allow file-read* (literal (param "TOOL")) (literal (param "INPUT")))',
        "(allow file-read-metadata)",
        '(allow file-read* file-write* (subpath (param "OUTPUT")))',
        '(allow iokit-open-user-client (iokit-user-client-class "IOSurfaceRootUserClient"))'
    ]);
});

test("gator-video-poster runs the checked bundled path, named only through -D values", () => {
    const posterRun: AppleToolRun = {
        tool: "gator-video-poster",
        toolPath: "/Applications/Gator.app/Contents/Resources/appResources/tool",
        args: ["/private/tmp/in.mov", "/private/tmp/out/poster.jpg", "512"],
        inputPath: "/private/tmp/in.mov",
        outputDirectory: "/private/tmp/out",
        timeoutMs: 1000,
        maxBuffer: 1024
    };
    const realTool = "/Applications/Gator.app/Contents/Resources/appResources/real-tool";
    assert.deepEqual(appleToolSandboxArguments(posterRun, "/private/tmp/in.mov", "/private/tmp/out", realTool), [
        "-p",
        appleToolSandboxProfile("gator-video-poster", true),
        "-D",
        `TOOL=${realTool}`,
        "-D",
        "INPUT=/private/tmp/in.mov",
        "-D",
        "OUTPUT=/private/tmp/out",
        realTool,
        ...posterRun.args
    ]);
});

test("gator-video-poster never starts without the bundled program's path", async () => {
    await assert.rejects(
        runAppleToolInSandbox({
            tool: "gator-video-poster",
            args: [],
            inputPath: VIDEO_FIXTURES,
            timeoutMs: 1000,
            maxBuffer: 1024
        }),
        /needs the bundled program's path/
    );
});

test(
    "the bundled gator-video-poster makes a poster inside the sandbox but cannot read or write anything else",
    { skip: bundledVideoPosterRuns() ? false : "needs macOS, sandbox-exec, Apple Silicon and the bundled program" },
    async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bbd-video-poster-sandbox-")));
        const poster = (input: string, args: string[], output: string) =>
            runAppleToolInSandbox({
                tool: "gator-video-poster",
                toolPath: BUNDLED_VIDEO_POSTER,
                args,
                inputPath: input,
                outputDirectory: output,
                timeoutMs: 30_000,
                maxBuffer: 64 * 1024
            });
        try {
            const video = path.join(VIDEO_FIXTURES, "portrait-rotated-hevc.mov");
            const output = makeDirectory(root, "output");
            const made = path.join(output, "poster.jpg");
            assert.equal(await poster(video, [video, made, "512"], output), "ok 90x160\n");
            assert.deepEqual([...fs.readFileSync(made).subarray(0, 3)], [0xff, 0xd8, 0xff]);

            // A video other than INPUT cannot be read: the program reports it as unreadable (65).
            const other = path.join(VIDEO_FIXTURES, "landscape-h264.mp4");
            await assert.rejects(poster(video, [other, path.join(output, "other.jpg"), "512"], output), {
                code: 65
            });
            assert.equal(fs.existsSync(path.join(output, "other.jpg")), false);

            // Writing outside OUTPUT fails (73) and leaves nothing behind.
            const elsewhere = makeDirectory(root, "elsewhere");
            await assert.rejects(poster(video, [video, path.join(elsewhere, "x.jpg"), "512"], output), {
                code: 73
            });
            assert.deepEqual(fs.readdirSync(elsewhere), []);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

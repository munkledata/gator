import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    extractBackgroundChannelGuid,
    resolveBackgroundJpeg,
    TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES,
    TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES,
    TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES,
    type TranscriptBackgroundCommandRunner
} from "../src/data/imessage/transcriptBackground";
import { assertGrayPicture, writeGrayHeic } from "./fixtures/grayImages";

const VALID_GUID = "A2EA440B-8005-460A-A0DC-3E5CC25F0DEB";
const ARCHIVE_BACKGROUND_PATH = "output.layerStack/portrait-layer_background.HEIC";
/** What sips prints when it reads a picture's size back (`sips -g pixelWidth -g pixelHeight`). */
const SIPS_SIZE_OUTPUT = "  pixelWidth: 64\n  pixelHeight: 48\n";

function archiveManifest(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify([
        { TYP: "D", PAT: "" },
        { TYP: "F", PAT: ARCHIVE_BACKGROUND_PATH, DAT: 4, ...overrides }
    ]);
}

// Mint a real binary plist (flat dict — the shape of chat.properties) via plutil, so the
// positive path exercises the same bplist-parser code that runs against live chat.db data.
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function transcriptBackgroundFixture(prefix: string): {
    root: string;
    messagesDir: string;
    cacheDir: string;
} {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const messagesDir = path.join(root, "Messages");
    const cacheDir = path.join(root, "cache");
    const sourceDirectory = path.join(messagesDir, "TranscriptBackgroundCache");
    fs.mkdirSync(sourceDirectory, { recursive: true });
    fs.writeFileSync(path.join(sourceDirectory, VALID_GUID), "APPLE-ARCHIVE");
    return { root, messagesDir, cacheDir };
}

function sourceArchivePath(messagesDir: string): string {
    return path.join(messagesDir, "TranscriptBackgroundCache", VALID_GUID);
}

function commandArgument(args: readonly string[], flag: string): string {
    const index = args.indexOf(flag);
    assert.notEqual(index, -1, `missing ${flag} command argument`);
    const value = args[index + 1];
    assert.ok(value, `missing value for ${flag} command argument`);
    return value;
}

test("extractBackgroundChannelGuid: reads the GUID from a real binary-plist properties blob", () => {
    const guid = VALID_GUID;
    const blob = binaryPlist(
        `<key>backgroundChannelGUID</key><string>${guid}</string><key>pv</key><integer>34</integer>`
    );
    assert.equal(extractBackgroundChannelGuid(blob), guid);
});

test("extractBackgroundChannelGuid: null when the chat has no background key", () => {
    const blob = binaryPlist(`<key>pv</key><integer>34</integer><key>shouldForceToSMS</key><false/>`);
    assert.equal(extractBackgroundChannelGuid(blob), null);
});

test("extractBackgroundChannelGuid: safe (null, never throws) on junk / non-buffer / non-bplist", () => {
    assert.equal(extractBackgroundChannelGuid(null), null);
    assert.equal(extractBackgroundChannelGuid(undefined), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.alloc(0)), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.from("not a plist at all")), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.from("bplist00\x00\x01garbage-bytes")), null);
    assert.equal(extractBackgroundChannelGuid("bplist00" as unknown), null);
});

test("extractBackgroundChannelGuid: rejects a GUID with path-traversal / unsafe chars", () => {
    const blob = binaryPlist(`<key>backgroundChannelGUID</key><string>../../../etc/passwd</string>`);
    assert.equal(extractBackgroundChannelGuid(blob), null);
});

test("resolveBackgroundJpeg: null when the channelGuid fails GUID_RE (guard runs before the cache-hit shortcut)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-guard-"));
    try {
        const cacheDir = path.join(dir, "cache");
        fs.mkdirSync(cacheDir, { recursive: true });
        // Plant a file that a path-traversal channelGuid WOULD resolve to via the cache-hit
        // shortcut (path.join(cacheDir, `${guid}.jpg`)). The GUID_RE guard must reject the
        // traversal first — so if the guard were removed this test would return that path
        // instead of null.
        const evil = "../evil";
        fs.writeFileSync(path.join(cacheDir, "..", "evil.jpg"), "planted");
        const result = await resolveBackgroundJpeg({
            messagesDir: dir,
            cacheDir,
            channelGuid: evil
        });
        assert.equal(result, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: null when the local TranscriptBackgroundCache asset is not present", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-resolve-"));
    try {
        const guid = VALID_GUID;
        // Valid GUID, but messagesDir has no TranscriptBackgroundCache/<guid> — expect null,
        // no cached jpg produced, and no extraction attempted.
        const result = await resolveBackgroundJpeg({
            messagesDir: dir,
            cacheDir: path.join(dir, "cache"),
            channelGuid: guid
        });
        assert.equal(result, null);
        assert.equal(fs.existsSync(path.join(dir, "cache", `${guid}.jpg`)), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: migrates a cached JPEG to owner-only storage", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-owner-only-"));
    const cacheDir = path.join(dir, "cache");
    try {
        const guid = VALID_GUID;
        fs.mkdirSync(cacheDir, { mode: 0o755 });
        fs.writeFileSync(path.join(cacheDir, `${guid}.jpg`), "JPEG", { mode: 0o644 });

        const result = await resolveBackgroundJpeg({ messagesDir: dir, cacheDir, channelGuid: guid });

        assert.ok(result);
        assert.equal(result.fileName, `${guid}.jpg`);
        assert.equal(result.directory.path, fs.realpathSync(cacheDir));
        assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(cacheDir, `${guid}.jpg`)).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: rejects a cached JPEG symlink without reading its target", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-symlink-"));
    const cacheDir = path.join(dir, "cache");
    const canary = path.join(dir, "outside.jpg");
    try {
        const guid = VALID_GUID;
        fs.mkdirSync(cacheDir);
        fs.writeFileSync(canary, "PRIVATE-CANARY");
        fs.symlinkSync(canary, path.join(cacheDir, `${guid}.jpg`));

        assert.equal(await resolveBackgroundJpeg({ messagesDir: dir, cacheDir, channelGuid: guid }), null);
        assert.equal(fs.readFileSync(canary, "utf8"), "PRIVATE-CANARY");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

for (const unsafeKind of ["symlink", "hardlink", "directory", "oversized"] as const) {
    test(`resolveBackgroundJpeg: rejects a ${unsafeKind} source archive before running a system tool`, async () => {
        const fixture = transcriptBackgroundFixture(`tbg-source-${unsafeKind}-`);
        const source = sourceArchivePath(fixture.messagesDir);
        const canary = path.join(fixture.root, "outside.aar");
        fs.writeFileSync(canary, "PRIVATE-ARCHIVE-CANARY");
        fs.unlinkSync(source);
        if (unsafeKind === "symlink") {
            fs.symlinkSync(canary, source);
        } else if (unsafeKind === "hardlink") {
            fs.linkSync(canary, source);
        } else if (unsafeKind === "directory") {
            fs.mkdirSync(source);
        } else {
            const fd = fs.openSync(source, "w", 0o600);
            try {
                fs.ftruncateSync(fd, TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES + 1);
            } finally {
                fs.closeSync(fd);
            }
        }
        let commandCalls = 0;
        const runner: TranscriptBackgroundCommandRunner = async () => {
            commandCalls += 1;
            return "";
        };

        try {
            assert.equal(
                await resolveBackgroundJpeg(
                    { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                    runner
                ),
                null
            );
            assert.equal(commandCalls, 0);
            assert.equal(fs.readFileSync(canary, "utf8"), "PRIVATE-ARCHIVE-CANARY");
            assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
        } finally {
            fs.rmSync(fixture.root, { recursive: true, force: true });
        }
    });
}

const invalidArchiveManifests: ReadonlyArray<readonly [string, string]> = [
    [
        "traversing path",
        JSON.stringify([
            { TYP: "F", PAT: ARCHIVE_BACKGROUND_PATH, DAT: 4 },
            { TYP: "F", PAT: "../outside.HEIC", DAT: 1 }
        ])
    ],
    ["absolute path", archiveManifest({ PAT: "/private/tmp/outside.HEIC" })],
    ["special target type", archiveManifest({ TYP: "L" })],
    [
        "duplicate target",
        JSON.stringify([
            { TYP: "F", PAT: ARCHIVE_BACKGROUND_PATH, DAT: 4 },
            { TYP: "F", PAT: ARCHIVE_BACKGROUND_PATH, DAT: 4 }
        ])
    ],
    ["missing target size", archiveManifest({ DAT: undefined })],
    ["non-finite target size", archiveManifest({ DAT: Number.NaN })],
    ["oversized target", archiveManifest({ DAT: TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES + 1 })]
];

for (const [caseName, manifest] of invalidArchiveManifests) {
    test(`resolveBackgroundJpeg: rejects a manifest with ${caseName} before extraction`, async () => {
        const fixture = transcriptBackgroundFixture("tbg-manifest-");
        const calls: string[] = [];
        const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
            calls.push(`${executable}:${args[0] ?? ""}`);
            return executable === "/usr/bin/aa" && args[0] === "list" ? manifest : "";
        };

        try {
            assert.equal(
                await resolveBackgroundJpeg(
                    { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                    runner
                ),
                null
            );
            assert.deepEqual(calls, ["/usr/bin/aa:list"]);
            assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
        } finally {
            fs.rmSync(fixture.root, { recursive: true, force: true });
        }
    });
}

test("resolveBackgroundJpeg: filters AppleArchive entries and caches only verified bounded output", async () => {
    const fixture = transcriptBackgroundFixture("tbg-command-");
    const calls: Array<{
        executable: string;
        args: readonly string[];
        timeoutMs: number;
        inputPath: string;
        outputDirectory: string | undefined;
    }> = [];
    const runner: TranscriptBackgroundCommandRunner = async (executable, args, options) => {
        calls.push({
            executable,
            args,
            timeoutMs: options.timeoutMs,
            inputPath: options.inputPath,
            outputDirectory: options.outputDirectory
        });
        if (executable === "/usr/bin/aa") {
            if (args[0] === "list") return archiveManifest();
            const destination = commandArgument(args, "-d");
            fs.writeFileSync(path.join(destination, "source.heic"), "HEIC", { mode: 0o644 });
            return "";
        }
        if (args[0] === "-g") return SIPS_SIZE_OUTPUT;

        const source = args[3];
        const output = commandArgument(args, "--out");
        assert.ok(source);
        assert.equal(fs.readFileSync(source, "utf8"), "HEIC");
        assert.equal(fs.statSync(source).mode & 0o777, 0o600);
        fs.writeFileSync(output, "JPEG", { mode: 0o644 });
        return "";
    };

    try {
        const result = await resolveBackgroundJpeg(
            { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
            runner
        );

        assert.ok(result);
        assert.equal(fs.readFileSync(path.join(result.directory.path, result.fileName), "utf8"), "JPEG");
        assert.equal(fs.statSync(path.join(result.directory.path, result.fileName)).mode & 0o777, 0o600);
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), [`${VALID_GUID}.jpg`]);
        assert.equal(calls.length, 4);
        assert.deepEqual(calls.map(call => call.executable), ["/usr/bin/aa", "/usr/bin/aa", "/usr/bin/sips", "/usr/bin/sips"]);
        assert.deepEqual(calls.map(call => call.timeoutMs), [30_000, 30_000, 30_000, 30_000]);

        const listArgs = calls[0]!.args;
        assert.deepEqual(listArgs.slice(0, 3), ["list", "-list-format", "json"]);
        const extractArgs = calls[1]!.args;
        assert.equal(commandArgument(extractArgs, "-include-type"), "f");
        assert.equal(
            commandArgument(extractArgs, "-include-regex"),
            "^output[.]layerStack/portrait-layer_background[.]HEIC$"
        );
        const renameIndex = extractArgs.indexOf("-rename");
        assert.deepEqual(extractArgs.slice(renameIndex, renameIndex + 3), [
            "-rename",
            ARCHIVE_BACKGROUND_PATH,
            "source.heic"
        ]);
        assert.ok(extractArgs.includes("-ignore-cpio-hlc"));
        assert.equal(commandArgument(extractArgs, "-exclude-field"), "uid,gid,mod,flg,xat,acl");

        // Each sandboxed run names the one file it may read and, when it writes, its one folder.
        const [list, extract, sips, sizeCheck] = calls;
        assert.equal(path.basename(list!.inputPath), "background.aar");
        assert.equal(commandArgument(list!.args, "-i"), list!.inputPath);
        assert.equal(list!.outputDirectory, undefined);
        assert.equal(extract!.inputPath, list!.inputPath);
        assert.equal(extract!.outputDirectory, commandArgument(extractArgs, "-d"));
        assert.equal(path.basename(sips!.inputPath), "source.heic");
        assert.equal(sips!.inputPath, sips!.args[3]);
        assert.equal(sips!.outputDirectory, path.dirname(commandArgument(sips!.args, "--out")));
        assert.notEqual(sips!.outputDirectory, extract!.outputDirectory);
        // Before caching, sips reads the rendered JPEG's size back, and may only read that file.
        const renderedPath = commandArgument(sips!.args, "--out");
        assert.deepEqual(sizeCheck!.args, ["-g", "pixelWidth", "-g", "pixelHeight", renderedPath]);
        assert.equal(sizeCheck!.inputPath, renderedPath);
        assert.equal(sizeCheck!.outputDirectory, undefined);
    } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: a real bounded AppleArchive produces one owner-only JPEG", async t => {
    const fixture = transcriptBackgroundFixture("tbg-real-archive-");
    try {
        // A real HEIC, like the background Messages caches, made with plain sips as test setup.
        const archiveSource = path.join(fixture.root, "archive-source");
        const layerDirectory = path.join(archiveSource, "output.layerStack");
        fs.mkdirSync(layerDirectory, { recursive: true });
        if (!writeGrayHeic(path.join(layerDirectory, "portrait-layer_background.HEIC"))) {
            t.skip("this Mac cannot encode HEIC");
            return;
        }
        fs.unlinkSync(sourceArchivePath(fixture.messagesDir));
        execFileSync("/usr/bin/aa", [
            "archive",
            "-d",
            archiveSource,
            "-o",
            sourceArchivePath(fixture.messagesDir)
        ]);

        const result = await resolveBackgroundJpeg({
            messagesDir: fixture.messagesDir,
            cacheDir: fixture.cacheDir,
            channelGuid: VALID_GUID
        });

        assert.ok(result);
        const output = path.join(result.directory.path, result.fileName);
        assert.deepEqual(fs.readFileSync(output).subarray(0, 2), Buffer.from([0xff, 0xd8]));
        assert.equal(fs.statSync(output).mode & 0o777, 0o600);
        assert.equal(fs.statSync(output).nlink, 1);
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), [`${VALID_GUID}.jpg`]);
        // The cached JPEG holds the real picture, not an empty or all-black one.
        assertGrayPicture(output, 64, 48);
    } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

for (const unsafeKind of ["symlink", "hardlink", "fifo", "oversized"] as const) {
    test(`resolveBackgroundJpeg: rejects an extracted ${unsafeKind} before invoking sips`, async () => {
        const fixture = transcriptBackgroundFixture(`tbg-${unsafeKind}-`);
        const canary = path.join(fixture.root, "outside.HEIC");
        fs.writeFileSync(canary, "PRIVATE-CANARY");
        let sipsCalls = 0;
        const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
            if (executable === "/usr/bin/sips") {
                sipsCalls += 1;
                return "";
            }
            if (args[0] === "list") return archiveManifest();

            const destination = commandArgument(args, "-d");
            const candidate = path.join(destination, "source.heic");
            if (unsafeKind === "symlink") {
                fs.symlinkSync(canary, candidate);
            } else if (unsafeKind === "hardlink") {
                fs.linkSync(canary, candidate);
            } else if (unsafeKind === "fifo") {
                execFileSync("/usr/bin/mkfifo", [candidate]);
            } else {
                const fd = fs.openSync(candidate, "w", 0o600);
                try {
                    fs.ftruncateSync(fd, TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES + 1);
                } finally {
                    fs.closeSync(fd);
                }
            }
            return "";
        };

        try {
            const result = await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                runner
            );

            assert.equal(result, null);
            assert.equal(sipsCalls, 0);
            assert.equal(fs.readFileSync(canary, "utf8"), "PRIVATE-CANARY");
            assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
        } finally {
            fs.rmSync(fixture.root, { recursive: true, force: true });
        }
    });
}

for (const unsafeKind of ["symlink", "hardlink", "directory", "oversized"] as const) {
    test(`resolveBackgroundJpeg: rejects a ${unsafeKind} sips output without caching it`, async () => {
        const fixture = transcriptBackgroundFixture(`tbg-output-${unsafeKind}-`);
        const canary = path.join(fixture.root, "outside.jpg");
        fs.writeFileSync(canary, "PRIVATE-JPEG-CANARY");
        const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
            if (executable === "/usr/bin/aa") {
                if (args[0] === "list") return archiveManifest();
                fs.writeFileSync(path.join(commandArgument(args, "-d"), "source.heic"), "HEIC");
                return "";
            }

            const output = commandArgument(args, "--out");
            if (unsafeKind === "symlink") {
                fs.symlinkSync(canary, output);
            } else if (unsafeKind === "hardlink") {
                fs.linkSync(canary, output);
            } else if (unsafeKind === "directory") {
                fs.mkdirSync(output);
            } else {
                const fd = fs.openSync(output, "w", 0o600);
                try {
                    fs.ftruncateSync(fd, TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES + 1);
                } finally {
                    fs.closeSync(fd);
                }
            }
            return "";
        };

        try {
            assert.equal(
                await resolveBackgroundJpeg(
                    { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                    runner
                ),
                null
            );
            assert.equal(fs.readFileSync(canary, "utf8"), "PRIVATE-JPEG-CANARY");
            assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
        } finally {
            fs.rmSync(fixture.root, { recursive: true, force: true });
        }
    });
}

test("resolveBackgroundJpeg: does not cache a JPEG whose size sips cannot read back", async () => {
    // Like the empty JPEG sandboxed sips wrote for HEIC before it could open IOSurface: the
    // conversion exits 0, but reading the output's size back prints <nil> (as real sips does).
    const fixture = transcriptBackgroundFixture("tbg-unreadable-output-");
    const sizeChecks: string[] = [];
    const runner: TranscriptBackgroundCommandRunner = async (executable, args, options) => {
        if (executable === "/usr/bin/aa") {
            if (args[0] === "list") return archiveManifest();
            fs.writeFileSync(path.join(commandArgument(args, "-d"), "source.heic"), "HEIC");
            return "";
        }
        if (args[0] === "-g") {
            sizeChecks.push(options.inputPath);
            return `${options.inputPath}\n  pixelWidth: <nil>\n  pixelHeight: <nil>\n`;
        }
        fs.writeFileSync(commandArgument(args, "--out"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return "";
    };

    try {
        assert.equal(
            await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                runner
            ),
            null
        );
        assert.equal(sizeChecks.length, 1);
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), [], "nothing cached and no temporary folder left");
    } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: refuses to cache when extraction leaves an unexpected entry", async () => {
    const fixture = transcriptBackgroundFixture("tbg-extra-entry-");
    const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
        if (executable === "/usr/bin/aa") {
            if (args[0] === "list") return archiveManifest();
            const destination = commandArgument(args, "-d");
            fs.writeFileSync(path.join(destination, "source.heic"), "HEIC");
            fs.writeFileSync(path.join(destination, "unexpected.txt"), "UNEXPECTED");
            return "";
        }
        if (args[0] === "-g") return SIPS_SIZE_OUTPUT;
        fs.writeFileSync(commandArgument(args, "--out"), "JPEG");
        return "";
    };

    try {
        assert.equal(
            await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                runner
            ),
            null
        );
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
    } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: cleans the first temporary directory when creating the second fails", async () => {
    const fixture = transcriptBackgroundFixture("tbg-second-temp-");
    const originalMkdtempSync = fs.mkdtempSync;
    let commandCalls = 0;
    fs.mkdtempSync = ((prefix: string, options?: Parameters<typeof fs.mkdtempSync>[1]) => {
        if (prefix.includes(".render-")) throw new Error("injected second temporary-directory failure");
        return originalMkdtempSync(prefix, options as never);
    }) as typeof fs.mkdtempSync;

    try {
        assert.equal(
            await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                async () => {
                    commandCalls += 1;
                    return "";
                }
            ),
            null
        );
        assert.equal(commandCalls, 0);
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
    } finally {
        fs.mkdtempSync = originalMkdtempSync;
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: cleanup denial prevents a successful cache commit", async () => {
    const fixture = transcriptBackgroundFixture("tbg-cleanup-denied-");
    const originalRmdirSync = fs.rmdirSync;
    let denied = false;
    fs.rmdirSync = ((target: fs.PathLike) => {
        if (String(target).includes(".render-")) {
            denied = true;
            throw Object.assign(new Error("injected cleanup denial"), { code: "EACCES" });
        }
        return originalRmdirSync(target);
    }) as typeof fs.rmdirSync;
    const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
        if (executable === "/usr/bin/aa") {
            if (args[0] === "list") return archiveManifest();
            fs.writeFileSync(path.join(commandArgument(args, "-d"), "source.heic"), "HEIC");
            return "";
        }
        if (args[0] === "-g") return SIPS_SIZE_OUTPUT;
        fs.writeFileSync(commandArgument(args, "--out"), "JPEG");
        return "";
    };

    try {
        assert.equal(
            await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                runner
            ),
            null
        );
        assert.equal(denied, true);
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
    } finally {
        fs.rmdirSync = originalRmdirSync;
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

test("resolveBackgroundJpeg: removes partial render output when the bounded sips command fails", async () => {
    const fixture = transcriptBackgroundFixture("tbg-partial-");
    const runner: TranscriptBackgroundCommandRunner = async (executable, args) => {
        if (executable === "/usr/bin/aa") {
            if (args[0] === "list") return archiveManifest();
            const destination = commandArgument(args, "-d");
            fs.writeFileSync(path.join(destination, "source.heic"), "HEIC");
            return "";
        }

        fs.writeFileSync(commandArgument(args, "--out"), "PARTIAL-JPEG");
        throw Object.assign(new Error("sips timed out"), { killed: true, signal: "SIGKILL" });
    };

    try {
        assert.equal(
            await resolveBackgroundJpeg(
                { messagesDir: fixture.messagesDir, cacheDir: fixture.cacheDir, channelGuid: VALID_GUID },
                runner
            ),
            null
        );
        assert.deepEqual(fs.readdirSync(fixture.cacheDir), []);
    } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
    }
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeE2eTempDir } from "./e2e-temp-dir.mts";

// Each test works inside its own sandbox folder, which stands in for the system temp folder.
let sandbox: string;

beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-temp-dir-test-"));
});

afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
});

describe("removeE2eTempDir", () => {
    it("deletes a gator-e2e- folder directly inside the temp root, with everything in it", () => {
        const target = path.join(sandbox, "gator-e2e-abc123");
        fs.mkdirSync(path.join(target, "logs"), { recursive: true });
        fs.writeFileSync(path.join(target, "logs", "bbd.log"), "log line\n");

        removeE2eTempDir(target, sandbox);

        expect(fs.existsSync(target)).toBe(false);
    });

    it("uses the system temp folder when no root is given", () => {
        const target = fs.mkdtempSync(path.join(os.tmpdir(), "gator-e2e-"));

        removeE2eTempDir(target);

        expect(fs.existsSync(target)).toBe(false);
    });

    it("does nothing when the folder is already gone", () => {
        expect(() => removeE2eTempDir(path.join(sandbox, "gator-e2e-gone00"), sandbox)).not.toThrow();
    });

    it.each([
        ["a folder with another name", "keep-abc123"],
        ["the bare prefix", "gator-e2e-"],
        ["a gator-e2e- folder one level deeper", path.join("nested", "gator-e2e-abc123")]
    ])("refuses %s and leaves it in place", (_label, relative) => {
        const target = path.join(sandbox, relative);
        fs.mkdirSync(target, { recursive: true });

        expect(() => removeE2eTempDir(target, sandbox)).toThrow(/refusing to delete/);
        expect(fs.existsSync(target)).toBe(true);
    });

    it("refuses a gator-e2e- folder inside a different root", () => {
        const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-temp-dir-other-"));
        try {
            const target = path.join(otherRoot, "gator-e2e-abc123");
            fs.mkdirSync(target);

            expect(() => removeE2eTempDir(target, sandbox)).toThrow(/refusing to delete/);
            expect(fs.existsSync(target)).toBe(true);
        } finally {
            fs.rmSync(otherRoot, { recursive: true, force: true });
        }
    });

    it("refuses a symlink named like an E2E folder and keeps what it points to", () => {
        const kept = path.join(sandbox, "keep-me");
        fs.mkdirSync(kept);
        fs.writeFileSync(path.join(kept, "file.txt"), "keep");
        const link = path.join(sandbox, "gator-e2e-link00");
        fs.symlinkSync(kept, link);

        expect(() => removeE2eTempDir(link, sandbox)).toThrow(/refusing to delete/);
        expect(fs.existsSync(path.join(kept, "file.txt"))).toBe(true);
    });
});

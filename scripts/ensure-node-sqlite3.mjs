#!/usr/bin/env node
/**
 * Verify the better-sqlite3 13 platform prebuild before tests start.
 *
 * Version 13 ships Node-API binaries in `prebuilds/<platform>-<arch>.node`; the same
 * platform binary works in supported Node and Electron runtimes. Older versions used
 * ABI-specific `build/Release` output, so this script once swapped compiled files after
 * electron-rebuild. Keeping that old mutation path would now repair the wrong file while
 * the package continued loading a broken prebuild. Fail clearly and let a clean `npm ci`
 * restore the lockfile-verified artifact instead of modifying installed dependencies.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = path.join(repoRoot, "node_modules", "better-sqlite3");
const require = createRequire(import.meta.url);

function platformTarget() {
    if (process.platform === "linux") {
        const glibc = process.report?.getReport().header.glibcVersionRuntime;
        return `${glibc ? "linux" : "linuxmusl"}-${process.arch}`;
    }
    return `${process.platform}-${process.arch}`;
}

const binaryPath = path.join(pkgDir, "prebuilds", `${platformTarget()}.node`);
let binaryStat;
try {
    binaryStat = fs.lstatSync(binaryPath);
} catch (error) {
    throw new Error(`[native-check] better-sqlite3 platform prebuild is missing; run npm ci (${binaryPath})`, {
        cause: error
    });
}
if (!binaryStat.isFile() || binaryStat.isSymbolicLink()) {
    throw new Error(`[native-check] better-sqlite3 platform prebuild is not a regular file; run npm ci (${binaryPath})`);
}

try {
    // Requiring the package is not sufficient: it loads the native addon lazily when a
    // database is opened. Exercise that exact path with an in-memory database.
    const Database = require(pkgDir);
    new Database(":memory:").close();
} catch (error) {
    throw new Error("[native-check] better-sqlite3 could not open SQLite; run npm ci", { cause: error });
}

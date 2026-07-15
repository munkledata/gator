#!/usr/bin/env node
/**
 * Self-healing ABI guard for better-sqlite3 (see UI_COVERAGE_PLAN.md sibling docs / memory).
 *
 * The repo has two runtimes that take turns loading the SAME compiled addon: the system
 * Node (tests, E2E daemon) and Electron's embedded Node (the shipped app). Every
 * `npm run build`/`start` in packages/server runs electron-rebuild, reshaping the addon
 * for Electron — after which any plain-Node consumer dies with ERR_DLOPEN_FAILED. That
 * mismatch is permanent by design (Electron numbers its ABI independently), so this
 * script makes RECOVERY automatic instead:
 *
 *   1. Try to load better-sqlite3. Loads fine -> stash a copy of the binary in the
 *      per-ABI cache (so future swaps are instant) and exit. Zero cost when healthy.
 *   2. Load fails with the ABI error -> stash the current (foreign) binary under ITS
 *      ABI number, then restore the cached binary for OUR ABI if we have one (instant).
 *   3. No cached binary -> compile from source via the module's own build-release
 *      (~1 min). Plain `npm rebuild` is NOT used: it can silently keep a stale prebuilt.
 *
 * Wired as `pretest` in packages/bbd and ahead of the UI E2E, so nobody ever runs it by
 * hand. Cache lives in node_modules/.abi-cache (wiped by a fresh install, correctly —
 * new dependency versions must recompile).
 */
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = path.join(repoRoot, "node_modules", "better-sqlite3");
const binaryPath = path.join(pkgDir, "build", "Release", "better_sqlite3.node");
const cacheDir = path.join(repoRoot, "node_modules", ".abi-cache");
const ourAbi = process.versions.modules;
const cachePathFor = (abi) => path.join(cacheDir, `better_sqlite3-abi${abi}.node`);

const require = createRequire(import.meta.url);

function loads() {
    try {
        // Requiring the package is NOT enough — better-sqlite3 loads the native addon
        // lazily inside the Database constructor. Actually open (and close) a database.
        const Database = require(pkgDir);
        new Database(":memory:").close();
        return { ok: true };
    } catch (err) {
        return { ok: false, err };
    }
}

function stash(abi) {
    if (!fs.existsSync(binaryPath)) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.copyFileSync(binaryPath, cachePathFor(abi));
}

function rebuildFromSource() {
    console.log("[abi-guard] compiling better-sqlite3 for Node ABI " + ourAbi + " (~1 min, one-time per ABI)...");
    execSync("npm run build-release", { cwd: pkgDir, stdio: "inherit" });
}

const first = loads();
if (first.ok) {
    stash(ourAbi); // keep the healthy binary on the shelf for instant future swaps
    process.exit(0);
}
if (first.err?.code !== "ERR_DLOPEN_FAILED") {
    // Not the ABI problem (missing module, corrupt install) — surface it, don't mask it.
    throw first.err;
}

// The load error names the ABI the binary was built for ("...using NODE_MODULE_VERSION 136").
// NB: the message hard-wraps, so "using" and the number may be split across lines.
const foreignAbi = /using\s+NODE_MODULE_VERSION\s+(\d+)/.exec(String(first.err.message))?.[1];
if (foreignAbi && foreignAbi !== ourAbi) stash(foreignAbi); // save Electron's shape before overwriting

const cached = cachePathFor(ourAbi);
if (fs.existsSync(cached)) {
    console.log(`[abi-guard] binary was built for ABI ${foreignAbi ?? "?"}; restoring cached ABI-${ourAbi} binary`);
    fs.copyFileSync(cached, binaryPath);
} else {
    rebuildFromSource();
}

const second = loads();
if (!second.ok) {
    // Cached copy went stale (e.g. dependency version changed under it) — recompile once.
    fs.rmSync(cached, { force: true });
    rebuildFromSource();
    const third = loads();
    if (!third.ok) throw third.err;
}
stash(ourAbi);
console.log("[abi-guard] better-sqlite3 ready for Node ABI " + ourAbi);

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_INITIAL_UI_JS_BUDGET_BYTES = 625 * 1024;
// The thin dashboard client (B8-67/68) took about 27 KiB off the total, which measured 815.16 KiB
// afterwards. The 854 KiB ceiling stays (owner decision 15) so B9 UI fixes have room without a
// budget review.
export const DEFAULT_TOTAL_UI_JS_BUDGET_BYTES = 854 * 1024;

function javascriptFiles(root) {
    const pending = [root];
    const found = [];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!current) continue;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            if (entry.isDirectory()) pending.push(absolute);
            else if (entry.isFile() && entry.name.endsWith(".js")) found.push(absolute);
        }
    }
    return found;
}

function initialJavascriptFiles(buildDir) {
    const manifestPath = path.join(buildDir, ".vite", "manifest.json");
    assert.ok(fs.existsSync(manifestPath), `Vite manifest does not exist: ${manifestPath}`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entryKeys = Object.entries(manifest)
        .filter(([, record]) => record.isEntry)
        .map(([key]) => key);
    assert.ok(entryKeys.length > 0, "Vite manifest contains no JavaScript entry");

    const files = new Set();
    const visited = new Set();
    function visit(key) {
        if (visited.has(key)) return;
        visited.add(key);
        const record = manifest[key];
        assert.ok(record, `Vite manifest references missing import: ${key}`);
        if (record.file?.endsWith(".js")) files.add(path.join(buildDir, record.file));
        for (const importedKey of record.imports ?? []) visit(importedKey);
    }
    for (const key of entryKeys) visit(key);
    assert.ok(files.size > 0, "Vite manifest contains no initial JavaScript assets");
    for (const file of files) assert.ok(fs.existsSync(file), `manifest JavaScript asset does not exist: ${file}`);
    return [...files];
}

export function checkUiBundle(buildDir, {
    initialBudgetBytes = DEFAULT_INITIAL_UI_JS_BUDGET_BYTES,
    totalBudgetBytes = DEFAULT_TOTAL_UI_JS_BUDGET_BYTES
} = {}) {
    assert.ok(fs.existsSync(buildDir), `UI build directory does not exist: ${buildDir}`);
    const allFiles = javascriptFiles(buildDir);
    assert.ok(allFiles.length > 0, `no JavaScript assets found under ${buildDir}`);
    // The dashboard trusts its daemon's Zod checks and ships no Zod. Zod 4 keeps every schema's
    // internals under `_zod`, a property name that minification cannot rename.
    for (const file of allFiles) {
        assert.ok(
            !fs.readFileSync(file, "utf8").includes("_zod"),
            `UI JavaScript contains Zod (${path.relative(buildDir, file)})`
        );
    }
    const initialFiles = initialJavascriptFiles(buildDir);
    const initialBytes = initialFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    const totalBytes = allFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    assert.ok(
        initialBytes <= initialBudgetBytes,
        `initial UI JavaScript is ${(initialBytes / 1024).toFixed(2)} KiB, above the ${(initialBudgetBytes / 1024).toFixed(0)} KiB budget`
    );
    assert.ok(
        totalBytes <= totalBudgetBytes,
        `total UI JavaScript is ${(totalBytes / 1024).toFixed(2)} KiB, above the ${(totalBudgetBytes / 1024).toFixed(0)} KiB budget`
    );
    return {
        initialBytes,
        initialFiles: initialFiles.length,
        initialBudgetBytes,
        totalBytes,
        totalFiles: allFiles.length,
        totalBudgetBytes
    };
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
    const buildDir = path.resolve(process.argv[2] ?? "packages/ui/build");
    const result = checkUiBundle(buildDir);
    console.log(
        `UI JavaScript budgets passed: initial ${(result.initialBytes / 1024).toFixed(2)} KiB / ${(result.initialBudgetBytes / 1024).toFixed(0)} KiB across ${result.initialFiles} file(s); total ${(result.totalBytes / 1024).toFixed(2)} KiB / ${(result.totalBudgetBytes / 1024).toFixed(0)} KiB across ${result.totalFiles} file(s)`
    );
}

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    checkUiBundle,
    DEFAULT_INITIAL_UI_JS_BUDGET_BYTES,
    DEFAULT_TOTAL_UI_JS_BUDGET_BYTES
} from "./check-ui-bundle.mjs";

const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture({ entryBytes, staticBytes = 0, dynamicBytes = 0, cssBytes = 0 }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-ui-budget-"));
    temporaryRoots.push(root);
    const assets = path.join(root, "assets");
    fs.mkdirSync(path.join(root, ".vite"), { recursive: true });
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "entry.js"), Buffer.alloc(entryBytes));
    fs.writeFileSync(path.join(assets, "static.js"), Buffer.alloc(staticBytes));
    fs.writeFileSync(path.join(assets, "dynamic.js"), Buffer.alloc(dynamicBytes));
    fs.writeFileSync(path.join(assets, "styles.css"), Buffer.alloc(cssBytes));
    fs.writeFileSync(path.join(root, ".vite", "manifest.json"), JSON.stringify({
        "src/index.tsx": {
            file: "assets/entry.js",
            isEntry: true,
            imports: ["_static.js"],
            dynamicImports: ["src/route.tsx"]
        },
        "_static.js": { file: "assets/static.js" },
        "src/route.tsx": { file: "assets/dynamic.js", isDynamicEntry: true }
    }));
    return root;
}

test("UI bundle defaults keep the reviewed initial and total ceilings", () => {
    assert.equal(DEFAULT_INITIAL_UI_JS_BUDGET_BYTES, 625 * 1024);
    assert.equal(DEFAULT_TOTAL_UI_JS_BUDGET_BYTES, 854 * 1024);
});

test("UI bundle budget counts static imports as initial and excludes lazy routes", () => {
    const result = checkUiBundle(
        fixture({ entryBytes: 60, staticBytes: 40, dynamicBytes: 100, cssBytes: 500 }),
        { initialBudgetBytes: 100, totalBudgetBytes: 200 }
    );
    assert.equal(result.initialBytes, 100);
    assert.equal(result.totalBytes, 200);
});

test("UI bundle budget fails when initial JavaScript exceeds its budget", () => {
    assert.throws(
        () => checkUiBundle(fixture({ entryBytes: 101 }), { initialBudgetBytes: 100, totalBudgetBytes: 200 }),
        /initial UI JavaScript is 0\.10 KiB, above the 0 KiB budget/
    );
});

test("UI bundle budget also caps all lazy chunks", () => {
    assert.throws(
        () => checkUiBundle(
            fixture({ entryBytes: 50, dynamicBytes: 151 }),
            { initialBudgetBytes: 100, totalBudgetBytes: 200 }
        ),
        /total UI JavaScript is 0\.20 KiB, above the 0 KiB budget/
    );
});

test("UI bundle budget fails when a JavaScript asset contains Zod", () => {
    for (const file of ["entry.js", "dynamic.js"]) {
        const root = fixture({ entryBytes: 0 });
        fs.writeFileSync(path.join(root, "assets", file), "x._zod.def");
        assert.throws(() => checkUiBundle(root, { initialBudgetBytes: 100, totalBudgetBytes: 200 }), {
            message: `UI JavaScript contains Zod (${path.join("assets", file)})`
        });
    }
});

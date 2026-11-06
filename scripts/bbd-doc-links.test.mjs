import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = path.join(repositoryRoot, "packages/bbd/README.md");

test("bbd architecture documentation links every load-bearing boundary to existing source", () => {
    const source = fs.readFileSync(readmePath, "utf8");
    const requiredTargets = [
        "../server/src/main.ts",
        "src/daemon-entry.ts",
        "src/backend.ts",
        "src/api/registry.ts",
        "src/api/fastifyAdapter.ts",
        "src/api/socketAdapter.ts",
        "../ui/src/lib/apiClient.ts",
        "src/core/lifecycle.ts",
        "../protocol/src/v1/index.ts",
        "../protocol/src/helper/index.ts"
    ];

    for (const target of requiredTargets) {
        assert.match(source, new RegExp(`\\]\\(${target.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\)`));
    }

    const localTargets = [...source.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
        .map(match => match[1])
        .filter(target => !target.startsWith("http://") && !target.startsWith("https://") && !target.startsWith("#"));

    for (const target of localTargets) {
        const withoutAnchor = target.split("#", 1)[0];
        assert.ok(
            fs.existsSync(path.resolve(path.dirname(readmePath), withoutAnchor)),
            `bbd README link target does not exist: ${target}`
        );
    }
});

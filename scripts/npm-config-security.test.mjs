import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const npmConfig = readFileSync(new URL("../.npmrc", import.meta.url), "utf8");
const nodeVersion = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function assertReviewedNpmConfig(source) {
    const activeSettings = source
        .split(/[\r\n]+/u)
        .map(line => line.trim())
        .filter(line => line !== "" && !line.startsWith("#"));

    assert.deepEqual(
        activeSettings,
        ["ignore-scripts=true"],
        ".npmrc must contain only the reviewed install-script suppression"
    );
}

test("repository npm configuration cannot alter script execution", () => {
    assertReviewedNpmConfig(npmConfig);

    for (const mutation of [
        `${npmConfig}\nscript-shell=/usr/bin/true\n`,
        `${npmConfig}\rscript-shell=/usr/bin/true\r`,
        `${npmConfig}\nignore-scripts=false\n`
    ]) {
        assert.throws(() => assertReviewedNpmConfig(mutation));
    }
});

test("repository metadata pins the exact Node and npm toolchain", () => {
    assert.match(nodeVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(rootPackage.packageManager, "npm@11.19.0");
    assert.deepEqual(rootPackage.devEngines, {
        runtime: { name: "node", version: nodeVersion, onFail: "error" },
        packageManager: { name: "npm", version: "11.19.0", onFail: "error" }
    });
});

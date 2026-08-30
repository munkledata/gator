import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const npmConfig = readFileSync(new URL("../.npmrc", import.meta.url), "utf8");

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

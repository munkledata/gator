import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { rcsSourceBindingFromNativeManifest, stageAndVerifyRcsSource } from "./prepare-release-evidence.mjs";

function packagedManifest() {
    return {
        schemaVersion: 1,
        files: [
            {
                product: "gator-rcs",
                sha256: "b".repeat(64),
                license: {
                    correspondingSourceAsset: "gator-rcs-corresponding-source.tar.gz",
                    sourceRevision: "same-commit"
                },
                provenance: {
                    sourceRevision: "same-commit",
                    sourceBinarySha256: "a".repeat(64),
                    buildCommand: "GOTOOLCHAIN=go1.25.14 CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build"
                }
            }
        ]
    };
}

test("release source evidence binds the pre-sign binary rather than changed signed bytes", () => {
    assert.deepEqual(rcsSourceBindingFromNativeManifest(packagedManifest()), {
        goVersion: "1.25.14",
        binarySha256: "a".repeat(64)
    });
});

test("release source evidence rejects a missing pre-sign binary binding", () => {
    const manifest = packagedManifest();
    delete manifest.files[0].provenance.sourceBinarySha256;
    assert.throws(() => rcsSourceBindingFromNativeManifest(manifest), /does not bind the reviewed RCS source asset/);
});

test("release source evidence verifies the private staged copy", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-release-source-stage-"));
    try {
        const source = path.join(root, "source.tar.gz");
        const destination = path.join(root, "staged.tar.gz");
        const reviewedBytes = Buffer.from("reviewed corresponding source");
        writeFileSync(source, reviewedBytes);

        await stageAndVerifyRcsSource({
            source,
            destination,
            expectedSha256: createHash("sha256").update(reviewedBytes).digest("hex"),
            verify: stagedSource => {
                assert.equal(stagedSource, destination);
                writeFileSync(source, "changed original after staging");
                assert.deepEqual(readFileSync(stagedSource), reviewedBytes);
            }
        });

        assert.deepEqual(readFileSync(destination), reviewedBytes);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

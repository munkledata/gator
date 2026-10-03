import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    rcsSourceBindingFromNativeManifest,
    stageAndVerifyRcsSource,
    validateSbom,
    zrokSourceBindingFromNativeManifest
} from "./prepare-release-evidence.mjs";

const VERSION = "2.0.15";
const LOCKED_COMPONENTS = {
    electron: "42.11.10",
    "better-sqlite3": "13.0.3",
    "node-mac-contacts": "1.7.2",
    "node-mac-permissions": "2.5.0"
};

function packageLock() {
    return {
        lockfileVersion: 3,
        packages: {
            "": { name: "gator", version: VERSION },
            ...Object.fromEntries(
                Object.entries(LOCKED_COMPONENTS).map(([name, version]) => [`node_modules/${name}`, { version }])
            )
        }
    };
}

function releaseSbom() {
    return {
        bomFormat: "CycloneDX",
        specVersion: "1.6",
        metadata: {
            component: {
                name: "bluebubbles-server",
                version: VERSION,
                "bom-ref": `gator@${VERSION}`,
                purl: `pkg:npm/gator@${VERSION}`
            }
        },
        components: Object.entries(LOCKED_COMPONENTS).map(([name, version]) => ({
            type: "library",
            name,
            version,
            "bom-ref": `${name}@${version}`,
            purl: `pkg:npm/${name}@${version}`
        }))
    };
}

function reviewedNativeManifest() {
    return JSON.parse(
        readFileSync(new URL("../packages/server/appResources/native-binary-manifest.json", import.meta.url), "utf8")
    );
}

function packagedNativeManifest() {
    const manifest = reviewedNativeManifest();
    const zrok = manifest.files.find(entry => entry.product === "zrok");
    zrok.size += 1;
    zrok.sha256 = "f".repeat(64);
    return manifest;
}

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

test("release evidence preserves reviewed zrok provenance while allowing post-sign byte changes", () => {
    assert.deepEqual(zrokSourceBindingFromNativeManifest(packagedNativeManifest(), reviewedNativeManifest()), {
        sourceRevision: "6ff920390e77bf04b8e64871a049400cc417d871",
        binarySha256: "e33e92b5510bf7854e38548c5e2f54f535bac62af8db5996ec65152378787104"
    });
});

test("release evidence rejects changed or incomplete packaged zrok provenance", () => {
    const mutations = [
        manifest => manifest.files.push(structuredClone(manifest.files.find(entry => entry.product === "zrok"))),
        manifest => {
            manifest.files.find(entry => entry.product === "zrok").size = 0;
        },
        manifest => {
            manifest.files.find(entry => entry.product === "zrok").sha256 = "invalid";
        },
        manifest => {
            manifest.files.find(entry => entry.product === "zrok").provenance.sourceBinarySha256 = "0".repeat(64);
        },
        manifest => {
            delete manifest.files.find(entry => entry.product === "zrok").provenance.sourceArchiveSha256;
        },
        manifest => {
            delete manifest.files.find(entry => entry.product === "zrok").provenance.sbomSha256;
        },
        manifest => {
            manifest.files.find(entry => entry.product === "zrok").provenance.attestation.predicateType =
                "https://example.invalid/provenance";
        },
        manifest => {
            manifest.files.find(entry => entry.product === "zrok").provenance.admissionTransform = "unreviewed";
        }
    ];
    for (const mutate of mutations) {
        const packaged = packagedNativeManifest();
        mutate(packaged);
        assert.throws(
            () => zrokSourceBindingFromNativeManifest(packaged, reviewedNativeManifest()),
            /does not (?:bind exactly one reviewed|preserve the reviewed) zrok/
        );
    }
});

test("release SBOM binds every shipped native and Electron runtime to the package lock", () => {
    assert.doesNotThrow(() => validateSbom(releaseSbom(), VERSION, packageLock()));
});

test("release SBOM rejects a missing shipped Electron runtime", () => {
    const sbom = releaseSbom();
    sbom.components = sbom.components.filter(component => component.name !== "electron");
    assert.throws(
        () => validateSbom(sbom, VERSION, packageLock()),
        /does not contain exact locked shipped component electron@42\.11\.10/
    );
});

test("release SBOM rejects an Electron version that differs from the package lock", () => {
    const sbom = releaseSbom();
    const electron = sbom.components.find(component => component.name === "electron");
    electron.version = "42.10.0";
    electron["bom-ref"] = "electron@42.10.0";
    electron.purl = "pkg:npm/electron@42.10.0";
    assert.throws(
        () => validateSbom(sbom, VERSION, packageLock()),
        /does not contain exact locked shipped component electron@42\.11\.10/
    );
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

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const releaseWorkflowUrl = new URL("../.github/workflows/main.yml", import.meta.url);
const releaseWorkflowSource = readFileSync(releaseWorkflowUrl, "utf8");
const releaseWorkflow = parse(releaseWorkflowSource);
const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const serverPackage = JSON.parse(readFileSync(new URL("../packages/server/package.json", import.meta.url), "utf8"));

test("production release candidate retains the enforced reusable-CI and draft-last graph", () => {
    assert.equal(releaseWorkflow.name, "Production release candidate");
    assert.deepEqual(releaseWorkflow.on, { workflow_dispatch: null });
    assert.deepEqual(releaseWorkflow.permissions, {});
    assert.deepEqual(Object.keys(releaseWorkflow.jobs), [
        "validate-release-tag",
        "verified-ci",
        "build-sign-notarize",
        "attest-release",
        "publish-draft"
    ]);

    const { jobs } = releaseWorkflow;
    assert.equal(jobs["verified-ci"].needs, "validate-release-tag");
    assert.equal(jobs["verified-ci"].uses, "./.github/workflows/ci.yml");
    assert.deepEqual(jobs["build-sign-notarize"].needs, ["validate-release-tag", "verified-ci"]);
    assert.equal(jobs["build-sign-notarize"].environment, "production");
    assert.deepEqual(jobs["attest-release"].needs, ["validate-release-tag", "build-sign-notarize"]);
    assert.deepEqual(jobs["publish-draft"].needs, ["validate-release-tag", "build-sign-notarize", "attest-release"]);
    assert.deepEqual(jobs["publish-draft"].permissions, { contents: "write", attestations: "read" });

    const buildSteps = jobs["build-sign-notarize"].steps;
    const setupNode = buildSteps.find(step => step.uses?.startsWith("actions/setup-node@"));
    const npmActivation = buildSteps.find(step => step.name === "Activate pinned npm");
    const dependencyInstallIndex = buildSteps.findIndex(
        step => step.name === "Install locked dependencies and build application source"
    );
    const packageIndex = buildSteps.findIndex(step => step.name === "Package without publishing and notarize both layers");
    const electronDownloadIndex = buildSteps.findIndex(
        step => step.name === "Download the checksum-verified Electron binary"
    );
    const signingImportIndex = buildSteps.findIndex(step => step.name === "Import one temporary Developer ID identity");
    const finalVerifyIndex = buildSteps.findIndex(
        step => step.name === "Verify final package and prepare exact release evidence"
    );
    assert.deepEqual(setupNode.with, {
        "node-version": "24.19.0"
    });
    assert.deepEqual(npmActivation, {
        name: "Activate pinned npm",
        run:
            'test "$(node -p \'require("./package.json").packageManager\')" = "npm@11.19.0"\n' +
            "corepack enable npm\n" +
            "corepack install\n" +
            'test "$(npm --version)" = "11.19.0"\n'
    });
    assert.ok(dependencyInstallIndex >= 0 && dependencyInstallIndex < packageIndex);
    assert.ok(buildSteps.indexOf(npmActivation) < dependencyInstallIndex);
    assert.match(buildSteps[dependencyInstallIndex].run, /npm run -w @bluebubbles\/server rebuild/);
    assert.match(
        buildSteps[dependencyInstallIndex].run,
        /^npm sbom --sbom-format cyclonedx > "\$RELEASE_SBOM"$/m
    );
    assert.doesNotMatch(buildSteps[dependencyInstallIndex].run, /npm sbom[^\n]*--omit(?:=|\s)/);
    assert.match(buildSteps[packageIndex].run, /electron-builder build --mac --arm64 --publish never/);
    // The final verifier runs Electron's own binary, which npm ci never downloads. Fetch it right
    // after the install, before any signing credential enters the job.
    assert.deepEqual(buildSteps[electronDownloadIndex], {
        name: "Download the checksum-verified Electron binary",
        run: "node node_modules/electron/install.js"
    });
    assert.ok(dependencyInstallIndex < electronDownloadIndex);
    assert.ok(electronDownloadIndex < signingImportIndex);
    assert.ok(electronDownloadIndex < finalVerifyIndex);

    assert.match(releaseWorkflowSource, /gh release create "\$RELEASE_TAG"/);
    assert.match(releaseWorkflowSource, /^\s+--verify-tag \\\s*$/m);
    assert.match(releaseWorkflowSource, /^\s+--draft \\\s*$/m);
    assert.match(
        releaseWorkflowSource,
        /^\s+--notes "Requires Apple Silicon \(M1 or newer\) and macOS 15 or later\. Intel Macs are unsupported; no Intel or universal download is provided\. Zrok supports only open public, non-reserved shares from a v2 profile enrolled outside Gator; URLs may change whenever the share stops or Gator restarts\. Upgrade migration disables reserved or ambiguous legacy Zrok state locally and leaves remote reservations untouched; follow docs\/OPERATOR_RUNBOOK\.md before cleanup or re-enabling Zrok\." \\\s*$/m
    );
    assert.doesNotMatch(releaseWorkflowSource, /\bgh release (?:edit|publish)\b/);

    const actionRefs = [...releaseWorkflowSource.matchAll(/uses:\s+([^\s#]+)@([^\s#]+)/g)];
    assert.ok(actionRefs.length > 0);
    for (const [, action, revision] of actionRefs) {
        assert.match(revision, /^[0-9a-f]{40}$/, `${action} must use an immutable revision`);
    }
});

test("production release binds the exact RCS Corresponding Source asset before signing and publishing", () => {
    const asset = "gator-rcs-corresponding-source.tar.gz";
    const build = releaseWorkflow.jobs["build-sign-notarize"];
    const setupGoIndex = build.steps.findIndex(step => step.uses?.startsWith("actions/setup-go@"));
    const sourceIndex = build.steps.findIndex(step => step.name === "Prepare and verify RCS Corresponding Source");
    const importIndex = build.steps.findIndex(step => step.name === "Import one temporary Developer ID identity");
    assert.ok(setupGoIndex >= 0 && setupGoIndex < sourceIndex);
    assert.ok(sourceIndex < importIndex, "Corresponding Source must be complete before signing credentials enter");
    assert.deepEqual(build.steps[setupGoIndex].with, {
        "go-version-file": "packages/rcs-sidecar/go.mod",
        "cache-dependency-path": "packages/rcs-sidecar/go.sum"
    });
    assert.match(build.steps[sourceIndex].run, /prepare-rcs-corresponding-source\.mjs/);
    assert.match(build.steps[sourceIndex].run, /--source-date-epoch "\$SOURCE_DATE_EPOCH"/);
    assert.match(build.steps[sourceIndex].run, /go1\.25\.14/);
    assert.equal(build.steps[sourceIndex].id, "rcs-source");
    assert.match(build.steps[sourceIndex].run, /shasum -a 256 "\$RCS_SOURCE"/);

    const evidence = build.steps.find(step => step.name === "Verify final package and prepare exact release evidence");
    assert.match(evidence.run, /--rcs-source "\$RCS_SOURCE"/);
    assert.equal(evidence.env.EXPECTED_RCS_SOURCE_SHA256, "${{ steps.rcs-source.outputs.sha256 }}");
    assert.match(evidence.run, /--rcs-source-sha256 "\$EXPECTED_RCS_SOURCE_SHA256"/);
    const upload = build.steps.find(step => step.name === "Upload fixed release-candidate bytes");
    assert.match(upload.with.path, new RegExp(`${asset.replaceAll(".", "\\.")}$`, "m"));

    const attest = releaseWorkflow.jobs["attest-release"].steps.find(
        step => step.name === "Verify checksums and fixed file inventory"
    );
    const publish = releaseWorkflow.jobs["publish-draft"].steps.find(
        step => step.name === "Verify attestations and create draft last"
    );
    assert.match(attest.run, new RegExp(`"${asset.replaceAll(".", "\\.")}"`));
    assert.equal((publish.run.match(new RegExp(asset.replaceAll(".", "\\."), "g")) ?? []).length, 2);

    const evidenceSource = readFileSync(new URL("./prepare-release-evidence.mjs", import.meta.url), "utf8");
    assert.match(evidenceSource, /"--rcs-source"/);
    assert.match(evidenceSource, /"--rcs-source-sha256"/);
    assert.match(evidenceSource, /verifyRcsCorrespondingSourceArchive/);
    assert.match(evidenceSource, /binarySha256: rcsEntry\.provenance\.sourceBinarySha256/);
    assert.match(evidenceSource, /stageAndVerifyRcsSource/);
    assert.match(evidenceSource, /correspondingSource: names\.correspondingSource/);
});

test("retired standalone headless artifact cannot regain a workflow or package command", () => {
    assert.equal(existsSync(new URL("../.github/workflows/bbd-daemon.yml", import.meta.url)), false);
    for (const packageScripts of [rootPackage.scripts, serverPackage.scripts]) {
        for (const [name, command] of Object.entries(packageScripts)) {
            assert.doesNotMatch(`${name} ${command}`, /\b(?:postject|sea|headless)\b/i);
        }
    }
    assert.match(
        readFileSync(new URL("../README.md", import.meta.url), "utf8"),
        /standalone Node SEA prototype has been retired/
    );
});

test("local production release entry points remain fail closed", () => {
    assert.equal(rootPackage.scripts.release, "node ./scripts/release-disabled.mjs");
    assert.equal(rootPackage.scripts["release-server"], "node ./scripts/release-disabled.mjs");
    assert.equal(serverPackage.scripts.release, "node ../../scripts/release-disabled.mjs");

    for (const packageScripts of [rootPackage.scripts, serverPackage.scripts]) {
        for (const command of Object.values(packageScripts)) {
            assert.doesNotMatch(command, /--publish(?:=|\s+)always\b/);
        }
    }

    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./release-disabled.mjs", import.meta.url))], {
        encoding: "utf8"
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Local release commands intentionally cannot sign, notarize, or publish/);
    assert.match(result.stderr, /protected-tag GitHub workflow and remain draft releases/);
    assert.match(result.stderr, /npm run package:smoke/);
});

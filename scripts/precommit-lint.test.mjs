import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import lintStaged from "lint-staged";

import { createLintStagedConfig, WORKSPACE_LINT_SPECS, workspaceLintCommand } from "../lint-staged.config.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function runGit(cwd, args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
}

test("the root hook selects only staged code files and only runs non-mutating workspace linters", () => {
    const config = createLintStagedConfig(repositoryRoot);
    assert.deepEqual(
        Object.keys(config),
        WORKSPACE_LINT_SPECS.map(spec => spec.pattern)
    );

    const examples = new Map([
        ["packages/admin-contract", ["src/index.ts", "test/adminContract.test.ts"]],
        ["packages/protocol", ["src/index.ts", "test/envelope.test.ts"]],
        ["packages/bbd", ["src/index.ts", "test/api.test.ts"]],
        ["packages/ui", ["src/index.tsx"]],
        ["packages/server", ["src/preload.ts"]]
    ]);

    for (const { pattern, workspace } of WORKSPACE_LINT_SPECS) {
        const files = examples.get(workspace).map(file => path.join(repositoryRoot, workspace, file));
        const command = config[pattern](files);
        assert.match(command, /^node scripts\/lint-staged-workspace\.mjs [A-Za-z0-9_-]+$/);
        assert.deepEqual(JSON.parse(Buffer.from(command.split(" ").at(-1), "base64url").toString("utf8")), {
            workspace,
            files: examples.get(workspace)
        });
        assert.doesNotMatch(command, /\bprettier\b|--fix\b|\bnpm\s+(?:test|run\s+build)\b/);
    }

    assert.throws(
        () =>
            workspaceLintCommand({
                repositoryRoot,
                workspace: "packages/ui",
                files: [path.join(repositoryRoot, "packages/server/src/main.ts")]
            }),
        /refusing to lint a file outside packages\/ui/
    );

    const hook = fs.readFileSync(path.join(repositoryRoot, ".husky/pre-commit"), "utf8");
    assert.ok(hook.indexOf("node scripts/check-secrets.mjs") < hook.indexOf("lint-staged"));
    assert.match(hook, /\.\/node_modules\/\.bin\/lint-staged --config \.\/lint-staged\.config\.mjs/);
    assert.doesNotMatch(hook, /\bprettier\b|--fix\b|\bnpm\s+(?:test|run\s+build)\b|cd packages\/server/);

    const npmrc = fs.readFileSync(path.join(repositoryRoot, ".npmrc"), "utf8");
    assert.match(npmrc, /^ignore-scripts=true$/m);

    const packageManifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));
    assert.equal(packageManifest.scripts["hooks:install"], "husky");
    assert.equal(packageManifest.scripts.start, "npm run start -w @bluebubbles/server");
    assert.equal(packageManifest.devDependencies.concurrently, undefined);

    for (const relative of ["README.md", "CONTRIBUTING.md"]) {
        const documentation = fs.readFileSync(path.join(repositoryRoot, relative), "utf8");
        assert.match(documentation, /npm run hooks:install/);
        assert.doesNotMatch(documentation, /npm install`? activates|postinstall rebuilds/);
    }
});

test("lint-staged leaves an unstaged sentinel and the user's real index untouched", async () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-lint-staged-"));
    temporaryRoots.push(temporaryRoot);

    fs.symlinkSync(path.join(repositoryRoot, "node_modules"), path.join(temporaryRoot, "node_modules"), "dir");
    fs.mkdirSync(path.join(temporaryRoot, "scripts"));
    for (const file of ["lint-staged.config.mjs", "scripts/lint-staged-workspace.mjs"]) {
        fs.copyFileSync(path.join(repositoryRoot, file), path.join(temporaryRoot, file));
    }
    fs.writeFileSync(path.join(temporaryRoot, ".gitignore"), "node_modules/\n");
    fs.copyFileSync(path.join(repositoryRoot, "tsconfig.base.json"), path.join(temporaryRoot, "tsconfig.base.json"));
    fs.mkdirSync(path.join(temporaryRoot, "config/eslint"), { recursive: true });
    fs.copyFileSync(
        path.join(repositoryRoot, "config/eslint/shared.mjs"),
        path.join(temporaryRoot, "config/eslint/shared.mjs")
    );

    const fixtureWorkspaces = [
        { name: "admin-contract", eslintConfig: "eslint.config.mjs" },
        { name: "protocol", eslintConfig: "eslint.config.mjs" },
        { name: "bbd", eslintConfig: "eslint.config.mjs" },
        { name: "ui", eslintConfig: "eslint.config.mjs" },
        { name: "server", eslintConfig: "eslint.config.mjs" }
    ];
    const stagedFiles = [];
    for (const fixture of fixtureWorkspaces) {
        const fixtureRoot = path.join(temporaryRoot, "packages", fixture.name);
        const sourceRoot = path.join(fixtureRoot, "src");
        fs.mkdirSync(sourceRoot, { recursive: true });
        fs.copyFileSync(
            path.join(repositoryRoot, "packages", fixture.name, fixture.eslintConfig),
            path.join(fixtureRoot, fixture.eslintConfig)
        );
        fs.copyFileSync(
            path.join(repositoryRoot, "packages", fixture.name, "tsconfig.json"),
            path.join(fixtureRoot, "tsconfig.json")
        );
        const stagedFile = path.join(sourceRoot, fixture.name === "protocol" ? "staged 'quoted' file.ts" : "staged.ts");
        fs.writeFileSync(stagedFile, "export const staged = 1;\n");
        stagedFiles.push(stagedFile);
    }

    const sentinelFile = path.join(temporaryRoot, "packages/protocol/src/unstaged-sentinel.ts");
    fs.writeFileSync(sentinelFile, "export const sentinel = 1;\n");

    runGit(temporaryRoot, ["init", "--quiet"]);
    runGit(temporaryRoot, ["add", ".gitignore", "packages/protocol"]);
    runGit(temporaryRoot, [
        "-c",
        "user.name=Gator Test",
        "-c",
        "user.email=gator-test@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "baseline"
    ]);

    for (const stagedFile of stagedFiles) fs.writeFileSync(stagedFile, "export const staged = 2;\n");
    runGit(temporaryRoot, ["add", ...stagedFiles.map(file => path.relative(temporaryRoot, file))]);
    const sentinelSource = "export const sentinel = 1;\ndebugger;\n";
    fs.writeFileSync(sentinelFile, sentinelSource);
    const sentinelModifiedBefore = fs.statSync(sentinelFile, { bigint: true }).mtimeNs;

    const realIndexBefore = runGit(repositoryRoot, ["diff", "--cached", "--binary", "--no-ext-diff"]);
    const passed = await lintStaged({
        config: createLintStagedConfig(temporaryRoot),
        cwd: temporaryRoot,
        quiet: true,
        relative: false
    });
    const realIndexAfter = runGit(repositoryRoot, ["diff", "--cached", "--binary", "--no-ext-diff"]);

    assert.equal(passed, true);
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), sentinelSource);
    assert.equal(
        fs.statSync(sentinelFile, { bigint: true }).mtimeNs,
        sentinelModifiedBefore,
        "lint-staged must not write an unstaged file even if it contains a lint violation"
    );
    assert.equal(realIndexAfter, realIndexBefore, "the regression test must never operate on the user's index");
    assert.deepEqual(
        runGit(temporaryRoot, ["diff", "--cached", "--name-only"]).trim().split("\n").sort(),
        stagedFiles.map(file => path.relative(temporaryRoot, file)).sort()
    );
    assert.equal(runGit(temporaryRoot, ["diff", "--name-only"]).trim(), "packages/protocol/src/unstaged-sentinel.ts");

    // Success alone cannot prove ESLint actually ran: a shell-less `cd ... && eslint` silently
    // skipped it on macOS. An invalid staged file must fail, without changing either index.
    const invalidFile = stagedFiles[0];
    const invalidSource = "export const staged = 2;\ndebugger;\n";
    fs.writeFileSync(invalidFile, invalidSource);
    runGit(temporaryRoot, ["add", path.relative(temporaryRoot, invalidFile)]);
    const stagedBeforeFailure = runGit(temporaryRoot, ["diff", "--cached", "--binary"]);
    const rejected = await lintStaged({
        config: createLintStagedConfig(temporaryRoot),
        cwd: temporaryRoot,
        quiet: true,
        relative: false
    });
    assert.equal(rejected, false, "invalid staged code must really reach ESLint");
    assert.equal(runGit(temporaryRoot, ["diff", "--cached", "--binary"]), stagedBeforeFailure);
    assert.equal(fs.readFileSync(invalidFile, "utf8"), invalidSource);
    // On rejection lint-staged restores its safety backup, which may refresh mtimes. The
    // required invariant is that staged and unstaged content is restored byte-for-byte.
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), sentinelSource);
    assert.equal(runGit(repositoryRoot, ["diff", "--cached", "--binary", "--no-ext-diff"]), realIndexBefore);
});

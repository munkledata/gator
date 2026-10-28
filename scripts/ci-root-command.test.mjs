import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const readPackage = relativePath => JSON.parse(readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8"));

const rootPackage = readPackage("package.json");
const contractWorkspacePackages = new Map([
    ["packages/admin-contract/package.json", "tsc --noEmit"],
    [
        "packages/protocol/package.json",
        "tsc --project tsconfig.json --noEmit && tsc --project tsconfig.test.json --noEmit"
    ]
]);
const reviewedTypeScriptVersion = "5.6.3";
const reviewedArmPackageSmoke =
    "npm run build-ui && npm run build-bbd && npm run -w @bluebubbles/server rebuild && " +
    "npm run -w @bluebubbles/server build && (cd packages/server && " +
    "CSC_IDENTITY_AUTO_DISCOVERY=false GATOR_SIGN_ID=- ../../node_modules/.bin/electron-builder " +
    "build --dir --mac --arm64 --publish never --config ./scripts/electron-builder-config.js) && " +
    "node scripts/verify-packaged-app.mjs packages/server/releases";
const reviewedWorkspaceScripts = new Map([
    [
        "packages/protocol/package.json",
        {
            typecheck: "tsc --project tsconfig.json --noEmit && tsc --project tsconfig.test.json --noEmit",
            lint: "eslint src test",
            test: 'tsx --test "test/**/*.test.ts"'
        }
    ],
    [
        "packages/admin-contract/package.json",
        {
            typecheck: "tsc --noEmit",
            lint: "eslint src test",
            test: 'tsx --test "test/**/*.test.ts"'
        }
    ],
    [
        "packages/bbd/package.json",
        {
            typecheck: "tsc --noEmit",
            test: "node ../../scripts/ensure-node-sqlite3.mjs && npm run test:unit && npm run test:keychain",
            "test:unit": 'tsx --test "test/**/*.test.ts"',
            "test:keychain": "tsx --test --test-concurrency=1 test/secretStore.keychain.integration.ts",
            lint: "eslint src test",
            build: "node scripts/build.mjs"
        }
    ],
    [
        "packages/ui/package.json",
        {
            start: "vite",
            build: "vite build",
            typecheck: "tsc --noEmit",
            "typecheck:e2e": "tsc --noEmit -p tsconfig.e2e.json",
            lint: "eslint src",
            test: "vitest run",
            "test:coverage": "vitest run --coverage",
            "test:e2e": "node ../../scripts/ensure-node-sqlite3.mjs && playwright test"
        }
    ],
    [
        "packages/server/package.json",
        {
            test: "node --test test/*.test.mjs",
            build: "npm run typecheck && export NODE_ENV=production && webpack --config ./scripts/webpack.main.prod.config.js",
            start: "npm run rebuild && export NODE_ENV=development && webpack --config ./scripts/webpack.main.config.js && electron ./dist/main.js",
            typecheck: "tsc --noEmit",
            lint: "eslint src test",
            dist: "npm run rebuild && npm run build && electron-builder build --mac --publish never --config ./scripts/electron-builder-config.js",
            rebuild:
                "ZERO_AR_DATE=1 LDFLAGS='-Wl,-S' electron-rebuild --force --platform darwin --arch arm64 --only node-mac-contacts,node-mac-permissions"
        }
    ]
]);

function assertDirectContractTools(packageJson, expectedTypecheck) {
    const label = packageJson.name ?? "contract workspace";
    assert.equal(
        packageJson.scripts?.typecheck,
        expectedTypecheck,
        `${label} must keep its reviewed direct tsc typecheck`
    );
    assert.equal(
        typeof packageJson.devDependencies?.tsx,
        "string",
        `${label} must declare its test runner directly instead of relying on hoisting`
    );
    assert.equal(
        packageJson.devDependencies?.typescript,
        reviewedTypeScriptVersion,
        `${label} must declare TypeScript ${reviewedTypeScriptVersion} directly instead of relying on hoisting`
    );
}

function assertReviewedWorkspaceScripts(packageJson, expectedScripts) {
    const label = packageJson.name ?? "workspace";
    for (const [scriptName, expectedCommand] of Object.entries(expectedScripts)) {
        assert.equal(
            packageJson.scripts?.[scriptName],
            expectedCommand,
            `${label} must keep its exact reviewed ${scriptName} command`
        );
    }
}

/** Names ("package:script") of the scripts with a ** outside quotes, which /bin/sh would expand instead of Node. */
function unquotedDoubleStarScripts(packageJson) {
    return Object.entries(packageJson.scripts ?? {})
        .filter(([, command]) => command.replace(/"[^"]*"|'[^']*'/g, "").includes("**"))
        .map(([scriptName]) => `${packageJson.name}:${scriptName}`);
}

function assertArmOnlyRootProduct(packageJson) {
    const scripts = packageJson.scripts;
    assert.ok(scripts && typeof scripts === "object", "root package must declare scripts");
    assert.equal(
        Object.hasOwn(scripts, "build-x64"),
        false,
        "root package must not expose the retired Intel build-x64 entry point"
    );

    const command = scripts["package:smoke"];
    assert.equal(typeof command, "string", "root package must declare package:smoke");
    assert.match(command, /(?:^|\s)--arm64(?:\s|$)/, "package:smoke must explicitly select ARM64");
    assert.doesNotMatch(
        command,
        /(?:^|\s)--(?:x64|universal)(?:\s|$)/,
        "package:smoke must not build an Intel or universal product"
    );
    assert.equal(
        command,
        reviewedArmPackageSmoke,
        "package:smoke must keep the exact reviewed non-publishing ARM64 product command"
    );
}

/**
 * Split a shell command only at top-level `&&` operators. The Go checks contain their own
 * parenthesized `cd ... && go test` commands, which must remain one aggregate step.
 */
function topLevelAndSteps(command) {
    const steps = [];
    let start = 0;
    let depth = 0;
    let quote = null;
    let escaped = false;

    for (let index = 0; index < command.length; index += 1) {
        const character = command[index];

        if (escaped) {
            escaped = false;
            continue;
        }
        if (character === "\\" && quote !== "'") {
            escaped = true;
            continue;
        }
        if (quote) {
            if (character === quote) quote = null;
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            continue;
        }
        if (character === "(") {
            depth += 1;
            continue;
        }
        if (character === ")") {
            depth -= 1;
            assert.ok(depth >= 0, "aggregate command has an unmatched closing parenthesis");
            continue;
        }
        if (depth === 0 && command.slice(index, index + 2) === "&&") {
            steps.push(command.slice(start, index).trim());
            start = index + 2;
            index += 1;
        }
    }

    assert.equal(quote, null, "aggregate command has an unterminated quote");
    assert.equal(depth, 0, "aggregate command has an unmatched opening parenthesis");
    steps.push(command.slice(start).trim());
    return steps;
}

function assertFailurePropagatingChain(scriptName, expectedSteps) {
    const command = rootPackage.scripts?.[scriptName];
    assert.equal(typeof command, "string", `root package is missing the ${scriptName} script`);
    assert.deepEqual(
        topLevelAndSteps(command),
        expectedSteps,
        `${scriptName} must contain every reviewed step in order, joined only by top-level && operators`
    );
}

test("root test/check commands cover every reviewed non-browser workspace gate in failure-propagating order", () => {
    assert.equal(rootPackage.scripts?.["test:root"], 'node --test "scripts/**/*.test.mjs"');

    assertFailurePropagatingChain("test", [
        "npm run test:root",
        "npm run -w @bluebubbles/protocol test",
        "npm run -w @bluebubbles/admin-contract test",
        "npm run -w @bluebubbles/bbd test",
        "npm run -w @bluebubbles/server test",
        "npm run -w @bluebubbles/ui test",
        "(cd packages/rcs-sidecar && go test ./...)",
        "(cd packages/rcs-sidecar/spike && go test ./...)",
        "python3 packages/rcs-sidecar/ops/test_gator_rcs_refresh.py"
    ]);

    assertFailurePropagatingChain("check", [
        "npm run format:check",
        "npm test",
        "npm run -w @bluebubbles/protocol typecheck",
        "npm run -w @bluebubbles/protocol lint",
        "npm run -w @bluebubbles/admin-contract typecheck",
        "npm run -w @bluebubbles/admin-contract lint",
        "npm run -w @bluebubbles/bbd typecheck",
        "npm run -w @bluebubbles/bbd lint",
        "npm run -w @bluebubbles/bbd build",
        "npm run -w @bluebubbles/ui typecheck",
        "npm run -w @bluebubbles/ui typecheck:e2e",
        "npm run -w @bluebubbles/ui lint",
        "npm run -w @bluebubbles/ui build",
        "node scripts/check-ui-bundle.mjs packages/ui/build",
        "npm run -w @bluebubbles/server typecheck",
        "npm run -w @bluebubbles/server lint",
        "npm run -w @bluebubbles/server build"
    ]);
});

test("root product commands expose only the reviewed ARM64 package path", () => {
    assertArmOnlyRootProduct(rootPackage);
});

test("root product guard rejects restored Intel and universal package paths", () => {
    const restoredEntryPoint = structuredClone(rootPackage);
    restoredEntryPoint.scripts["build-x64"] = "bash ./packages/server/scripts/build-x64.sh";
    assert.throws(
        () => assertArmOnlyRootProduct(restoredEntryPoint),
        /must not expose the retired Intel build-x64 entry point/
    );

    for (const unsupportedArchitecture of ["x64", "universal"]) {
        const changedPackage = structuredClone(rootPackage);
        changedPackage.scripts["package:smoke"] = reviewedArmPackageSmoke.replace(
            "--arm64",
            `--arm64 --${unsupportedArchitecture}`
        );
        assert.throws(
            () => assertArmOnlyRootProduct(changedPackage),
            /must not build an Intel or universal product/,
            `package:smoke must reject --${unsupportedArchitecture}`
        );
    }

    const architectureImplicit = structuredClone(rootPackage);
    architectureImplicit.scripts["package:smoke"] = reviewedArmPackageSmoke.replace(" --arm64", "");
    assert.throws(() => assertArmOnlyRootProduct(architectureImplicit), /must explicitly select ARM64/);

    const publishingEnabled = structuredClone(rootPackage);
    publishingEnabled.scripts["package:smoke"] = reviewedArmPackageSmoke.replace("--publish never", "--publish always");
    assert.throws(
        () => assertArmOnlyRootProduct(publishingEnabled),
        /must keep the exact reviewed non-publishing ARM64 product command/
    );
});

test("every workspace command referenced by the root aggregate exists in its owning package", () => {
    const requirements = new Map([
        ["packages/admin-contract/package.json", ["test", "typecheck", "lint"]],
        ["packages/protocol/package.json", ["test", "typecheck", "lint"]],
        ["packages/bbd/package.json", ["test", "typecheck", "lint", "build"]],
        ["packages/ui/package.json", ["test", "typecheck", "lint", "build"]],
        ["packages/server/package.json", ["test", "typecheck", "lint", "build"]]
    ]);

    for (const [packagePath, scriptNames] of requirements) {
        const packageJson = readPackage(packagePath);
        for (const scriptName of scriptNames) {
            assert.equal(
                typeof packageJson.scripts?.[scriptName],
                "string",
                `${packageJson.name ?? packagePath} is missing its ${scriptName} script`
            );
            assert.ok(packageJson.scripts[scriptName].trim(), `${packageJson.name} has an empty ${scriptName} script`);
        }
    }

    for (const [packagePath, expectedTypecheck] of contractWorkspacePackages) {
        assertDirectContractTools(readPackage(packagePath), expectedTypecheck);
    }
});

test("contract workspace tool ownership rejects compiler removal, range drift, and no-op typechecks", () => {
    const declared = readPackage("packages/admin-contract/package.json");

    const missingCompiler = structuredClone(declared);
    delete missingCompiler.devDependencies.typescript;
    assert.throws(
        () => assertDirectContractTools(missingCompiler, "tsc --noEmit"),
        /must declare TypeScript 5\.6\.3 directly/
    );

    const rangedCompiler = structuredClone(declared);
    rangedCompiler.devDependencies.typescript = "^5.6.3";
    assert.throws(
        () => assertDirectContractTools(rangedCompiler, "tsc --noEmit"),
        /must declare TypeScript 5\.6\.3 directly/
    );

    const noOpTypecheck = structuredClone(declared);
    noOpTypecheck.scripts.typecheck = "echo typecheck skipped";
    assert.throws(
        () => assertDirectContractTools(noOpTypecheck, "tsc --noEmit"),
        /must keep its reviewed direct tsc typecheck/
    );
});

test("workspace scripts keep every reviewed CI and root command exact", () => {
    for (const [packagePath, expectedScripts] of reviewedWorkspaceScripts) {
        assertReviewedWorkspaceScripts(readPackage(packagePath), expectedScripts);
    }
});

test("test globs are quoted so Node, not the shell, expands them", () => {
    // npm runs scripts with /bin/sh, which has no **. Unquoted, the pattern matches only files exactly one
    // folder down once one exists there, and every other test silently stops running.
    const manifests = [rootPackage];
    for (const name of readdirSync(new URL("../packages/", import.meta.url))) {
        if (existsSync(new URL(`../packages/${name}/package.json`, import.meta.url))) {
            manifests.push(readPackage(`packages/${name}/package.json`));
        }
    }
    const unquoted = manifests.flatMap(unquotedDoubleStarScripts);
    assert.deepEqual(unquoted, [], `put the ** pattern in double quotes in: ${unquoted.join(", ")}`);

    // The check itself flags the unquoted form and accepts the quoted one.
    const unquotedExample = { name: "x", scripts: { test: "tsx --test test/**/*.test.ts" } };
    const quotedExample = { name: "x", scripts: { test: 'tsx --test "test/**/*.test.ts"' } };
    assert.deepEqual(unquotedDoubleStarScripts(unquotedExample), ["x:test"]);
    assert.deepEqual(unquotedDoubleStarScripts(quotedExample), []);
});

test("workspace script integrity rejects missing, non-string, no-op, masked, and if-present downgrades", () => {
    const mutations = [
        {
            name: "missing",
            apply: (scripts, scriptName) => {
                delete scripts[scriptName];
            }
        },
        {
            name: "non-string",
            apply: (scripts, scriptName) => {
                scripts[scriptName] = true;
            }
        },
        {
            name: "no-op",
            apply: (scripts, scriptName) => {
                scripts[scriptName] = 'node -e "process.exit(0)"';
            }
        },
        {
            name: "masked",
            apply: (scripts, scriptName) => {
                scripts[scriptName] = `${scripts[scriptName]} || true`;
            }
        },
        {
            name: "if-present",
            apply: (scripts, scriptName) => {
                scripts[scriptName] = `npm run --if-present ${scriptName}`;
            }
        }
    ];

    for (const [packagePath, expectedScripts] of reviewedWorkspaceScripts) {
        const declared = readPackage(packagePath);
        for (const scriptName of Object.keys(expectedScripts)) {
            for (const mutation of mutations) {
                const changed = structuredClone(declared);
                mutation.apply(changed.scripts, scriptName);
                assert.throws(
                    () => assertReviewedWorkspaceScripts(changed, expectedScripts),
                    /must keep its exact reviewed/,
                    `${declared.name} ${scriptName} must reject the ${mutation.name} mutation`
                );
            }
        }
    }
});

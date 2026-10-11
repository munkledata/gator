import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const localNodeVersion = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sidecarGoVersion = /^go ([0-9]+\.[0-9]+\.[0-9]+)$/m.exec(
    readFileSync(new URL("../packages/rcs-sidecar/go.mod", import.meta.url), "utf8")
)?.[1];
const nativeManifest = JSON.parse(
    readFileSync(new URL("../packages/server/appResources/native-binary-manifest.json", import.meta.url), "utf8")
);
const pinnedNpmVersion = rootPackage.devEngines.packageManager.version;
const activatePinnedNpm = {
    name: "Activate pinned npm",
    run:
        `test "$(node -p 'require("./package.json").packageManager')" = "npm@${pinnedNpmVersion}"\n` +
        "corepack enable npm\n" +
        "corepack install\n" +
        `test "$(npm --version)" = "${pinnedNpmVersion}"\n`
};

function jobBlock(name, source = workflow) {
    const marker = `  ${name}:\n`;
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `missing CI job: ${name}`);
    const bodyStart = start + marker.length;
    const nextJob = /^  [a-zA-Z0-9_-]+:\n/m.exec(source.slice(bodyStart));
    return source.slice(start, nextJob ? bodyStart + nextJob.index : source.length);
}

function namedStepBlock(job, name) {
    const marker = `      - name: ${name}\n`;
    const start = job.indexOf(marker);
    assert.notEqual(start, -1, `missing CI step: ${name}`);
    assert.equal(job.indexOf(marker, start + marker.length), -1, `duplicate CI step: ${name}`);
    const bodyStart = start + marker.length;
    const nextStep = /^      - /m.exec(job.slice(bodyStart));
    return job.slice(start, nextStep ? bodyStart + nextStep.index : job.length);
}

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseWorkflow(source) {
    const parsed = parse(source);
    assert.ok(isRecord(parsed), "CI workflow must parse as a YAML mapping");
    assert.ok(isRecord(parsed.jobs), "CI workflow must declare a jobs mapping");
    return parsed;
}

function assertNoInheritedRunDefaults(source) {
    const parsed = parseWorkflow(source);

    const owners = [];
    if (Object.hasOwn(parsed, "defaults")) owners.push("workflow");
    for (const [name, job] of Object.entries(parsed.jobs)) {
        if (isRecord(job) && Object.hasOwn(job, "defaults")) owners.push(`job:${name}`);
    }
    assert.deepEqual(owners, [], "CI commands must not inherit a shell or working-directory override");
}

function assertNpmJobPolicy(source) {
    const parsed = parseWorkflow(source);

    for (const name of ["dependencies", "node", "browser", "package"]) {
        const job = parsed.jobs[name];
        assert.ok(isRecord(job), `CI must declare the ${name} job as a mapping`);
        assert.equal(Object.hasOwn(job, "env"), false, `${name} must not inherit an npm environment`);
        assert.equal(Object.hasOwn(job, "defaults"), false, `${name} must not override run defaults`);
        assert.deepEqual(
            Object.keys(job).sort(),
            ["name", "runs-on", "steps", "timeout-minutes"].sort(),
            `${name} must not add a condition, failure override, service, or other execution field`
        );
        assert.ok(Array.isArray(job.steps), `${name} must declare a steps sequence`);

        const installSteps = job.steps.filter(
            step => isRecord(step) && step.name === "Install locked workspace dependencies"
        );
        assert.deepEqual(
            installSteps,
            [{ name: "Install locked workspace dependencies", run: "npm ci --ignore-scripts" }],
            `${name} must contain one exact lifecycle-suppressed install step`
        );
        const activateSteps = job.steps.filter(step => isRecord(step) && step.name === "Activate pinned npm");
        assert.deepEqual(activateSteps, [activatePinnedNpm], `${name} must activate one exact npm release`);
        assert.ok(
            job.steps.indexOf(activateSteps[0]) < job.steps.indexOf(installSteps[0]),
            `${name} must activate pinned npm before installing dependencies`
        );
    }
}

function assertRequiredNpmExecutionSteps(source) {
    const parsed = parseWorkflow(source);
    const checkout = {
        uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
        with: { "persist-credentials": false }
    };
    const hydratedCheckout = {
        uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
        with: { lfs: true, "persist-credentials": false }
    };
    const setupNode = {
        uses: "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
        with: { "node-version": localNodeVersion }
    };
    const install = {
        name: "Install locked workspace dependencies",
        run: "npm ci --ignore-scripts"
    };
    const nodeJob = parsed.jobs.node;
    const browserJob = parsed.jobs.browser;

    assert.ok(isRecord(nodeJob) && Array.isArray(nodeJob.steps));
    assert.ok(isRecord(browserJob) && Array.isArray(browserJob.steps));
    assert.deepEqual(
        nodeJob.steps,
        [
            hydratedCheckout,
            setupNode,
            activatePinnedNpm,
            {
                uses: "actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065",
                with: { "python-version": "3.12" }
            },
            {
                name: "Report tool versions",
                run: "node --version\nnpm --version\npython3 --version\n"
            },
            install,
            {
                name: "Rebuild better-sqlite3 for Node",
                run: "npm rebuild better-sqlite3 --ignore-scripts=false"
            },
            { name: "Test repository scripts", run: "npm run test:root" },
            {
                name: "Check protocol",
                run:
                    "npm run -w @bluebubbles/protocol typecheck\n" +
                    "npm run -w @bluebubbles/protocol lint\n" +
                    "npm run -w @bluebubbles/protocol test\n"
            },
            {
                name: "Check admin dashboard contracts",
                run:
                    "npm run -w @bluebubbles/admin-contract typecheck\n" +
                    "npm run -w @bluebubbles/admin-contract lint\n" +
                    "npm run -w @bluebubbles/admin-contract test\n"
            },
            {
                name: "Check and build daemon",
                run:
                    "npm run -w @bluebubbles/bbd typecheck\n" +
                    "npm run -w @bluebubbles/bbd lint\n" +
                    "npm run -w @bluebubbles/bbd test\n" +
                    "npm run -w @bluebubbles/bbd build\n"
            },
            {
                name: "Check and build UI",
                run:
                    "npm run -w @bluebubbles/ui typecheck\n" +
                    "npm run -w @bluebubbles/ui typecheck:e2e\n" +
                    "npm run -w @bluebubbles/ui lint\n" +
                    "npm run -w @bluebubbles/ui test\n" +
                    "npm run -w @bluebubbles/ui test:coverage\n" +
                    "npm run -w @bluebubbles/ui build\n" +
                    "node scripts/check-ui-bundle.mjs packages/ui/build\n"
            },
            {
                name: "Check and build Electron shell",
                run:
                    "npm run -w @bluebubbles/server test\n" +
                    "npm run -w @bluebubbles/server typecheck\n" +
                    "npm run -w @bluebubbles/server lint\n" +
                    "npm run -w @bluebubbles/server build\n"
            },
            {
                name: "Test RCS operations helper",
                run: "python3 packages/rcs-sidecar/ops/test_gator_rcs_refresh.py"
            }
        ],
        "the Node job must retain only the reviewed build and test steps in order"
    );
    assert.deepEqual(
        browserJob.steps.slice(0, 8),
        [
            checkout,
            setupNode,
            activatePinnedNpm,
            { name: "Report tool versions", run: "node --version\nnpm --version\n" },
            install,
            {
                name: "Rebuild better-sqlite3 for Node",
                run: "npm rebuild better-sqlite3 --ignore-scripts=false"
            },
            {
                name: "Install Chromium for Playwright",
                run: "./node_modules/.bin/playwright install chromium"
            },
            {
                name: "Run dashboard end-to-end smoke test",
                run: "npm run -w @bluebubbles/ui test:e2e"
            }
        ],
        "the browser job must reach the real E2E command through only reviewed steps"
    );
}

function assertPackageEquivalenceGate(source) {
    const installName = "Install locked workspace dependencies";
    const proofName = "Prove two unpacked app builds are equivalent without publishing";
    const parsed = parseWorkflow(source);
    const packageJob = parsed.jobs.package;

    assert.ok(isRecord(packageJob), "CI must declare the package job as a mapping");
    assert.equal(packageJob["runs-on"], "macos-15", "the package job must use the reviewed runner");
    assert.equal(packageJob["timeout-minutes"], 45, "the package job must retain its reviewed finite timeout");
    assert.equal(Object.hasOwn(packageJob, "if"), false, "the package job must not be conditional");

    for (const [owner, value] of [
        ["workflow", parsed],
        ["package job", packageJob]
    ]) {
        assert.equal(
            Object.hasOwn(value, "defaults"),
            false,
            `${owner} must not override the package commands' shell or working directory`
        );
        assert.equal(Object.hasOwn(value, "env"), false, `${owner} must not override npm or its execution environment`);
    }

    assert.ok(Array.isArray(packageJob.steps), "the package job must declare a steps sequence");
    assert.ok(packageJob.steps.every(isRecord), "every package step must parse as a YAML mapping");
    assert.deepEqual(
        Object.keys(packageJob).sort(),
        ["name", "runs-on", "steps", "timeout-minutes"].sort(),
        "the package job must not add execution-affecting fields"
    );
    assert.equal(
        packageJob.name,
        "Non-publishing macOS package smoke",
        "the package job must retain its reviewed identity"
    );
    assert.deepEqual(
        packageJob.steps,
        [
            {
                uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
                with: { lfs: true, "persist-credentials": false }
            },
            {
                uses: "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
                with: { "node-version": localNodeVersion }
            },
            activatePinnedNpm,
            {
                name: "Report tool versions",
                run: "node --version\nnpm --version\n"
            },
            {
                name: "Require the ARM64 package host",
                run:
                    'if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then\n' +
                    '  echo "The package gate requires an ARM64 macOS runner."\n' +
                    "  exit 1\n" +
                    "fi\n" +
                    'if [ "$(node -p \'process.platform\')" != "darwin" ] || [ "$(node -p \'process.arch\')" != "arm64" ]; then\n' +
                    '  echo "The package gate requires an ARM64 macOS Node runtime."\n' +
                    "  exit 1\n" +
                    "fi\n"
            },
            { name: installName, run: "npm ci --ignore-scripts" },
            { name: "Download the checksum-verified Electron binary", run: "node node_modules/electron/install.js" },
            { name: proofName, run: "npm run build:equivalence" }
        ],
        "the package job must contain only the reviewed steps, fields, and commands in order"
    );

    const namedStepIndices = name => packageJob.steps.flatMap((step, index) => (step.name === name ? [index] : []));
    const installIndices = namedStepIndices(installName);
    const proofIndices = namedStepIndices(proofName);
    assert.equal(installIndices.length, 1, "the package job must contain one real locked install step");
    assert.equal(proofIndices.length, 1, "the package job must contain one real equivalence proof step");

    const installIndex = installIndices[0];
    const proofIndex = proofIndices[0];
    assert.deepEqual(
        packageJob.steps[installIndex],
        { name: installName, run: "npm ci --ignore-scripts" },
        "the real package install step must contain only the reviewed name and command"
    );
    assert.deepEqual(
        packageJob.steps[proofIndex],
        { name: proofName, run: "npm run build:equivalence" },
        "the real equivalence step must contain only the reviewed name and command"
    );
    assert.ok(proofIndex > installIndex, "the real equivalence proof must run after the locked install");
    assert.equal(
        packageJob.steps.filter(step => step.run === "npm run build:equivalence").length,
        1,
        "the package job must execute the exact equivalence command once"
    );

    // Retain the exact source-shape checks as a second line of defense. The parsed checks above
    // are authoritative because command-looking text inside a YAML scalar is not an actual step.
    const packageJobSource = jobBlock("package", source);
    const installStep = namedStepBlock(packageJobSource, installName);
    const proofStep = namedStepBlock(packageJobSource, proofName);

    assert.equal(
        installStep.trimEnd(),
        `      - name: ${installName}\n        run: npm ci --ignore-scripts`,
        "the package install step must be exactly the locked npm install"
    );
    assert.equal(
        proofStep.trimEnd(),
        `      - name: ${proofName}\n        run: npm run build:equivalence`,
        "the named equivalence step must be exactly the reviewed blocking command"
    );
    assert.ok(
        packageJobSource.indexOf(`      - name: ${proofName}`) >
            packageJobSource.indexOf(`      - name: ${installName}`),
        "the equivalence proof must run after the locked install"
    );
    assert.equal(
        [...packageJobSource.matchAll(/^        run: npm run build:equivalence$/gm)].length,
        1,
        "the package job must run the exact equivalence command once"
    );
    assert.equal(
        [...packageJobSource.matchAll(/^    timeout-minutes: 45$/gm)].length,
        1,
        "the package job must retain its reviewed finite timeout"
    );
    assert.doesNotMatch(packageJobSource, /^    if:/m, "the required package job must not be conditional");
    assert.doesNotMatch(
        packageJobSource,
        /\bnpm\s+run\s+package:smoke\b/,
        "CI must not downgrade the two-build proof to one package smoke"
    );
    assert.doesNotMatch(
        packageJobSource,
        /continue-on-error|--publish\b|\bnpm\s+publish\b|\bnpm\s+run\s+release\b/,
        "the reproducibility gate must remain failure-propagating and nonpublishing"
    );
}

test("CI uses read-only repository permissions and never consumes production credentials", () => {
    assert.match(workflow, /permissions:\n\s+contents: read\b/);
    assert.equal(
        [...workflow.matchAll(/^\s*permissions:/gm)].length,
        1,
        "jobs must not override read-only permissions"
    );
    assert.doesNotMatch(workflow, /secrets\./, "test-only CI must not read repository secrets");
    assert.doesNotMatch(workflow, /npm\s+run\s+release\b|--publish\s+(?!never\b)/, "CI must not publish");
});

test("CI commands cannot inherit a custom shell or working directory", () => {
    assertNoInheritedRunDefaults(workflow);

    for (const mutation of [
        workflow.replace("jobs:\n", "defaults:\n  run:\n    shell: echo {0}\njobs:\n"),
        workflow.replace(
            "    timeout-minutes: 45\n    steps:",
            "    timeout-minutes: 45\n    defaults:\n      run:\n        working-directory: decoy\n    steps:"
        ),
        workflow.replace("jobs:\n", '"defaults":\n  run:\n    shell: echo {0}\njobs:\n'),
        workflow.replace("jobs:\n", "'defaults':\n  run:\n    shell: echo {0}\njobs:\n"),
        workflow.replace("jobs:\n", '"defaults": { run: { shell: "echo {0}" } }\njobs:\n'),
        workflow.replace("jobs:\n", '? "defaults"\n: { run: { shell: "echo {0}" } }\njobs:\n')
    ]) {
        assert.notEqual(mutation, workflow, "the inherited-default mutation must alter the workflow");
        assert.throws(() => assertNoInheritedRunDefaults(mutation));
    }
});

test("npm and workflow policies run directly around the locked install", () => {
    const parsed = parseWorkflow(workflow);
    const dependencyJob = parsed.jobs.dependencies;
    assert.ok(isRecord(dependencyJob), "CI must declare the dependency job as a mapping");
    assert.ok(Array.isArray(dependencyJob.steps), "the dependency job must declare a steps sequence");
    assert.equal(
        Object.hasOwn(dependencyJob, "env"),
        false,
        "the dependency job must not inherit an execution-changing environment"
    );

    const installIndex = dependencyJob.steps.findIndex(
        step => isRecord(step) && step.name === "Install locked workspace dependencies"
    );
    const npmPolicyIndices = dependencyJob.steps.flatMap((step, index) =>
        isRecord(step) && step.name === "Validate npm execution policy" ? [index] : []
    );
    const workflowPolicyIndices = dependencyJob.steps.flatMap((step, index) =>
        isRecord(step) && step.name === "Validate CI workflow policy" ? [index] : []
    );

    assert.equal(npmPolicyIndices.length, 1, "the dependency job must run one npm policy check");
    assert.equal(workflowPolicyIndices.length, 1, "the dependency job must run one CI policy check");
    assert.deepEqual(
        dependencyJob.steps.slice(0, 7),
        [
            {
                uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
                with: { lfs: true, "persist-credentials": false }
            },
            {
                uses: "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
                with: { "node-version": localNodeVersion }
            },
            activatePinnedNpm,
            {
                name: "Report tool versions",
                run: "node --version\nnpm --version\n"
            },
            {
                name: "Validate npm execution policy",
                run: "node --test scripts/npm-config-security.test.mjs"
            },
            {
                name: "Install locked workspace dependencies",
                run: "npm ci --ignore-scripts"
            },
            {
                name: "Validate CI workflow policy",
                run: "node --test scripts/ci-workflow-security.test.mjs"
            }
        ],
        "the dependency job must reach its pre-install policy before any repository command"
    );
    assert.deepEqual(
        dependencyJob.steps[installIndex],
        {
            name: "Install locked workspace dependencies",
            run: "npm ci --ignore-scripts"
        },
        "the dependency install must explicitly suppress lifecycle scripts"
    );
    assert.deepEqual(
        dependencyJob.steps[npmPolicyIndices[0]],
        {
            name: "Validate npm execution policy",
            run: "node --test scripts/npm-config-security.test.mjs"
        },
        "the dependency-free npm policy must run directly through Node"
    );
    assert.deepEqual(
        dependencyJob.steps[workflowPolicyIndices[0]],
        {
            name: "Validate CI workflow policy",
            run: "node --test scripts/ci-workflow-security.test.mjs"
        },
        "the parsed workflow policy must run directly through Node"
    );
    assert.ok(
        npmPolicyIndices[0] + 1 === installIndex && installIndex + 1 === workflowPolicyIndices[0],
        "the npm policy must run before install and the workflow policy immediately after it"
    );
});

test("npm-consuming jobs use fixed installs without inherited environments", () => {
    assertNpmJobPolicy(workflow);
    assertRequiredNpmExecutionSteps(workflow);

    const browserEnvMutation = workflow.replace(
        "  browser:\n    name: Dashboard browser smoke\n",
        [
            "  browser:",
            "    name: Dashboard browser smoke",
            "    env:",
            "      NPM_CONFIG_SCRIPT_SHELL: /usr/bin/true",
            ""
        ].join("\n")
    );
    assert.notEqual(browserEnvMutation, workflow, "the browser environment canary must alter CI");
    const mutatedBrowser = parseWorkflow(browserEnvMutation).jobs.browser;
    assert.ok(isRecord(mutatedBrowser));
    assert.deepEqual(mutatedBrowser.env, { NPM_CONFIG_SCRIPT_SHELL: "/usr/bin/true" });
    assert.throws(() => assertNpmJobPolicy(browserEnvMutation));

    const browserFailureOverrideMutation = workflow.replace(
        "  browser:\n    name: Dashboard browser smoke\n",
        "  browser:\n    name: Dashboard browser smoke\n    continue-on-error: true\n"
    );
    assert.notEqual(browserFailureOverrideMutation, workflow, "the browser failure-override canary must alter CI");
    assert.throws(() => assertNpmJobPolicy(browserFailureOverrideMutation));

    const unsafeInstallMutation = workflow.replace(
        "        run: npm ci --ignore-scripts",
        "        run: npm ci --ignore-scripts=false"
    );
    assert.notEqual(unsafeInstallMutation, workflow, "the unsafe install canary must alter CI");
    assert.throws(() => assertNpmJobPolicy(unsafeInstallMutation));

    const exactBrowserStep = [
        "      - name: Run dashboard end-to-end smoke test",
        "        run: npm run -w @bluebubbles/ui test:e2e"
    ].join("\n");
    const browserStepMutations = [
        workflow.replace(`${exactBrowserStep}\n`, ""),
        workflow.replace(
            exactBrowserStep,
            [
                "      - name: Run dashboard end-to-end smoke test",
                "        env:",
                "          NPM_CONFIG_SCRIPT_SHELL: /usr/bin/true",
                "        run: npm run -w @bluebubbles/ui test:e2e"
            ].join("\n")
        ),
        workflow.replace(
            exactBrowserStep,
            [
                "      - name: Alter the browser execution environment",
                "        run: echo 'NPM_CONFIG_SCRIPT_SHELL=/usr/bin/true' >> \"$GITHUB_ENV\"",
                "",
                exactBrowserStep
            ].join("\n")
        )
    ];
    for (const mutation of browserStepMutations) {
        assert.notEqual(mutation, workflow, "the browser-step canary must alter CI");
        assert.throws(() => assertRequiredNpmExecutionSteps(mutation));
    }
});

test("every CI job uses the reviewed macOS 15 runner label", () => {
    const runners = [...workflow.matchAll(/^\s{4}runs-on:\s*([^\s#]+)/gm)].map(match => match[1]);
    assert.equal(runners.length, 6, "every current CI job must declare a runner");
    assert.deepEqual(new Set(runners), new Set(["macos-15"]));
    assert.doesNotMatch(workflow, /runs-on:\s*(?:macos-14|macos-latest)\b/);
});

test("the required CI gate fails closed unless every substantive job succeeds", () => {
    const required = jobBlock("required");
    const expectedResults = {
        DEPENDENCIES_RESULT: "dependencies",
        NODE_RESULT: "node",
        GO_RESULT: "go",
        BROWSER_RESULT: "browser",
        PACKAGE_RESULT: "package"
    };
    const needs = required.match(/^    needs: \[([^\]]+)\]$/m);

    assert.match(required, /^    name: Required CI gate$/m);
    assert.ok(needs, "the required gate must declare its direct dependencies");
    assert.deepEqual(
        needs[1].split(",").map(value => value.trim()),
        Object.values(expectedResults)
    );
    assert.equal([...required.matchAll(/^    needs:/gm)].length, 1, "the gate must have one needs field");
    assert.match(required, /^    if: \$\{\{ always\(\) \}\}$/m);
    assert.equal([...required.matchAll(/^    if:/gm)].length, 1, "the gate must have one job-level condition");
    assert.equal([...required.matchAll(/^\s+- name:/gm)].length, 1, "the gate should have one inert check step");

    for (const [variable, job] of Object.entries(expectedResults)) {
        assert.match(
            required,
            new RegExp(`^ {10}${variable}: \\$\\{\\{ needs\\.${job}\\.result \\}\\}$`, "m"),
            `${job} must expose its result in the check step's environment`
        );
        assert.ok(required.includes(`"$${variable}"`), `${job}'s result must be checked`);
    }

    assert.match(required, /if \[ "\$result" != "success" \]; then/);
    assert.match(required, /exit 1/);
    assert.doesNotMatch(required, /continue-on-error|uses:|secrets\.|actions\/checkout|setup-(?:node|go|python)/);
    assert.doesNotMatch(required, /^\s+(?:npm|npx|node|go|python\d*)\b/gm);
    assert.doesNotMatch(required, /\bpublish\b/);
});

test("every third-party action is pinned to a reviewed commit", () => {
    const actionRefs = [...workflow.matchAll(/uses:\s+([^\s#]+)@([^\s#]+)/g)];
    assert.ok(actionRefs.length > 0, "expected CI to use at least one action");
    for (const [, action, ref] of actionRefs) {
        assert.match(ref, /^[0-9a-f]{40}$/, `${action} must use a full commit SHA, not a mutable tag`);
    }
});

test("test-job checkouts do not retain a writable credential", () => {
    const lines = workflow.split("\n");
    const checkoutLines = lines.flatMap((line, index) => (line.includes("uses: actions/checkout@") ? [index] : []));
    assert.ok(checkoutLines.length > 0, "expected at least one checkout step");
    for (const index of checkoutLines) {
        const stepIndent = lines[index].match(/^(\s*)-/)?.[1];
        const nextStep = lines.findIndex((line, candidate) => candidate > index && line.startsWith(`${stepIndent}- `));
        const checkoutBlock = lines.slice(index, nextStep === -1 ? lines.length : nextStep).join("\n");
        assert.match(checkoutBlock, /persist-credentials:\s*false\b/);
    }
});

test("jobs that consume native payloads hydrate Git LFS", () => {
    const parsed = parseWorkflow(workflow);
    for (const name of ["dependencies", "node", "go", "package"]) {
        const job = parsed.jobs[name];
        assert.ok(isRecord(job) && Array.isArray(job.steps), `${name} must declare steps`);
        const checkout = job.steps.find(
            step => isRecord(step) && typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
        );
        assert.ok(isRecord(checkout?.with), `${name} checkout must declare options`);
        assert.equal(checkout.with.lfs, true, `${name} must hydrate reviewed native payloads`);
    }

    const go = parsed.jobs.go;
    assert.deepEqual(
        Object.keys(go).sort(),
        ["name", "runs-on", "steps", "timeout-minutes"].sort(),
        "the Go gate must not add a condition, failure override, environment, or inherited defaults"
    );

    const browser = parsed.jobs.browser;
    assert.ok(isRecord(browser) && Array.isArray(browser.steps));
    const browserCheckout = browser.steps.find(
        step => isRecord(step) && typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
    );
    assert.ok(isRecord(browserCheckout?.with));
    assert.equal(
        Object.hasOwn(browserCheckout.with, "lfs"),
        false,
        "browser-only smoke must not download unused native payloads"
    );
});

test("dependency evidence is complete, strict, and isolated from workspace tests", () => {
    const dependencies = jobBlock("dependencies");
    const node = jobBlock("node");
    const reportDirectory =
        "${{ runner.temp }}/bluebubbles-dependency-reports-${{ github.run_id }}-${{ github.run_attempt }}";
    const reportFiles = [
        "npm-audit-runtime.json",
        "npm-audit-full.json",
        "npm-tree.json",
        "npm-sbom.cdx.json",
        "status.json"
    ];
    const collectIndex = dependencies.indexOf('node scripts/collect-dependency-reports.mjs "$DEPENDENCY_REPORT_DIR"');
    const installIndex = dependencies.indexOf("name: Install locked workspace dependencies");
    const licenseIndex = dependencies.indexOf("node --test scripts/dependency-license-policy.test.mjs");
    const nativeManifestIndex = dependencies.indexOf("node --test scripts/native-binary-manifest.test.mjs");
    const uploadIndex = dependencies.indexOf("name: Upload complete dependency reports");

    assert.ok(licenseIndex > installIndex, "license policy must run after the locked install");
    assert.ok(nativeManifestIndex > licenseIndex, "native payload policy must run after licenses");
    assert.ok(collectIndex > nativeManifestIndex, "local dependency policies must gate before reports");
    assert.ok(collectIndex >= 0, "dependency job must use the tested all-report collector");
    assert.ok(uploadIndex > collectIndex, "dependency reports must upload after every check is attempted");
    assert.ok(
        dependencies.includes(`DEPENDENCY_REPORT_DIR: ${reportDirectory}`),
        "reports must be created in a unique runner-temp path, not in the checkout"
    );
    assert.match(dependencies, /if: \$\{\{ !cancelled\(\) \}\}/);
    assert.match(dependencies, /if-no-files-found: error/);
    assert.match(dependencies, /name: dependency-reports-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
    const uploadPathBlock = dependencies.match(/\n\s+path: \|\n([\s\S]*?)\n\s+if-no-files-found: error/)?.[1];
    assert.ok(uploadPathBlock, "dependency uploader must enumerate exact report paths");
    const uploadPaths = uploadPathBlock
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean);
    assert.deepEqual(
        uploadPaths,
        reportFiles.map(file => `${reportDirectory}/${file}`)
    );
    assert.doesNotMatch(uploadPathBlock, /[*?\[]/, "dependency artifact paths must not use globs");
    assert.doesNotMatch(dependencies, /collect-dependency-reports\.mjs\s+reports\b|\bpath:\s*reports\b/);
    assert.doesNotMatch(dependencies, /always\(\)|\btee\b/);
    assert.doesNotMatch(node, /collect-dependency-reports|dependency-reports-/);
});

test("all Node jobs use one exact reviewed Node release", () => {
    const versions = [...workflow.matchAll(/node-version:\s*([^\s]+)/g)].map(match => match[1]);
    assert.ok(versions.length >= 3);
    assert.equal(localNodeVersion, "24.19.0");
    assert.deepEqual(new Set(versions), new Set([localNodeVersion]));
});

test("the Node job runs each workspace's reviewed test gate, including the Electron shell", () => {
    const node = jobBlock("node");
    for (const command of [
        "npm run test:root",
        "npm run -w @bluebubbles/protocol test",
        "npm run -w @bluebubbles/admin-contract test",
        "npm run -w @bluebubbles/bbd test",
        "npm run -w @bluebubbles/ui test",
        "npm run -w @bluebubbles/server test"
    ]) {
        assert.match(node, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${command} is missing`);
    }
});

test("the package job gates on the exact two-build equivalence proof", () => {
    assertPackageEquivalenceGate(workflow);
});

test("the package equivalence guard rejects skipped, inherited, and decoy proof steps", () => {
    const packageJob = jobBlock("package");
    const exactInstall = [
        "      - name: Install locked workspace dependencies",
        "        run: npm ci --ignore-scripts"
    ].join("\n");
    const exactElectron = [
        "      - name: Download the checksum-verified Electron binary",
        "        run: node node_modules/electron/install.js"
    ].join("\n");
    const exactProof = [
        "      - name: Prove two unpacked app builds are equivalent without publishing",
        "        run: npm run build:equivalence"
    ].join("\n");
    const withoutRealProofSteps = packageJob
        .replace("    name: Non-publishing macOS package smoke\n", "")
        .replace(`\n${exactInstall}\n\n${exactElectron}\n\n${exactProof}\n`, "\n");
    const blockScalarDecoy =
        `${withoutRealProofSteps.trimEnd()}\n\n` +
        [
            "    name: |",
            "      Non-publishing macOS package smoke",
            exactInstall,
            exactElectron,
            exactProof,
            "      - decoy-boundary",
            "",
            ""
        ].join("\n");
    const inheritedScriptShellOverride = packageJob.replace(
        "    timeout-minutes: 45\n",
        ["    timeout-minutes: 45", "    env:", "      NPM_CONFIG_SCRIPT_SHELL: /usr/bin/true", ""].join("\n")
    );

    const decoyJob = parseWorkflow(workflow.replace(packageJob, blockScalarDecoy)).jobs.package;
    assert.ok(isRecord(decoyJob));
    assert.equal(
        decoyJob.steps.some(step => step.name === "Install locked workspace dependencies"),
        false,
        "the block-scalar canary must remove the real install step"
    );
    assert.match(decoyJob.name, /run: npm run build:equivalence/);

    const inheritedEnvJob = parseWorkflow(workflow.replace(packageJob, inheritedScriptShellOverride)).jobs.package;
    assert.ok(isRecord(inheritedEnvJob));
    assert.deepEqual(inheritedEnvJob.env, { NPM_CONFIG_SCRIPT_SHELL: "/usr/bin/true" });

    const packageJobMutations = [
        packageJob.replace(
            exactProof,
            [
                "      - name: Prove two unpacked app builds are equivalent without publishing",
                "        if: ${{ false }}",
                "        run: npm run build:equivalence"
            ].join("\n")
        ),
        packageJob.replace(
            exactProof,
            [
                "      - name: Prove two unpacked app builds are equivalent without publishing",
                "        env:",
                "          run: npm run build:equivalence",
                "        run: node --version"
            ].join("\n")
        ),
        packageJob.replace(
            exactProof,
            [
                "      - name: Prove two unpacked app builds are equivalent without publishing",
                "        run: node --version",
                "",
                "      - name: Decoy equivalence command",
                "        run: npm run build:equivalence"
            ].join("\n")
        ),
        packageJob.replace("    timeout-minutes: 45", "    if: ${{ false }}\n    timeout-minutes: 45"),
        packageJob.replace(`${exactElectron}\n\n`, ""),
        packageJob.replace("        run: node node_modules/electron/install.js", "        run: node --version"),
        packageJob.replace(
            exactProof,
            [
                "      - name: Attempt to alter later npm execution",
                "        run: echo 'NPM_CONFIG_SCRIPT_SHELL=/usr/bin/true' >> \"$GITHUB_ENV\"",
                "",
                exactProof
            ].join("\n")
        ),
        blockScalarDecoy,
        inheritedScriptShellOverride
    ];

    for (const packageJobMutation of packageJobMutations) {
        assert.notEqual(packageJobMutation, packageJob, "the mutation canary must alter the package job");
        const mutation = workflow.replace(packageJob, packageJobMutation);
        assert.notEqual(mutation, workflow, "the mutation canary must alter the workflow");
        assert.throws(() => assertPackageEquivalenceGate(mutation));
    }
});

test("every toolchain job reports its active versions before running repository commands", () => {
    for (const name of ["dependencies", "node", "browser", "package"]) {
        const job = jobBlock(name);
        const setup = job.indexOf("uses: actions/setup-node@");
        const activate = job.indexOf("name: Activate pinned npm");
        const report = job.indexOf("name: Report tool versions");
        const install = job.indexOf("name: Install locked workspace dependencies");
        assert.ok(setup >= 0, `${name} is missing Node setup`);
        assert.ok(activate > setup, `${name} must activate npm after selecting Node`);
        assert.ok(report > activate, `${name} must report versions after activating npm`);
        assert.ok(install > report, `${name} must report versions before installing dependencies`);
        const reportBlock = job.slice(report, install);
        assert.match(reportBlock, /node --version/);
        assert.match(reportBlock, /npm --version/);
    }

    const node = jobBlock("node");
    assert.ok(node.indexOf("python3 --version") < node.indexOf("name: Install locked workspace dependencies"));

    const go = jobBlock("go");
    assert.ok(go.indexOf("uses: actions/setup-go@") < go.indexOf("name: Report Go version"));
    assert.ok(go.indexOf("name: Report Go version") < go.indexOf("name: Scan the complete Git history for secrets"));
    assert.match(go, /run: go version/);
});

test("CI scans both complete Git history and the clean checkout tree for secrets", () => {
    const go = jobBlock("go");
    const install = go.indexOf("name: Install the pinned secret scanner");
    const canary = go.indexOf("name: Prove the secret scanner rejects a harmless generated canary");
    const history = go.indexOf("name: Scan the complete Git history for secrets");
    const checkout = go.indexOf("name: Scan the complete checkout tree for secrets");
    const cleanup = go.indexOf("name: Remove the generated secret-scanner canary");
    const workflowValidation = go.indexOf("name: Validate GitHub Actions workflows");
    const canaryBlock = go.slice(canary, history);
    const cleanupBlock = go.slice(cleanup, workflowValidation);

    assert.ok(install > go.indexOf("name: Report Go version"));
    assert.ok(canary > install);
    assert.ok(history > canary);
    assert.ok(checkout > history, "the checkout scan must complement, not replace, history scanning");
    assert.ok(cleanup > checkout);
    assert.ok(workflowValidation > cleanup);
    assert.match(go.slice(install, canary), /go install github\.com\/zricethezav\/gitleaks\/v8@v8\.30\.1/);
    assert.match(canaryBlock, /GITLEAKS_CANARY_DIR: \$\{\{ runner\.temp \}\}\/gitleaks-canary-/);
    assert.match(canaryBlock, /shasum -a 256/);
    assert.match(canaryBlock, /printf 'api_key = "%s"\\n' "\$canary_digest"/);
    assert.match(canaryBlock, /--redact --no-banner --exit-code 42/);
    assert.match(canaryBlock, /if \[ "\$canary_status" -ne 42 \]/);
    assert.doesNotMatch(canaryBlock, /api_key\s*=\s*["'][A-Fa-f0-9]{32,}/);
    assert.match(
        go.slice(history, checkout),
        /"\$GITLEAKS_BIN" detect --source \. --redact --no-banner --log-opts=--all/
    );
    assert.match(go.slice(checkout, cleanup), /"\$GITLEAKS_BIN" dir \. --redact --no-banner/);
    assert.match(cleanupBlock, /if: \$\{\{ always\(\) \}\}/);
    assert.match(cleanupBlock, /unlink "\$GITLEAKS_CANARY_DIR\/canary\.txt"/);
    assert.match(cleanupBlock, /rmdir "\$GITLEAKS_CANARY_DIR"/);
    assert.doesNotMatch(cleanupBlock, /\brm\b/);
});

test("CI rebuilds the packaged RCS sidecar from the canonical vendored source tree", () => {
    const go = jobBlock("go");
    const verification = go.indexOf("name: Verify packaged RCS sidecar matches this source tree");
    const spike = go.indexOf("name: Vet and scan retained RCS spike");
    // The toolchain comes from go.mod, so a Go upgrade cannot leave CI or the native manifest behind.
    assert.match(sidecarGoVersion, /^[0-9]+\.[0-9]+\.[0-9]+$/);
    const vendor = `GOTOOLCHAIN=go${sidecarGoVersion} GOWORK=off GOPROXY=https://proxy.golang.org,direct GOSUMDB=sum.golang.org go mod vendor`;
    const build = `GOTOOLCHAIN=go${sidecarGoVersion} GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -mod=vendor -trimpath -buildvcs=false`;

    assert.ok(verification > go.indexOf("name: Vet and test RCS sidecar"));
    assert.ok(spike > verification);
    assert.ok(go.indexOf(vendor, verification) > verification);
    assert.ok(go.indexOf(build, verification) > go.indexOf(vendor, verification));
    assert.match(
        go.slice(verification, spike),
        /cmp "\$RUNNER_TEMP\/gator-rcs-build\/gator-rcs" \.\.\/server\/appResources\/macos\/daemons\/gator-rcs\/arm64\/gator-rcs/
    );
    const rcs = nativeManifest.files.find(file => file.product === "gator-rcs");
    assert.equal(rcs.provenance.buildCommand, `${vendor} && ${build} -o <output> .`);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Exercise the TypeScript implementation without making Node reinterpret this otherwise-CommonJS
// package as ESM (which emits MODULE_TYPELESS_PACKAGE_JSON on every test run).
const childEnvSource = readFileSync(new URL("../src/childProcessEnv.ts", import.meta.url), "utf8");
const childEnvJavaScript = ts.transpileModule(childEnvSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const childEnvModuleUrl = `data:text/javascript;base64,${Buffer.from(childEnvJavaScript).toString("base64")}`;
const { minimalChildProcessEnv } = await import(childEnvModuleUrl);

const ordinaryMacEnvironment = {
    HOME: "/Users/example",
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: "/var/folders/example/T/",
    USER: "example",
    LOGNAME: "example",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    LANGUAGE: "en_US",
    LC_ALL: "en_US.UTF-8",
    LC_CTYPE: "UTF-8",
    __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
    XPC_FLAGS: "0x0",
    XPC_SERVICE_NAME: "application.com.gator.server"
};

const secretCanaries = {
    NODE_OPTIONS: "--require=/tmp/must-not-reach-child.cjs",
    DYLD_INSERT_LIBRARIES: "/tmp/must-not-reach-child.dylib",
    DYLD_LIBRARY_PATH: "/tmp/private-libraries",
    AWS_SECRET_ACCESS_KEY: "aws-secret-canary",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/cloud-credentials-canary.json",
    CLOUDFLARE_API_TOKEN: "cloudflare-secret-canary",
    GITHUB_TOKEN: "github-secret-canary",
    GH_TOKEN: "gh-secret-canary",
    SSH_AUTH_SOCK: "/tmp/ssh-agent-secret-canary.sock",
    APPLE_ID: "signing-account-canary@example.invalid",
    APPLE_APP_SPECIFIC_PASSWORD: "signing-password-canary",
    CSC_LINK: "/tmp/signing-certificate-canary.p12",
    CSC_KEY_PASSWORD: "signing-key-password-canary",
    BBD_PASSWORD: "daemon-password-canary",
    BBD_PA_SECRET: "private-api-secret-canary",
    BBD_UNRELATED_CANARY: "unreviewed-bbd-canary"
};

test("a real child receives ordinary macOS session values but no inherited credential canaries", () => {
    const env = minimalChildProcessEnv({ ...ordinaryMacEnvironment, ...secretCanaries });
    assert.deepEqual(env, ordinaryMacEnvironment);

    const dumped = JSON.parse(
        execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
            encoding: "utf8",
            env
        })
    );
    assert.deepEqual(dumped, ordinaryMacEnvironment);
    for (const key of Object.keys(secretCanaries)) assert.equal(dumped[key], undefined, `${key} leaked to child`);
});

test("only reviewed non-secret launch-site additions can introduce BBD daemon values", () => {
    const env = minimalChildProcessEnv(
        {
            ...ordinaryMacEnvironment,
            BBD_USER_DATA: "/attacker-controlled-override",
            BBD_LOCAL_AUTH: "inherited-token-must-not-win",
            BBD_UI_SESSION: "inherited-ui-token-must-not-win",
            BBD_UNRELATED_CANARY: "must-not-pass"
        },
        {
            BBD_USER_DATA: "/reviewed/user-data",
            BBD_UI_DIR: "/reviewed/ui",
            BBD_OPTIONAL_UNSET: undefined
        }
    );

    assert.equal(env.BBD_USER_DATA, "/reviewed/user-data");
    assert.equal(env.BBD_UI_DIR, "/reviewed/ui");
    assert.equal(env.BBD_LOCAL_AUTH, undefined);
    assert.equal(env.BBD_UI_SESSION, undefined);
    assert.equal(env.BBD_UNRELATED_CANARY, undefined);
    assert.equal(env.BBD_OPTIONAL_UNSET, undefined);
});

function collect(root, predicate) {
    const matches = [];
    const visit = node => {
        if (predicate(node)) matches.push(node);
        ts.forEachChild(node, visit);
    };
    visit(root);
    return matches;
}

function assignedProperty(object, name) {
    const property = object.properties.find(
        candidate => ts.isPropertyAssignment(candidate) && candidate.name.getText() === name
    );
    assert.ok(property, `missing object property: ${name}`);
    return property;
}

test("Electron launch sites use the allowlist and keep private bootstrap values out of env", () => {
    const mainUrl = new URL("../src/main.ts", import.meta.url);
    const source = readFileSync(mainUrl, "utf8");
    const mainFile = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    assert.doesNotMatch(source, /\.\.\.\s*process\.env/, "the shell must never spread its whole environment");
    const processEnvironmentUses = collect(
        mainFile,
        node => ts.isPropertyAccessExpression(node) && node.getText(mainFile) === "process.env"
    ).map(node => {
        const parent = node.parent;
        if (
            ts.isCallExpression(parent) &&
            parent.expression.getText(mainFile) === "minimalChildProcessEnv" &&
            parent.arguments[0] === node
        ) {
            return "daemon-child-allowlist";
        }
        if (
            ts.isCallExpression(parent) &&
            parent.expression.getText(mainFile) === "buildGatorPrivacyEraseExternalLaunch" &&
            parent.arguments.at(-1) === node
        ) {
            return "privacy-erase-child-allowlist";
        }
        return `unreviewed:${parent.getText(mainFile)}`;
    });
    assert.deepEqual(processEnvironmentUses.sort(), ["daemon-child-allowlist", "privacy-erase-child-allowlist"]);

    const forks = collect(
        mainFile,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "utilityProcess.fork"
    );
    assert.equal(forks.length, 1);
    const forkArguments = forks[0].arguments[1];
    assert.ok(forkArguments && ts.isArrayLiteralExpression(forkArguments));
    assert.equal(forkArguments.elements.length, 0, "capabilities and other values must not enter argv");
    const forkOptions = forks[0].arguments[2];
    assert.ok(forkOptions && ts.isObjectLiteralExpression(forkOptions));
    const forkEnv = assignedProperty(forkOptions, "env").initializer;
    assert.ok(ts.isCallExpression(forkEnv));
    assert.equal(forkEnv.expression.getText(mainFile), "minimalChildProcessEnv");
    assert.equal(forkEnv.arguments[0]?.getText(mainFile), "process.env");
    const additions = forkEnv.arguments[1];
    assert.ok(additions && ts.isObjectLiteralExpression(additions));
    const bbdNames = [...new Set(additions.getText(mainFile).match(/\bBBD_[A-Z0-9_]+\b/g) ?? [])].sort();
    assert.deepEqual(bbdNames, [
        "BBD_APP_EXE",
        "BBD_DEPLOYMENT_MODE",
        "BBD_FACETIME_NARROW_HELPER_PATH",
        "BBD_FACETIME_NARROW_HELPER_SHA256",
        "BBD_LOGS_DIR",
        "BBD_MESSAGES_DIR",
        "BBD_MESSAGES_HELPER_PATH",
        "BBD_MESSAGES_HELPER_SHA256",
        "BBD_RCS_BIN",
        "BBD_UI_DIR",
        "BBD_USER_DATA",
        "BBD_ZROK_BIN"
    ]);
    assert.doesNotMatch(source, /BBD_LOCAL_AUTH|BBD_UI_SESSION/);
    assert.match(source, /new MessageChannelMain\(\)/);
    assert.match(source, /child\.postMessage\(notice, \[bootstrapChannel\.port2\]\)/);
    assert.match(source, /bootstrapChannel\.port1\.postMessage\(message\)/);
    assert.match(source, /runDaemonPrivateBootstrapHandshake\(/);
    assert.doesNotMatch(source, /additionalArguments/);

    const daemonEntrySource = readFileSync(new URL("../../bbd/src/daemon-entry.ts", import.meta.url), "utf8");
    assert.doesNotMatch(daemonEntrySource, /BBD_LOCAL_AUTH|BBD_UI_SESSION/);
    assert.doesNotMatch(daemonEntrySource, /process\.env[^\n]*(?:localAuthToken|uiSessionToken)/);
    assert.match(daemonEntrySource, /receiveDaemonPrivateBootstrap\(parentPort\)/);
    assert.match(daemonEntrySource, /verifiedFaceTimeNarrowHelper:\s*verifiedFaceTimeNarrowHelperFromEnvironment/);
    assert.match(daemonEntrySource, /process\.env\.BBD_FACETIME_NARROW_HELPER_PATH/);
    assert.match(daemonEntrySource, /process\.env\.BBD_FACETIME_NARROW_HELPER_SHA256/);
    assert.match(
        daemonEntrySource,
        /if \(!hasElectronParent\) return undefined;/,
        "standalone/headless runs must not trust helper path/hash environment handoffs"
    );
    assert.doesNotMatch(daemonEntrySource, /private-bootstrap-accepted/);
    assert.ok(
        daemonEntrySource.indexOf("await receiveDaemonPrivateBootstrap(parentPort)") <
            daemonEntrySource.indexOf("await startBbdBackend("),
        "the child must finish and close its bootstrap port before starting descendants"
    );

    const daemonReporterSource = readFileSync(new URL("../../bbd/src/bootstrap/daemon.ts", import.meta.url), "utf8");
    assert.doesNotMatch(
        daemonReporterSource,
        /private-bootstrap/,
        "the long-lived parentPort reporter must never carry bootstrap messages"
    );

    const screenLocks = collect(
        mainFile,
        node =>
            ts.isCallExpression(node) &&
            node.expression.getText(mainFile) === "execFile" &&
            node.arguments[0]?.getText(mainFile) === "cgSession"
    );
    assert.equal(screenLocks.length, 1);
    const lockOptions = screenLocks[0].arguments[2];
    assert.ok(lockOptions && ts.isObjectLiteralExpression(lockOptions));
    const lockEnv = assignedProperty(lockOptions, "env").initializer;
    assert.ok(ts.isCallExpression(lockEnv));
    assert.equal(lockEnv.expression.getText(mainFile), "minimalChildProcessEnv");
    assert.equal(lockEnv.arguments.length, 0);
});

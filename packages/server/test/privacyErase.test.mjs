import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const shellContractSource = readFileSync(new URL("../../admin-contract/src/shell.ts", import.meta.url), "utf8");
const shellContractJavaScript = ts.transpileModule(shellContractSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const shellContractModule = await import(
    `data:text/javascript;base64,${Buffer.from(shellContractJavaScript).toString("base64")}`
);
const { GATOR_KEYCHAIN_SERVICE, GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES } = shellContractModule;

const privateApiOwnershipSource = readFileSync(
    new URL("../../admin-contract/src/privateApiOwnership.ts", import.meta.url),
    "utf8"
);
const privateApiOwnershipJavaScript = ts.transpileModule(privateApiOwnershipSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const privateApiOwnershipModuleUrl = `data:text/javascript;base64,${Buffer.from(privateApiOwnershipJavaScript).toString("base64")}`;
const { serializePrivateApiOwnershipReceipt } = await import(privateApiOwnershipModuleUrl);

const childProcessEnvSource = readFileSync(new URL("../src/childProcessEnv.ts", import.meta.url), "utf8");
const childProcessEnvJavaScript = ts.transpileModule(childProcessEnvSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const childProcessEnvModuleUrl = `data:text/javascript;base64,${Buffer.from(childProcessEnvJavaScript).toString("base64")}`;

// Exercise the TypeScript helper without loading Electron. The shared-contract import is replaced
// with the actual values read above, while the real minimal-child-environment module stays active.
const source = readFileSync(new URL("../src/privacyErase.ts", import.meta.url), "utf8");
const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const javaScript = transpiled
    .replace(
        /import \{ GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES,.*?\} from "@bluebubbles\/admin-contract";/u,
        `const GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES = ${JSON.stringify(GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES)};\n` +
            `const GATOR_KEYCHAIN_SERVICE = ${JSON.stringify(GATOR_KEYCHAIN_SERVICE)};`
    )
    .replace(
        'import { minimalChildProcessEnv } from "./childProcessEnv";',
        `import { minimalChildProcessEnv } from ${JSON.stringify(childProcessEnvModuleUrl)};`
    );
assert.doesNotMatch(javaScript, /@bluebubbles\/admin-contract|from "\.\/childProcessEnv"/u);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
const {
    PrivacyEraseError,
    buildGatorPrivacyEraseExternalLaunch,
    buildGatorPrivacyErasePlan,
    commitGatorPrivacyErase,
    executeCommittedGatorPrivacyErase,
    hasCommittedGatorPrivacyErase,
    hasPrivacyEraseMarkerCandidate,
    prepareCommittedGatorPrivacyEraseForExternalCompletion,
    preflightGatorPrivacyErase
} = await import(moduleUrl);

const MARKER_STAGING_NAME = ".gator-server.privacy-erase-marker-staging-v1";

function fixture() {
    // Keep the fixed Private API Unix-socket fixture below Darwin's short sun_path limit.
    const root = mkdtempSync(path.join("/tmp", "gator-pe-"));
    const homePath = path.join(root, "home");
    const appDataPath = path.join(homePath, "Library", "Application Support");
    const userDataPath = path.join(appDataPath, "gator-server");
    const logsPath = path.join(homePath, "Library", "Logs", "Gator");
    const sessionDataPath = path.join(userDataPath, "Session Storage");
    const crashDumpsPath = path.join(userDataPath, "Crashpad");
    for (const target of [userDataPath, logsPath, sessionDataPath, crashDumpsPath]) {
        mkdirSync(target, { recursive: true, mode: 0o700 });
    }
    const plan = buildGatorPrivacyErasePlan({
        homePath,
        appDataPath,
        userDataPath,
        logsPath,
        sessionDataPath,
        crashDumpsPath
    });
    return {
        root,
        homePath,
        appDataPath,
        userDataPath,
        plan,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function successfulSecurityRunner(calls = []) {
    return async args => {
        calls.push([...args]);
        return args[0] === "find-generic-password" ? 44 : 0;
    };
}

function privateApiArtifactIdentity(target) {
    const stats = lstatSync(target, { bigint: true });
    return {
        dev: stats.dev.toString(10),
        ino: stats.ino.toString(10),
        uid: stats.uid.toString(10),
        mode: stats.mode.toString(10),
        nlink: stats.nlink.toString(10),
        size: stats.size.toString(10),
        birthtimeNs: stats.birthtimeNs.toString(10)
    };
}

async function closeServer(server) {
    if (!server.listening) return;
    await new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
    });
}

test("privacy erase derives one closed home-relative allowlist", t => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(f.plan.markerPath, path.join(f.appDataPath, ".gator-server.privacy-erase-pending-v1"));
    assert.ok(f.plan.targets.length > 10);
    for (const descriptor of f.plan.targets) {
        const relative = path.relative(f.homePath, descriptor.target);
        assert.notEqual(relative, "");
        assert.equal(relative === ".." || relative.startsWith(`..${path.sep}`), false);
        assert.equal(path.isAbsolute(relative), false);
    }
    assert.throws(
        () =>
            buildGatorPrivacyErasePlan({
                homePath: f.homePath,
                appDataPath: f.appDataPath,
                userDataPath: path.join(f.root, "attacker-selected"),
                logsPath: path.join(f.homePath, "Library", "Logs", "Gator"),
                sessionDataPath: path.join(f.userDataPath, "Session Storage"),
                crashDumpsPath: path.join(f.userDataPath, "Crashpad")
            }),
        error => error instanceof PrivacyEraseError && error.stage === "filesystem"
    );
});

test("a committed erase is resumable after Keychain deletion fails", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const outsideCanary = path.join(f.root, "outside-canary.txt");
    writeFileSync(path.join(f.userDataPath, "private.db"), "private", { mode: 0o600 });
    writeFileSync(outsideCanary, "outside", { mode: 0o600 });

    const snapshot = await preflightGatorPrivacyErase(f.plan);
    await commitGatorPrivacyErase(f.plan, snapshot);
    assert.equal(await hasCommittedGatorPrivacyErase(f.plan), true);

    let deletionStarted = false;
    const failingSecurityRunner = async args => {
        if (args[0] === "delete-generic-password") {
            deletionStarted = true;
            return -1;
        }
        return deletionStarted ? 0 : 44;
    };
    await assert.rejects(
        executeCommittedGatorPrivacyErase(f.plan, failingSecurityRunner),
        error => error instanceof PrivacyEraseError && error.stage === "keychain"
    );
    assert.equal(existsSync(f.plan.markerPath), true, "failed Keychain cleanup retains the durable retry marker");
    assert.equal(existsSync(outsideCanary), true, "the closed allowlist never reaches an outside peer");

    const retryCalls = [];
    await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner(retryCalls));
    assert.equal(existsSync(f.plan.markerPath), false);
    assert.equal(existsSync(f.userDataPath), false);
    assert.equal(readFileSync(outsideCanary, "utf8"), "outside");
    assert.equal(
        retryCalls.filter(args => args[1] === "-s" && args[2] === GATOR_KEYCHAIN_SERVICE).length,
        GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES.length * 3
    );
});

test("staging-marker recovery succeeds, but a replaced target fails closed", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const snapshot = await preflightGatorPrivacyErase(f.plan);
    await commitGatorPrivacyErase(f.plan, snapshot);

    const stagingPath = path.join(f.appDataPath, MARKER_STAGING_NAME);
    renameSync(f.plan.markerPath, stagingPath);
    assert.equal(await hasCommittedGatorPrivacyErase(f.plan), true, "a durable staging marker is promoted on retry");
    assert.equal(existsSync(stagingPath), false);

    const outsideDirectory = path.join(f.root, "outside-directory");
    mkdirSync(outsideDirectory);
    writeFileSync(path.join(outsideDirectory, "canary"), "outside", { mode: 0o600 });
    rmSync(f.userDataPath, { recursive: true });
    symlinkSync(outsideDirectory, f.userDataPath, "dir");

    await assert.rejects(
        executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner()),
        error => error instanceof PrivacyEraseError && error.stage === "filesystem"
    );
    assert.equal(readFileSync(path.join(outsideDirectory, "canary"), "utf8"), "outside");
    assert.equal(existsSync(f.plan.markerPath), true, "path replacement cannot erase the retry record");
});

test("the erase never touches the shared Messages helper socket; the daemon's strict stop owns it", async t => {
    const f = fixture();
    t.after(f.cleanup);
    // A live socket at the Messages helper's fixed path, with an exact receipt for it (the older v1
    // form, which needs no volume lookup). The erase never deletes the socket itself: it starts only
    // after the daemon's strict stop has removed it. The receipt goes with the rest of userData.
    const container = path.join(f.homePath, "Library", "Containers", "com.apple.MobileSMS", "Data");
    mkdirSync(container, { recursive: true, mode: 0o700 });
    const socketPath = path.join(container, "bb-pa.sock");
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
            server.off("error", reject);
            resolve();
        });
    });
    try {
        chmodSync(socketPath, 0o600);
        const receiptDirectory = path.join(f.userDataPath, "private-api-ownership");
        mkdirSync(receiptDirectory, { mode: 0o700 });
        writeFileSync(
            path.join(receiptDirectory, "messages.json"),
            serializePrivateApiOwnershipReceipt({
                version: 1,
                role: "messages",
                socket: privateApiArtifactIdentity(socketPath),
                handshake: null
            }),
            { mode: 0o600 }
        );

        const snapshot = await preflightGatorPrivacyErase(f.plan);
        await commitGatorPrivacyErase(f.plan, snapshot);
        await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner());

        assert.equal(lstatSync(socketPath).isSocket(), true, "the erase leaves the shared socket to the daemon");
        assert.equal(existsSync(f.userDataPath), false);
        assert.equal(existsSync(f.plan.markerPath), false);
    } finally {
        await closeServer(server);
    }
});

function parseTypeScriptSource(relativeUrl) {
    const fileName = fileURLToPath(new URL(relativeUrl, import.meta.url));
    const text = readFileSync(fileName, "utf8");
    return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function descendantsOf(root) {
    const nodes = [];
    const visit = node => {
        nodes.push(node);
        ts.forEachChild(node, visit);
    };
    visit(root);
    return nodes;
}

const isCallTo = (node, name) =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
const isInside = (outer, inner) => inner.getStart() >= outer.getStart() && inner.getEnd() <= outer.getEnd();

test("an erase starts only after a strict daemon stop, and a committed erase resumes before any daemon starts", () => {
    const mainNodes = descendantsOf(parseTypeScriptSource("../src/main.ts"));
    const mainFunction = name => {
        const found = mainNodes.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
        assert.equal(found.length, 1, `main.ts declares ${name} once`);
        return found[0];
    };
    const localFunction = (nodes, name) => {
        const found = nodes.filter(node => ts.isVariableDeclaration(node) && node.name.getText() === name);
        assert.equal(found.length, 1, `requestStrictBackendShutdown declares ${name} once`);
        return found[0];
    };

    // The shell asks for the strict stop and waits for it before it commits (and so starts) the erase.
    const eraseFunction = mainFunction("performNativeConfirmedPrivacyErase");
    const erase = eraseFunction.body.getText();
    const strictStop = erase.indexOf("await requestStrictBackendShutdown(");
    assert.ok(strictStop >= 0, "the erase asks for the strict daemon stop");
    assert.ok(erase.indexOf("await commitGatorPrivacyErase(") > strictStop, "the erase is committed only after it");
    // A failed stop reaches the erase's own top-level catch; no inner try or wrapper function can swallow it.
    const strictStopAwaits = descendantsOf(eraseFunction).filter(
        node => ts.isAwaitExpression(node) && isCallTo(node.expression, "requestStrictBackendShutdown")
    );
    assert.equal(strictStopAwaits.length, 1, "the erase awaits one strict stop");
    const strictStopAwait = strictStopAwaits[0];
    const guardsStrictStop = node => ts.isTryStatement(node) && isInside(node.tryBlock, strictStopAwait);
    let nearestTry = strictStopAwait.parent;
    while (nearestTry !== eraseFunction && !guardsStrictStop(nearestTry)) {
        assert.ok(!ts.isFunctionLike(nearestTry), "the erase awaits the strict stop itself, not inside another function");
        nearestTry = nearestTry.parent;
    }
    assert.ok(nearestTry.parent === eraseFunction.body, "the strict stop runs in the erase's own top-level try");
    // The commit sits in that same try, so a failed stop skips it, and that try's catch rethrows the failure.
    const commitAwaits = descendantsOf(eraseFunction).filter(
        node => ts.isAwaitExpression(node) && isCallTo(node.expression, "commitGatorPrivacyErase")
    );
    assert.equal(commitAwaits.length, 1, "the erase awaits one commit");
    assert.ok(isInside(nearestTry.tryBlock, commitAwaits[0]), "the commit runs in the same try as the strict stop");
    const lastCatchStatement = nearestTry.catchClause?.block.statements.at(-1);
    assert.ok(
        lastCatchStatement !== undefined && ts.isThrowStatement(lastCatchStatement),
        "that try's catch ends in a throw, so a failed stop also fails the erase"
    );
    // No crashed daemon is respawned before the commit: the erase sets isQuitting first, and the strict
    // stop ends the old daemon's authority before it asks that daemon to stop.
    const quitting = erase.indexOf("isQuitting = true;");
    assert.ok(quitting >= 0 && quitting < strictStop, "the erase sets isQuitting before the strict stop");
    const shutdownFunction = mainFunction("requestStrictBackendShutdown");
    const shutdown = shutdownFunction.getText();
    const fence = shutdown.indexOf("invalidateBackendAuthority(child)");
    assert.ok(
        fence >= 0 && fence < shutdown.indexOf("new Promise<void>("),
        "the strict stop ends the daemon's authority before it asks for the stop"
    );

    // The strict stop succeeds only on the daemon's matching "complete" answer plus the child's exit.
    const shutdownNodes = descendantsOf(shutdownFunction);
    const succeedIfComplete = localFunction(shutdownNodes, "succeedIfComplete");
    // Every use of resolve other than the executor's parameter, called or passed on (say, as a timer
    // callback), must sit inside succeedIfComplete.
    const resolves = shutdownNodes.filter(
        node => ts.isIdentifier(node) && node.text === "resolve" && !ts.isParameter(node.parent)
    );
    assert.ok(resolves.length > 0, "the strict stop can succeed");
    assert.ok(
        resolves.every(node => isInside(succeedIfComplete, node)),
        "only succeedIfComplete resolves the strict stop"
    );
    assert.match(
        succeedIfComplete.getText(),
        /if \(settled \|\| !receivedCompleteReceipt \|\| !childExited\) return;[\s\S]*resolve\(\);/u
    );
    assert.match(
        localFunction(shutdownNodes, "onMessage").getText(),
        /if \(result\.outcome !== "complete"\) \{\s*fail\(\);\s*return;\s*\}\s*receivedCompleteReceipt = true;/u,
        "any other daemon answer fails the strict stop"
    );

    // The daemon answers "complete" only after its own strict stop has resolved.
    const entryNodes = descendantsOf(parseTypeScriptSource("../../bbd/src/daemon-entry.ts"));
    const completeAnswers = entryNodes.filter(
        node =>
            isCallTo(node, "createDaemonPrivacyEraseShutdownResult") &&
            node.arguments[1]?.getText() === '"complete"'
    );
    assert.equal(completeAnswers.length, 1, "the daemon builds one complete answer");
    const strictStopThen = entryNodes.filter(
        node => ts.isCallExpression(node) && node.expression.getText() === "running.stopStrict().then"
    );
    assert.equal(strictStopThen.length, 1, "the daemon runs one strict stop for the erase");
    assert.ok(
        isInside(strictStopThen[0].arguments[0], completeAnswers[0]),
        "the complete answer is sent only from the strict stop's success callback"
    );

    // At launch a committed erase is resumed, and the app exits, before any daemon starts.
    const startCalls = mainNodes.filter(node => isCallTo(node, "startBackend"));
    assert.equal(startCalls.length, 1, "the first daemon starts in one place");
    // Only startBackend and the crash-respawn timer, which stays shut while quitting, fork a daemon.
    // A use by name (say, as a callback) counts too.
    const forkUses = mainNodes.filter(
        node => ts.isIdentifier(node) && node.text === "forkBackend" && !ts.isFunctionDeclaration(node.parent)
    );
    assert.equal(forkUses.length, 2, "main.ts forks a daemon in two places only");
    for (const name of ["startBackend", "onUnexpectedExit"]) {
        assert.ok(forkUses.some(use => isInside(mainFunction(name), use)), `${name} forks a daemon`);
    }
    const readyHandlers = mainNodes.filter(
        node => ts.isCallExpression(node) && node.expression.getText() === "app.whenReady().then"
    );
    assert.equal(readyHandlers.length, 1);
    const readyHandler = readyHandlers[0].arguments[0];
    assert.ok(isInside(readyHandler, startCalls[0]), "the daemon starts from the app's ready handler");
    const ready = readyHandler.getText();
    const resume = ready.indexOf("if (await resumeCommittedPrivacyEraseAtStartup()) return;");
    assert.ok(resume >= 0, "a committed erase is resumed at launch");
    assert.ok(ready.indexOf("startBackend()") > resume, "the daemon starts only after that check");
});

test("no Electron shell source imports daemon (bbd) code", () => {
    const sourceDirectory = new URL("../src/", import.meta.url);
    const daemonDirectory = fileURLToPath(new URL("../../bbd/", import.meta.url));
    // Every .ts file under src, in any subfolder.
    const sources = readdirSync(sourceDirectory, { recursive: true }).filter(name => name.endsWith(".ts"));
    assert.ok(sources.includes("privacyErase.ts"), "the scan sees the shell's own sources");
    // The path of every static, bare side-effect, dynamic and require import.
    const importPaths = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"']+)["']/gu;
    // A relative path counts wherever it lands inside packages/bbd, however it is spelled.
    const isDaemonCode = (file, importPath) => {
        if (importPath === "@bluebubbles/bbd" || importPath.startsWith("@bluebubbles/bbd/")) return true;
        if (!importPath.startsWith(".")) return false;
        const relative = path.relative(daemonDirectory, path.resolve(path.dirname(file), importPath));
        return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const offenders = sources.filter(name => {
        const file = fileURLToPath(new URL(name, sourceDirectory));
        return [...readFileSync(file, "utf8").matchAll(importPaths)].some(([, importPath]) =>
            isDaemonCode(file, importPath)
        );
    });
    assert.deepEqual(offenders, [], "these shell sources import daemon code");
});

test("the detached eraser accepts no deletion paths and retains the same fixed boundaries", t => {
    const f = fixture();
    t.after(f.cleanup);
    const scriptUrl = new URL("../appResources/privacy-erase.sh", import.meta.url);
    const script = readFileSync(scriptUrl, "utf8");
    assert.match(script, /\[\[ "\$#" -eq 3 \]\]/u);
    assert.match(script, /readonly home_path="\$3"/u);
    assert.match(script, /"\$app_data_path\/gator-server"/u);
    assert.match(script, /"\$messages_helper\/uploads\/gator-server"/u);
    assert.match(script, /"\$home_path\/Library\/Logs\/Gator"/u);
    assert.doesNotMatch(script, /rm -rf "\$home_path"|eval /u);
    assert.doesNotMatch(script, /\/bin\/rm -rf "\$target"/u);
    assert.match(script, /\/bin\/rm -rf "\$tombstone"/u);
    assert.match(script, /validate_owned_parent_chain "\$parent"/u);

    const targetBlock = script.match(/typeset -a targets\ntargets=\(\n([\s\S]*?)\n\)/u);
    assert.ok(targetBlock, "the detached eraser declares one fixed filesystem target list");
    const appDataPath = path.join(f.homePath, "Library", "Application Support");
    const messagesHelper = path.join(
        f.homePath,
        "Library",
        "Containers",
        "com.apple.MobileSMS",
        "Data",
        "Library",
        "Application Support",
        "bluebubbles-helper"
    );
    const scriptTargets = [...targetBlock[1].matchAll(/^\s*"([^"]+)"$/gmu)].map(match =>
        match[1]
            .replaceAll("$app_data_path", appDataPath)
            .replaceAll("$messages_helper", messagesHelper)
            .replaceAll("$home_path", f.homePath)
    );
    const plannedTargets = f.plan.targets.map(descriptor => descriptor.target);
    assert.equal(new Set(scriptTargets).size, scriptTargets.length);
    assert.deepEqual([...scriptTargets].sort(), [...plannedTargets].sort());
    const deleteLastTargets = f.plan.targets
        .filter(descriptor => descriptor.deleteLast)
        .map(descriptor => descriptor.target);
    assert.deepEqual(scriptTargets.slice(-deleteLastTargets.length), deleteLastTargets);

    const accountBlock = script.match(/typeset -a keychain_accounts\nkeychain_accounts=\(\n([\s\S]*?)\n\)/u);
    assert.ok(accountBlock, "the detached eraser declares one fixed Keychain account list");
    const scriptAccounts = [...accountBlock[1].matchAll(/^\s*"([^"]+)"$/gmu)].map(match => match[1]);
    assert.deepEqual(scriptAccounts, GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES);
    assert.equal(GATOR_KEYCHAIN_SERVICE, "com.gator.server");
    assert.doesNotMatch(script, /bluebubbles-server/u, "the legacy app's Keychain service is never deleted");
});

test("the Electron handoff builds one minimal detached launch", t => {
    const f = fixture();
    t.after(f.cleanup);
    const scriptPath = fileURLToPath(new URL("../appResources/privacy-erase.sh", import.meta.url));
    const digest = "a".repeat(64);
    const launch = buildGatorPrivacyEraseExternalLaunch(scriptPath, "200,301", digest, f.homePath, f.root, {
        HOME: path.join(f.root, "attacker-selected-home"),
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        BBD_PASSWORD: "must-not-cross",
        GITHUB_TOKEN: "must-not-cross"
    });
    assert.equal(launch.command, "/bin/zsh");
    assert.deepEqual(launch.args, ["-f", scriptPath, "200,301", digest, f.homePath]);
    assert.equal(launch.options.cwd, f.root);
    assert.equal(launch.options.detached, true);
    assert.equal(launch.options.stdio, "ignore");
    assert.equal(launch.options.env.HOME, f.homePath);
    assert.equal(launch.options.env.BBD_PASSWORD, undefined);
    assert.equal(launch.options.env.GITHUB_TOKEN, undefined);
    assert.throws(
        () => buildGatorPrivacyEraseExternalLaunch(scriptPath, "0,301", digest, f.homePath, f.root),
        error => error instanceof PrivacyEraseError && error.stage === "shutdown"
    );
});

test("the real detached script rejects a mismatched marker before deletion or Keychain work", t => {
    const f = fixture();
    t.after(f.cleanup);
    const scriptPath = fileURLToPath(new URL("../appResources/privacy-erase.sh", import.meta.url));
    const privateCanary = path.join(f.userDataPath, "private-canary.txt");
    writeFileSync(privateCanary, "private", { mode: 0o600 });
    writeFileSync(f.plan.markerPath, "{}\n", { mode: 0o600 });

    const result = spawnSync("/bin/zsh", ["-f", scriptPath, "999999", "0".repeat(64), f.homePath], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
            HOME: f.homePath,
            PATH: process.env.PATH,
            LANG: process.env.LANG
        }
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(privateCanary, "utf8"), "private");
    assert.equal(existsSync(f.plan.markerPath), true);
});

test("the detached eraser preserves recreated originals and tombstones behind a symlinked parent", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const cacheParent = path.join(f.homePath, "Library", "Caches");
    const cacheTarget = path.join(cacheParent, "com.gator.server");
    mkdirSync(cacheTarget, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(cacheTarget, "canary"), "staged", { mode: 0o600 });

    const snapshot = await preflightGatorPrivacyErase(f.plan);
    await commitGatorPrivacyErase(f.plan, snapshot);
    const digest = await prepareCommittedGatorPrivacyEraseForExternalCompletion(f.plan, successfulSecurityRunner());

    mkdirSync(f.userDataPath, { recursive: true, mode: 0o700 });
    const recreatedCanary = path.join(f.userDataPath, "new-generation-canary");
    writeFileSync(recreatedCanary, "fresh", { mode: 0o600 });

    const outsideCacheParent = path.join(f.root, "moved-cache-parent");
    renameSync(cacheParent, outsideCacheParent);
    symlinkSync(outsideCacheParent, cacheParent, "dir");
    const stagedCacheCanary = path.join(
        outsideCacheParent,
        ".com.gator.server.gator-privacy-erase-pending-v1",
        "canary"
    );

    const scriptPath = fileURLToPath(new URL("../appResources/privacy-erase.sh", import.meta.url));
    const result = spawnSync("/bin/zsh", ["-f", scriptPath, "999999", digest, f.homePath], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
            HOME: f.homePath,
            PATH: process.env.PATH,
            LANG: process.env.LANG
        }
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(recreatedCanary, "utf8"), "fresh");
    assert.equal(readFileSync(stagedCacheCanary, "utf8"), "staged");
    assert.equal(existsSync(f.plan.markerPath), true);
});

test("the startup fence sees no marker candidate on an ordinary install", async t => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), false);
});

test("a marker or a staged marker is a candidate even before any identity check", async t => {
    const f = fixture();
    t.after(f.cleanup);
    writeFileSync(f.plan.markerPath, "x");
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), true);
    rmSync(f.plan.markerPath);
    writeFileSync(path.join(f.appDataPath, MARKER_STAGING_NAME), "x");
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), true);
});

test("a relocated Application Support folder with no marker does not look like a pending erase", async t => {
    const f = fixture();
    t.after(f.cleanup);
    // Replace the real appData directory with a symlink to a copy elsewhere: the strict chain check
    // refuses the symlink, but there is still no marker anywhere, so startup must not be fenced.
    const relocated = path.join(f.root, "relocated-app-data");
    renameSync(f.appDataPath, relocated);
    symlinkSync(relocated, f.appDataPath);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), false);
});

import assert from "node:assert/strict";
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
    statSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import os from "node:os";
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
    beginGatorPrivacyErase,
    buildGatorPrivacyErasePlan,
    finishGatorPrivacyErase,
    hasPrivacyEraseMarkerCandidate
} = await import(moduleUrl);

const MARKER_NAME = ".gator-server.privacy-erase-pending-v1";
const TOMBSTONE_SUFFIX = ".gator-privacy-erase-pending-v1";
const LEGACY_UPLOAD = "gator-upload-0f8d3b2a-6c1e-4b7a-9d2f-1a2b3c4d5e6f";
const LEGACY_ICON = "gator-icon-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const ACCOUNT_COUNT = GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES.length;

const tombstoneOf = target => path.join(path.dirname(target), `.${path.basename(target)}${TOMBSTONE_SUFFIX}`);

/** A throwaway home folder with Gator's user-data and log folders present, as on any install. */
function fixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-privacy-erase-"));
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
    const helperPath = path.join(
        homePath,
        "Library",
        "Containers",
        "com.apple.MobileSMS",
        "Data",
        "Library",
        "Application Support",
        "bluebubbles-helper"
    );
    return {
        root,
        homePath,
        appDataPath,
        userDataPath,
        logsPath,
        helperPath,
        plan,
        cachesPath: path.join(homePath, "Library", "Caches", "com.gator.server"),
        outside: path.join(root, "outside"),
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function writeFile(target, content = "private") {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
    return target;
}

/** Private files across several targets, two legacy staging children, and neighbours that must survive. */
function populate(f) {
    const erased = [
        writeFile(path.join(f.userDataPath, "config.db")),
        writeFile(path.join(f.userDataPath, "rcs", "media", "photo.jpg")),
        writeFile(path.join(f.logsPath, "bbd.log")),
        writeFile(path.join(f.cachesPath, "Cache", "entry")),
        writeFile(path.join(f.homePath, "Library", "Preferences", "com.gator.server.plist")),
        writeFile(path.join(f.homePath, "Library", "LaunchAgents", "com.gator.server.plist")),
        writeFile(path.join(f.helperPath, "uploads", "gator-server", "upload.bin")),
        writeFile(path.join(f.helperPath, "uploads", LEGACY_UPLOAD, "part")),
        writeFile(path.join(f.helperPath, LEGACY_ICON, "icon.png"))
    ];
    const survivors = [
        writeFile(path.join(f.outside, "canary.txt"), "outside"),
        writeFile(path.join(f.homePath, "Library", "Preferences", "com.other.app.plist"), "other"),
        writeFile(path.join(f.homePath, "Library", "LaunchAgents", "com.other.app.plist"), "other"),
        writeFile(path.join(f.helperPath, "uploads", "other-app-staging", "keep"), "shared"),
        writeFile(path.join(f.helperPath, "handshake.json"), "shared")
    ];
    return { erased, survivors };
}

function assertSurvivors(survivors) {
    for (const file of survivors) assert.ok(existsSync(file), `${path.basename(file)} must survive the erase`);
}

/** A stand-in for /usr/bin/security over Gator's own service: 0 found/deleted, 44 not found. */
function fakeKeychain({ present = GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES, deleteExitCode = null } = {}) {
    const items = new Set(present);
    const calls = [];
    const run = async args => {
        calls.push([...args]);
        const [verb, serviceFlag, service, accountFlag, account] = args;
        assert.deepEqual([serviceFlag, service, accountFlag], ["-s", GATOR_KEYCHAIN_SERVICE, "-a"]);
        assert.ok(GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES.includes(account), `unexpected account ${account}`);
        if (verb === "find-generic-password") return items.has(account) ? 0 : 44;
        if (verb !== "delete-generic-password") throw new Error(`unexpected security verb: ${verb}`);
        if (deleteExitCode !== null) return deleteExitCode;
        return items.delete(account) ? 0 : 44;
    };
    return { items, calls, run, verbs: () => calls.map(call => call[0]) };
}

const isPrivacyEraseFailure = stage => error => error instanceof PrivacyEraseError && error.stage === stage;

test("the plan is one closed, home-relative allowlist that no caller-chosen path can widen", t => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(f.plan.markerPath, path.join(f.appDataPath, MARKER_NAME));
    const relative = f.plan.targets.map(descriptor => path.relative(f.homePath, descriptor.target));
    assert.deepEqual(
        [...relative].sort(),
        [
            "Library/Application Support/gator-server",
            "Library/Application Support/Gator",
            "Library/Application Support/com.gator.server",
            "Library/Preferences/com.gator.server.plist",
            "Library/Saved Application State/com.gator.server.savedState",
            "Library/Caches/com.gator.server",
            "Library/Caches/com.gator.server.ShipIt",
            "Library/HTTPStorages/com.gator.server",
            "Library/HTTPStorages/com.gator.server.binarycookies",
            "Library/Cookies/com.gator.server.binarycookies",
            "Library/WebKit/com.gator.server",
            "Library/LaunchAgents/com.gator.server.plist",
            "Library/Containers/com.apple.MobileSMS/Data/Library/Application Support/bluebubbles-helper/uploads/gator-server",
            "Library/Logs/Gator",
            "Library/Logs/gator-server",
            "Library/Logs/com.gator.server"
        ].sort()
    );
    assert.deepEqual(
        relative.slice(-3).sort(),
        ["Library/Logs/Gator", "Library/Logs/com.gator.server", "Library/Logs/gator-server"],
        "the log folders go last"
    );
    assert.deepEqual([...f.plan.legacyStagingParents], [f.helperPath, path.join(f.helperPath, "uploads")]);
    for (const target of relative) {
        assert.ok(target !== "" && !target.startsWith("..") && !path.isAbsolute(target), `${target} is under home`);
    }
    assert.throws(
        () =>
            buildGatorPrivacyErasePlan({
                homePath: f.homePath,
                appDataPath: f.appDataPath,
                userDataPath: path.join(f.root, "attacker-selected"),
                logsPath: f.logsPath,
                sessionDataPath: path.join(f.userDataPath, "Session Storage"),
                crashDumpsPath: path.join(f.userDataPath, "Crashpad")
            }),
        isPrivacyEraseFailure("filesystem")
    );
});

test("beginning an erase writes the marker, then turns every present target into a tombstone beside it", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const { erased, survivors } = populate(f);
    // A tombstone left by an earlier attempt is replaced, never merged into.
    const stale = tombstoneOf(f.userDataPath);
    writeFile(path.join(stale, "stale.db"), "stale");
    const keychain = fakeKeychain();

    await beginGatorPrivacyErase(f.plan, keychain.run);

    assert.equal(statSync(f.plan.markerPath).mode & 0o777, 0o600);
    for (const file of erased) assert.equal(existsSync(file), false, `${path.relative(f.root, file)} still exists`);
    assert.equal(readFileSync(path.join(stale, "config.db"), "utf8"), "private");
    assert.equal(existsSync(path.join(stale, "stale.db")), false);
    assert.equal(readFileSync(path.join(tombstoneOf(f.cachesPath), "Cache", "entry"), "utf8"), "private");
    assert.equal(
        readFileSync(tombstoneOf(path.join(f.homePath, "Library", "Preferences", "com.gator.server.plist")), "utf8"),
        "private"
    );
    assert.equal(
        readFileSync(path.join(tombstoneOf(path.join(f.helperPath, "uploads", LEGACY_UPLOAD)), "part"), "utf8"),
        "private"
    );
    assert.equal(
        readFileSync(path.join(tombstoneOf(path.join(f.helperPath, LEGACY_ICON)), "icon.png"), "utf8"),
        "private"
    );
    assertSurvivors(survivors);
    // Keychain: every owned item is read first (nothing moves while the Keychain is unreadable),
    // then deleted, then confirmed absent, and only under Gator's own service.
    assert.equal(keychain.items.size, 0);
    assert.deepEqual(keychain.verbs(), [
        ...Array(ACCOUNT_COUNT).fill("find-generic-password"),
        ...Array(ACCOUNT_COUNT).fill("delete-generic-password"),
        ...Array(ACCOUNT_COUNT).fill("find-generic-password")
    ]);
    assert.deepEqual(
        keychain.calls.slice(0, ACCOUNT_COUNT).map(call => call[4]),
        [...GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES]
    );
});

test("the next launch purges the tombstones, clears the Keychain items again, and clears the marker", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const { survivors } = populate(f);
    await beginGatorPrivacyErase(f.plan, fakeKeychain().run);
    const keychain = fakeKeychain({ present: [] });

    await finishGatorPrivacyErase(f.plan, keychain.run);

    assert.equal(existsSync(f.plan.markerPath), false);
    for (const { target } of f.plan.targets) {
        assert.equal(existsSync(target), false, `${path.relative(f.homePath, target)} still exists`);
        assert.equal(
            existsSync(tombstoneOf(target)),
            false,
            `${path.relative(f.homePath, target)} tombstone still exists`
        );
    }
    assert.deepEqual(readdirSync(f.appDataPath), []);
    assert.deepEqual(readdirSync(f.helperPath).sort(), ["handshake.json", "uploads"]);
    assert.deepEqual(readdirSync(path.join(f.helperPath, "uploads")), ["other-app-staging"]);
    assertSurvivors(survivors);
    assert.deepEqual(keychain.verbs(), [
        ...Array(ACCOUNT_COUNT).fill("delete-generic-password"),
        ...Array(ACCOUNT_COUNT).fill("find-generic-password")
    ]);
});

test("a user-data folder Electron recreated for this launch survives the finish; only its tombstone goes", async t => {
    const f = fixture();
    t.after(f.cleanup);
    populate(f);
    await beginGatorPrivacyErase(f.plan, fakeKeychain().run);
    // Electron takes its single-instance lock inside userData before the ready handler runs.
    const lock = writeFile(path.join(f.userDataPath, "SingletonLock"), "this launch");

    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);

    assert.equal(readFileSync(lock, "utf8"), "this launch");
    assert.deepEqual(readdirSync(f.appDataPath), ["gator-server"]);
    assert.equal(existsSync(f.plan.markerPath), false);
});

test("a crash between the renames and the exit is finished at the next launch", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const { erased, survivors } = populate(f);
    // Step one got through the renames, then the Keychain refused the deletions (say, locked).
    await assert.rejects(
        beginGatorPrivacyErase(f.plan, fakeKeychain({ deleteExitCode: 36 }).run),
        isPrivacyEraseFailure("keychain")
    );
    assert.equal(existsSync(f.plan.markerPath), true, "the marker outlives the failure");
    for (const file of erased) assert.equal(existsSync(file), false);
    assert.equal(readFileSync(path.join(tombstoneOf(f.userDataPath), "config.db"), "utf8"), "private");
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), true);

    const keychain = fakeKeychain();
    await finishGatorPrivacyErase(f.plan, keychain.run);

    assert.equal(existsSync(f.plan.markerPath), false);
    assert.equal(existsSync(tombstoneOf(f.userDataPath)), false);
    assert.equal(keychain.items.size, 0);
    assertSurvivors(survivors);
});

test("a target the quitting app could not rename is still erased at the next launch", async t => {
    const f = fixture();
    const cachesParent = path.dirname(f.cachesPath);
    t.after(() => {
        chmodSync(cachesParent, 0o700);
        f.cleanup();
    });
    const { survivors } = populate(f);
    chmodSync(cachesParent, 0o500);

    await assert.rejects(beginGatorPrivacyErase(f.plan, fakeKeychain().run), isPrivacyEraseFailure("filesystem"));
    assert.equal(existsSync(f.plan.markerPath), true, "the marker is written before the renames");
    assert.equal(existsSync(path.join(f.cachesPath, "Cache", "entry")), true, "the one refused rename is left as is");
    assert.equal(existsSync(f.userDataPath), false, "the other targets were still renamed");
    assert.equal(existsSync(path.join(f.helperPath, LEGACY_ICON)), false);

    chmodSync(cachesParent, 0o700);
    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);

    assert.equal(existsSync(f.cachesPath), false);
    assert.equal(existsSync(tombstoneOf(f.cachesPath)), false);
    assert.equal(existsSync(f.plan.markerPath), false);
    assertSurvivors(survivors);
});

test("a failed finish keeps the marker, so a later launch tries again", async t => {
    const f = fixture();
    t.after(f.cleanup);
    populate(f);
    await beginGatorPrivacyErase(f.plan, fakeKeychain().run);

    await assert.rejects(
        finishGatorPrivacyErase(f.plan, fakeKeychain({ deleteExitCode: 36 }).run),
        isPrivacyEraseFailure("keychain")
    );
    assert.equal(existsSync(f.plan.markerPath), true);
    assert.equal(existsSync(tombstoneOf(f.userDataPath)), false, "the tombstones purged before the failure stay gone");

    await finishGatorPrivacyErase(f.plan, fakeKeychain().run);
    assert.equal(existsSync(f.plan.markerPath), false);
});

test("a symbolic link at or inside a target is removed as a link; what it points to is never touched", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const elsewhere = path.join(f.outside, "elsewhere");
    writeFile(path.join(elsewhere, "canary"), "outside");
    mkdirSync(path.dirname(f.cachesPath), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, f.cachesPath, "dir");
    symlinkSync(elsewhere, path.join(f.userDataPath, "escape"), "dir");
    symlinkSync(path.join(elsewhere, "canary"), path.join(f.userDataPath, "escape-file"), "file");

    await beginGatorPrivacyErase(f.plan, fakeKeychain().run);
    assert.equal(lstatSync(tombstoneOf(f.cachesPath)).isSymbolicLink(), true, "the link itself was renamed");
    assert.equal(lstatSync(path.join(tombstoneOf(f.userDataPath), "escape")).isSymbolicLink(), true);

    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);
    assert.equal(existsSync(f.cachesPath), false);
    assert.equal(existsSync(tombstoneOf(f.cachesPath)), false);
    assert.equal(existsSync(tombstoneOf(f.userDataPath)), false);
    assert.deepEqual(readdirSync(elsewhere), ["canary"]);
    assert.equal(readFileSync(path.join(elsewhere, "canary"), "utf8"), "outside");
});

test("missing targets are fine, including one whose parent is a plain file", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const oddity = writeFile(path.join(f.homePath, "Library", "WebKit"), "not a folder");
    await beginGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);
    assert.equal(existsSync(f.plan.markerPath), true);
    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);
    assert.deepEqual(readdirSync(f.appDataPath), []);
    assert.equal(existsSync(f.logsPath), false);
    assert.equal(existsSync(f.helperPath), false, "the shared helper folder is never created");
    assert.equal(readFileSync(oddity, "utf8"), "not a folder");
});

test("the startup check is only whether the marker exists", async t => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), false);

    // Any marker counts, including one the first eraser wrote, and the finish clears it.
    writeFileSync(f.plan.markerPath, '{"version":1,"legacyStaging":[]}\n', { mode: 0o600 });
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), true);
    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), false);

    mkdirSync(f.plan.markerPath);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), true);
    await finishGatorPrivacyErase(f.plan, fakeKeychain({ present: [] }).run);
    assert.equal(existsSync(f.plan.markerPath), false);

    // A relocated Application Support folder without a marker is an ordinary launch, not a pending erase.
    const relocated = path.join(f.root, "relocated-app-data");
    renameSync(f.appDataPath, relocated);
    symlinkSync(relocated, f.appDataPath);
    assert.equal(await hasPrivacyEraseMarkerCandidate(f.plan), false);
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

test("an erase begins only after a strict daemon stop, and a pending erase is finished before any daemon starts", () => {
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

    // The shell asks for the strict stop and waits for it before it begins (marks and renames) the erase.
    const eraseFunction = mainFunction("performNativeConfirmedPrivacyErase");
    const erase = eraseFunction.body.getText();
    const strictStop = erase.indexOf("await requestStrictBackendShutdown(");
    assert.ok(strictStop >= 0, "the erase asks for the strict daemon stop");
    const begin = erase.indexOf("await beginGatorPrivacyErase(");
    assert.ok(begin > strictStop, "the erase begins only after it");
    assert.ok(erase.indexOf("app.exit(0);") > begin, "the app exits once the erase has begun");
    // A failed stop reaches the erase's own top-level catch; no inner try or wrapper function can swallow it.
    const strictStopAwaits = descendantsOf(eraseFunction).filter(
        node => ts.isAwaitExpression(node) && isCallTo(node.expression, "requestStrictBackendShutdown")
    );
    assert.equal(strictStopAwaits.length, 1, "the erase awaits one strict stop");
    const strictStopAwait = strictStopAwaits[0];
    const guardsStrictStop = node => ts.isTryStatement(node) && isInside(node.tryBlock, strictStopAwait);
    let nearestTry = strictStopAwait.parent;
    while (nearestTry !== eraseFunction && !guardsStrictStop(nearestTry)) {
        assert.ok(
            !ts.isFunctionLike(nearestTry),
            "the erase awaits the strict stop itself, not inside another function"
        );
        nearestTry = nearestTry.parent;
    }
    assert.ok(nearestTry.parent === eraseFunction.body, "the strict stop runs in the erase's own top-level try");
    // The begin sits in that same try, so a failed stop skips it, and that try's catch rethrows the failure.
    const beginAwaits = descendantsOf(eraseFunction).filter(
        node => ts.isAwaitExpression(node) && isCallTo(node.expression, "beginGatorPrivacyErase")
    );
    assert.equal(beginAwaits.length, 1, "the erase begins once");
    assert.ok(isInside(nearestTry.tryBlock, beginAwaits[0]), "the begin runs in the same try as the strict stop");
    const lastCatchStatement = nearestTry.catchClause?.block.statements.at(-1);
    assert.ok(
        lastCatchStatement !== undefined && ts.isThrowStatement(lastCatchStatement),
        "that try's catch ends in a throw, so a failed stop also fails the erase"
    );
    // No crashed daemon is respawned before the erase begins: the erase sets isQuitting first, and the
    // strict stop ends the old daemon's authority before it asks that daemon to stop.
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
            isCallTo(node, "createDaemonPrivacyEraseShutdownResult") && node.arguments[1]?.getText() === '"complete"'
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

    // At launch a pending erase is finished, never begun, before any daemon starts.
    const startCalls = mainNodes.filter(node => isCallTo(node, "startBackend"));
    assert.equal(startCalls.length, 1, "the first daemon starts in one place");
    // Only startBackend and the crash-respawn timer, which stays shut while quitting, fork a daemon.
    // A use by name (say, as a callback) counts too.
    const forkUses = mainNodes.filter(
        node => ts.isIdentifier(node) && node.text === "forkBackend" && !ts.isFunctionDeclaration(node.parent)
    );
    assert.equal(forkUses.length, 2, "main.ts forks a daemon in two places only");
    for (const name of ["startBackend", "onUnexpectedExit"]) {
        assert.ok(
            forkUses.some(use => isInside(mainFunction(name), use)),
            `${name} forks a daemon`
        );
    }
    const readyHandlers = mainNodes.filter(
        node => ts.isCallExpression(node) && node.expression.getText() === "app.whenReady().then"
    );
    assert.equal(readyHandlers.length, 1);
    const readyHandler = readyHandlers[0].arguments[0];
    assert.ok(isInside(readyHandler, startCalls[0]), "the daemon starts from the app's ready handler");
    const ready = readyHandler.getText();
    const fenceCheck = ready.indexOf("if (await privacyEraseFencesStartup()) return;");
    assert.ok(fenceCheck >= 0, "a pending erase is finished at launch");
    assert.ok(ready.indexOf("startBackend()") > fenceCheck, "the daemon starts only after that check");
    const fenceFunction = mainFunction("privacyEraseFencesStartup").getText();
    assert.ok(
        fenceFunction.indexOf("hasPrivacyEraseMarkerCandidate(plan)") <
            fenceFunction.indexOf("await finishGatorPrivacyErase(plan)"),
        "the marker check comes before the finish"
    );
    assert.doesNotMatch(fenceFunction, /beginGatorPrivacyErase/u, "launch never begins an erase");
    assert.equal(
        mainNodes.filter(node => isCallTo(node, "beginGatorPrivacyErase")).length,
        1,
        "only the confirmed erase begins one"
    );
});

test("the erase-all-local-data channel keeps the contract's result shape", () => {
    const mainNodes = descendantsOf(parseTypeScriptSource("../src/main.ts"));
    const handlers = mainNodes.filter(
        node => ts.isPropertyAssignment(node) && node.name.getText() === '"erase-all-local-data"'
    );
    assert.equal(handlers.length, 1, "main.ts declares the shell handler once");
    const handler = handlers[0];
    assert.match(handler.getText(), /performNativeConfirmedPrivacyErase\(authority\)/u);
    const returns = descendantsOf(handler).filter(node => ts.isReturnStatement(node));
    assert.ok(returns.length > 0);
    for (const statement of returns) assert.equal(statement.expression?.getText(), "{ success: true }");
    assert.match(shellContractSource, /export type AdminShellEraseLocalDataResult = Readonly<\{ success: true \}>;/u);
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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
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

// Only this transpiled fixture module replaces disk discovery. Production has no test switch,
// and every fake volume result is pinned to a fixture parent plus its current device number.
const privateApiFilesystemJavaScript = `
const volumes = new Map();
export function registerPrivateApiFixtureVolume(parentPath, dev, volumeUuid) {
    volumes.set(parentPath, { dev, volumeUuid });
}
export function createPrivateApiVolumeResolver() {
    return (parentPath, dev) => {
        const volume = volumes.get(parentPath);
        return volume?.dev === dev ? volume.volumeUuid : undefined;
    };
}
`;
const privateApiFilesystemModuleUrl = `data:text/javascript;base64,${Buffer.from(privateApiFilesystemJavaScript).toString("base64")}`;
const { registerPrivateApiFixtureVolume } = await import(privateApiFilesystemModuleUrl);

// Exercise the TypeScript helper without loading Electron. The shared-contract import is replaced
// with the actual values read above, while the real minimal-child-environment module stays active.
const source = readFileSync(new URL("../src/privacyErase.ts", import.meta.url), "utf8");
const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const javaScript = transpiled
    .replace(
        /import \{ GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES,.*?\} from "@bluebubbles\/admin-contract";/u,
        `import { PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES, matchesPrivateApiArtifactIdentity, parsePrivateApiOwnershipReceiptJson, serializePrivateApiOwnershipReceipt } from ${JSON.stringify(privateApiOwnershipModuleUrl)};\n` +
            `const GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES = ${JSON.stringify(GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES)};\n` +
            `const GATOR_KEYCHAIN_SERVICE = ${JSON.stringify(GATOR_KEYCHAIN_SERVICE)};`
    )
    .replace(
        'import { minimalChildProcessEnv } from "./childProcessEnv";',
        `import { minimalChildProcessEnv } from ${JSON.stringify(childProcessEnvModuleUrl)};`
    )
    .replace(
        'import { createPrivateApiVolumeResolver } from "../../bbd/src/private-api/privateApiFilesystem";',
        `import { createPrivateApiVolumeResolver } from ${JSON.stringify(privateApiFilesystemModuleUrl)};`
    );
assert.doesNotMatch(
    javaScript,
    /@bluebubbles\/admin-contract|from "\.\/childProcessEnv"|from "\.\.\/\.\.\/bbd\/src\/private-api\/privateApiFilesystem"/u
);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
const {
    PrivacyEraseError,
    buildGatorPrivacyEraseExternalLaunch,
    buildGatorPrivacyErasePlan,
    commitGatorPrivacyErase,
    executeCommittedGatorPrivacyErase,
    hasCommittedGatorPrivacyErase,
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

async function createMessagesPrivateApiReceipt(
    f,
    {
        includeHandshake,
        mismatchSocket,
        volumeUuid,
        resolvedVolumeUuid = volumeUuid,
        changedReceiptDevice = false
    }
) {
    const container = path.join(f.homePath, "Library", "Containers", "com.apple.MobileSMS", "Data");
    const helper = path.join(container, "Library", "Application Support", "bluebubbles-helper");
    const socketPath = path.join(container, "bb-pa.sock");
    const handshakePath = path.join(helper, "handshake.json");
    mkdirSync(helper, { recursive: true, mode: 0o700 });

    const server = createServer();
    await new Promise((resolve, reject) => {
        const onError = error => reject(error);
        server.once("error", onError);
        server.listen(socketPath, () => {
            server.off("error", onError);
            resolve();
        });
    });
    chmodSync(socketPath, 0o600);

    const receiptedIdentity = target => {
        const actual = privateApiArtifactIdentity(target);
        if (volumeUuid !== undefined) {
            registerPrivateApiFixtureVolume(path.dirname(target), BigInt(actual.dev), resolvedVolumeUuid);
        }
        return {
            ...actual,
            ...(changedReceiptDevice ? { dev: (BigInt(actual.dev) + 1n).toString(10) } : {}),
            ...(volumeUuid === undefined ? {} : { volumeUuid })
        };
    };
    let socket = receiptedIdentity(socketPath);
    if (mismatchSocket) {
        socket = { ...socket, ino: (BigInt(socket.ino) + 1n).toString(10) };
    }
    let handshake = null;
    if (includeHandshake) {
        const contents = Buffer.from('{"retiredPrivateApiFixture":true}\n', "utf8");
        writeFileSync(handshakePath, contents, { mode: 0o600 });
        handshake = {
            ...receiptedIdentity(handshakePath),
            sha256: createHash("sha256").update(contents).digest("hex")
        };
    }

    const receiptDirectory = path.join(f.userDataPath, "private-api-ownership");
    mkdirSync(receiptDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(
        path.join(receiptDirectory, "messages.json"),
        serializePrivateApiOwnershipReceipt({
            version: volumeUuid === undefined ? 1 : 2,
            role: "messages",
            socket,
            handshake
        }),
        { mode: 0o600 }
    );
    return { server, socketPath, handshakePath };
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

test("an exact Private API receipt removes only its matching shared artifacts", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const artifacts = await createMessagesPrivateApiReceipt(f, {
        includeHandshake: true,
        mismatchSocket: false
    });
    try {
        const snapshot = await preflightGatorPrivacyErase(f.plan);
        await commitGatorPrivacyErase(f.plan, snapshot);
        await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner());

        assert.equal(existsSync(artifacts.socketPath), false);
        assert.equal(existsSync(artifacts.handshakePath), false);
        assert.equal(existsSync(f.plan.markerPath), false);
    } finally {
        await closeServer(artifacts.server);
    }
});

test("a v2 Private API receipt removes exact artifacts after the device number changes", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const artifacts = await createMessagesPrivateApiReceipt(f, {
        includeHandshake: true,
        mismatchSocket: false,
        volumeUuid: "11111111-2222-3333-4444-555555555555",
        changedReceiptDevice: true
    });
    try {
        const snapshot = await preflightGatorPrivacyErase(f.plan);
        await commitGatorPrivacyErase(f.plan, snapshot);
        await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner());

        assert.equal(existsSync(artifacts.socketPath), false);
        assert.equal(existsSync(artifacts.handshakePath), false);
        assert.equal(existsSync(f.plan.markerPath), false);
    } finally {
        await closeServer(artifacts.server);
    }
});

test("a v2 Private API receipt preserves artifacts on a different volume", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const artifacts = await createMessagesPrivateApiReceipt(f, {
        includeHandshake: true,
        mismatchSocket: false,
        volumeUuid: "11111111-2222-3333-4444-555555555555",
        resolvedVolumeUuid: "99999999-2222-3333-4444-555555555555"
    });
    try {
        const snapshot = await preflightGatorPrivacyErase(f.plan);
        await commitGatorPrivacyErase(f.plan, snapshot);
        await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner());

        assert.equal(existsSync(artifacts.socketPath), true);
        assert.equal(existsSync(artifacts.handshakePath), true);
        assert.equal(existsSync(f.plan.markerPath), false);
    } finally {
        await closeServer(artifacts.server);
    }
});

test("a mismatched Private API receipt preserves the shared artifact", async t => {
    const f = fixture();
    t.after(f.cleanup);
    const artifacts = await createMessagesPrivateApiReceipt(f, {
        includeHandshake: false,
        mismatchSocket: true
    });
    try {
        const snapshot = await preflightGatorPrivacyErase(f.plan);
        await commitGatorPrivacyErase(f.plan, snapshot);
        await executeCommittedGatorPrivacyErase(f.plan, successfulSecurityRunner());

        assert.equal(existsSync(artifacts.socketPath), true);
        assert.equal(existsSync(f.plan.markerPath), false);
    } finally {
        await closeServer(artifacts.server);
    }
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

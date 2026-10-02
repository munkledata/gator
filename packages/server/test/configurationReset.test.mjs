import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

// Exercise the TypeScript helper without loading Electron or changing this CommonJS package's type.
const source = readFileSync(new URL("../src/configurationReset.ts", import.meta.url), "utf8");
const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const javaScript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
const { CONFIGURATION_RESET_FILES, ConfigurationResetError, deleteConfigurationState, performConfigurationReset } =
    await import(moduleUrl);

function fixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-configuration-reset-test-"));
    const userDataPath = path.join(root, "user-data");
    mkdirSync(userDataPath, { mode: 0o700 });
    return {
        root,
        userDataPath,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function seedConfiguration(userDataPath) {
    for (const name of CONFIGURATION_RESET_FILES) {
        writeFileSync(path.join(userDataPath, name), `private-${name}`, { mode: 0o600 });
    }
}

function errno(code, privateMessage = "private filesystem detail") {
    return Object.assign(new Error(privateMessage), { code });
}

function assertFixedFailure(error, stage, privateValues = []) {
    assert.ok(error instanceof ConfigurationResetError);
    assert.equal(error.code, "CONFIGURATION_RESET_FAILED");
    assert.equal(error.stage, stage);
    assert.equal(error.message, new ConfigurationResetError(stage).message);
    for (const value of privateValues) assert.equal(error.message.includes(value), false);
    return true;
}

class FakeBackend extends EventEmitter {
    pid = 4242;
    killCalls = 0;
    killResult = true;
    onKill = null;

    kill() {
        this.killCalls += 1;
        this.onKill?.();
        return this.killResult;
    }

    emitExit(code = 0) {
        this.pid = undefined;
        this.emit("exit", code);
    }
}

test("configuration reset owns one exact four-file allowlist", () => {
    assert.deepEqual(
        new Set(CONFIGURATION_RESET_FILES),
        new Set(["config.db", "config.db-wal", "config.db-shm", "cursor.json"])
    );
    assert.equal(CONFIGURATION_RESET_FILES.length, 4);
    assert.equal(CONFIGURATION_RESET_FILES.at(-1), "config.db", "the primary database is the commit point");
});

test("successful deletion removes only the exact configuration files", t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    writeFileSync(path.join(f.userDataPath, "secrets.db"), "retain-key-envelopes", { mode: 0o600 });
    writeFileSync(path.join(f.userDataPath, "config.db.backup"), "retain-backup", { mode: 0o600 });
    mkdirSync(path.join(f.userDataPath, "logs"));

    deleteConfigurationState(f.userDataPath);

    for (const name of CONFIGURATION_RESET_FILES) {
        assert.equal(existsSync(path.join(f.userDataPath, name)), false, `${name} was removed`);
    }
    assert.equal(readFileSync(path.join(f.userDataPath, "secrets.db"), "utf8"), "retain-key-envelopes");
    assert.equal(readFileSync(path.join(f.userDataPath, "config.db.backup"), "utf8"), "retain-backup");
    assert.equal(existsSync(path.join(f.userDataPath, "logs")), true);
});

test("missing exact files, including an unlink race, are the only ignored filesystem condition", t => {
    const f = fixture();
    t.after(f.cleanup);
    writeFileSync(path.join(f.userDataPath, "cursor.json"), "cursor", { mode: 0o600 });
    writeFileSync(path.join(f.userDataPath, "config.db"), "database", { mode: 0o600 });
    const fileSystem = {
        lstatSync,
        unlinkSync(target) {
            unlinkSync(target);
            if (path.basename(target) === "cursor.json") throw errno("ENOENT");
        }
    };

    deleteConfigurationState(f.userDataPath, fileSystem);

    assert.equal(existsSync(path.join(f.userDataPath, "cursor.json")), false);
    assert.equal(existsSync(path.join(f.userDataPath, "config.db")), false);
});

test("a symlink target is rejected before any peer is deleted and its referent is untouched", t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const referent = path.join(f.root, "outside-canary.txt");
    writeFileSync(referent, "outside-canary", { mode: 0o600 });
    unlinkSync(path.join(f.userDataPath, "config.db-shm"));
    symlinkSync(referent, path.join(f.userDataPath, "config.db-shm"));

    assert.throws(
        () => deleteConfigurationState(f.userDataPath),
        error => assertFixedFailure(error, "delete", [f.root, referent, "outside-canary"])
    );

    assert.equal(readFileSync(referent, "utf8"), "outside-canary");
    assert.equal(lstatSync(path.join(f.userDataPath, "config.db-shm")).isSymbolicLink(), true);
    for (const name of ["config.db-wal", "cursor.json", "config.db"]) {
        assert.equal(existsSync(path.join(f.userDataPath, name)), true, `${name} was preserved`);
    }
});

test("a hard-linked target is rejected before any peer is deleted", t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const referent = path.join(f.root, "outside-hardlink-canary.txt");
    writeFileSync(referent, "outside-hardlink-canary", { mode: 0o600 });
    unlinkSync(path.join(f.userDataPath, "config.db-shm"));
    linkSync(referent, path.join(f.userDataPath, "config.db-shm"));

    assert.throws(
        () => deleteConfigurationState(f.userDataPath),
        error => assertFixedFailure(error, "delete", [f.root, referent, "outside-hardlink-canary"])
    );

    assert.equal(readFileSync(referent, "utf8"), "outside-hardlink-canary");
    assert.equal(lstatSync(referent).nlink, 2);
    for (const name of ["config.db-wal", "cursor.json", "config.db"]) {
        assert.equal(existsSync(path.join(f.userDataPath, name)), true, `${name} was preserved`);
    }
});

test("a non-regular target is rejected before any peer is deleted", t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    rmSync(path.join(f.userDataPath, "cursor.json"));
    mkdirSync(path.join(f.userDataPath, "cursor.json"));

    assert.throws(
        () => deleteConfigurationState(f.userDataPath),
        error => assertFixedFailure(error, "delete", [f.root, "cursor.json"])
    );

    assert.equal(lstatSync(path.join(f.userDataPath, "cursor.json")).isDirectory(), true);
    for (const name of ["config.db-wal", "config.db-shm", "config.db"]) {
        assert.equal(existsSync(path.join(f.userDataPath, name)), true, `${name} was preserved`);
    }
});

test("a symlinked user-data root is rejected without touching its target", t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const linkedRoot = path.join(f.root, "linked-user-data");
    symlinkSync(f.userDataPath, linkedRoot, "dir");

    assert.throws(
        () => deleteConfigurationState(linkedRoot),
        error => assertFixedFailure(error, "delete", [f.root, linkedRoot])
    );
    for (const name of CONFIGURATION_RESET_FILES) {
        assert.equal(existsSync(path.join(f.userDataPath, name)), true, `${name} was preserved`);
    }
});

test("a changed user-data directory identity cannot masquerade as four harmless missing files", t => {
    const f = fixture();
    t.after(f.cleanup);
    const rootStats = lstatSync(f.userDataPath);
    let rootReads = 0;
    const fileSystem = {
        lstatSync(target) {
            if (target === f.userDataPath) {
                rootReads += 1;
                if (rootReads > 1) {
                    return {
                        ...rootStats,
                        dev: rootStats.dev,
                        ino: rootStats.ino + 1,
                        isDirectory: () => true,
                        isFile: () => false,
                        isSymbolicLink: () => false
                    };
                }
            }
            return lstatSync(target);
        },
        unlinkSync
    };

    assert.throws(
        () => deleteConfigurationState(f.userDataPath, fileSystem),
        error => assertFixedFailure(error, "delete", [f.root])
    );
});

test("permission and I/O failures are fixed, path-free failures rather than false success", t => {
    for (const [stage, code] of [
        ["lstat", "EIO"],
        ["unlink", "EACCES"]
    ]) {
        const f = fixture();
        t.after(f.cleanup);
        seedConfiguration(f.userDataPath);
        const privateCanary = `${f.root}/PRIVATE_RESET_FAILURE_CANARY`;
        const fileSystem = {
            lstatSync(target) {
                if (stage === "lstat" && path.basename(target) === "config.db-shm") {
                    throw errno(code, privateCanary);
                }
                return lstatSync(target);
            },
            unlinkSync(target) {
                if (stage === "unlink" && path.basename(target) === CONFIGURATION_RESET_FILES[0]) {
                    throw errno(code, privateCanary);
                }
                unlinkSync(target);
            }
        };

        assert.throws(
            () => deleteConfigurationState(f.userDataPath, fileSystem),
            error => assertFixedFailure(error, "delete", [f.root, privateCanary, "config.db-shm"])
        );
        for (const name of CONFIGURATION_RESET_FILES) {
            assert.equal(existsSync(path.join(f.userDataPath, name)), true, `${stage}/${code} preserved ${name}`);
        }
    }
});

test("orchestration waits for the backend exit before deleting and relaunching", async t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const backend = new FakeBackend();
    const order = [];
    backend.onKill = () => order.push("kill");
    const fileSystem = {
        lstatSync(target) {
            order.push(`lstat:${path.basename(target)}`);
            return lstatSync(target);
        },
        unlinkSync(target) {
            order.push(`unlink:${path.basename(target)}`);
            unlinkSync(target);
        }
    };
    const pending = performConfigurationReset({
        backend,
        userDataPath: f.userDataPath,
        fileSystem,
        relaunch: () => order.push("relaunch"),
        timeoutMs: 100
    });

    await Promise.resolve();
    assert.deepEqual(order, ["kill"], "no filesystem call starts while the child is alive");
    backend.emitExit();
    await pending;

    assert.equal(order[0], "kill");
    assert.ok(order.findIndex(item => item.startsWith("lstat:")) > 0);
    assert.ok(order.findIndex(item => item.startsWith("unlink:")) > order.findIndex(item => item.startsWith("lstat:")));
    assert.equal(order.at(-1), "relaunch");
    assert.equal(backend.listenerCount("exit"), 0);
});

test("kill refusal fails before filesystem access or relaunch", async t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const backend = new FakeBackend();
    backend.killResult = false;
    let relaunched = false;

    await assert.rejects(
        performConfigurationReset({
            backend,
            userDataPath: f.userDataPath,
            relaunch: () => {
                relaunched = true;
            },
            timeoutMs: 20
        }),
        error => assertFixedFailure(error, "stop", [f.root])
    );

    assert.equal(backend.killCalls, 1);
    assert.equal(backend.listenerCount("exit"), 0);
    assert.equal(relaunched, false);
    for (const name of CONFIGURATION_RESET_FILES) assert.equal(existsSync(path.join(f.userDataPath, name)), true);
});

test("backend exit timeout is bounded and cannot delete or relaunch", async t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const backend = new FakeBackend();
    let relaunched = false;
    const started = Date.now();

    await assert.rejects(
        performConfigurationReset({
            backend,
            userDataPath: f.userDataPath,
            relaunch: () => {
                relaunched = true;
            },
            timeoutMs: 15
        }),
        error => assertFixedFailure(error, "stop", [f.root])
    );

    assert.ok(Date.now() - started < 1_000, "the timeout stays bounded");
    assert.equal(backend.listenerCount("exit"), 0);
    assert.equal(relaunched, false);
    for (const name of CONFIGURATION_RESET_FILES) assert.equal(existsSync(path.join(f.userDataPath, name)), true);
});

test("a delete failure after child exit never relaunches or reports success", async t => {
    const f = fixture();
    t.after(f.cleanup);
    seedConfiguration(f.userDataPath);
    const backend = new FakeBackend();
    backend.onKill = () => queueMicrotask(() => backend.emitExit());
    const privateCanary = `${f.root}/PRIVATE_DELETE_FAILURE_CANARY`;
    let relaunched = false;

    await assert.rejects(
        performConfigurationReset({
            backend,
            userDataPath: f.userDataPath,
            relaunch: () => {
                relaunched = true;
            },
            fileSystem: {
                lstatSync,
                unlinkSync() {
                    throw errno("EPERM", privateCanary);
                }
            }
        }),
        error => assertFixedFailure(error, "delete", [f.root, privateCanary])
    );

    assert.equal(relaunched, false);
    for (const name of CONFIGURATION_RESET_FILES) assert.equal(existsSync(path.join(f.userDataPath, name)), true);
});

test("an unexpected relaunch exception is also replaced by a fixed path-free failure", async t => {
    const f = fixture();
    t.after(f.cleanup);
    await assert.rejects(
        performConfigurationReset({
            backend: null,
            userDataPath: f.userDataPath,
            relaunch() {
                throw new Error(`${f.root}/PRIVATE_RELAUNCH_CANARY`);
            }
        }),
        error => assertFixedFailure(error, "restart", [f.root, "PRIVATE_RELAUNCH_CANARY"])
    );
});

test("Electron reset wiring delegates to the verified helper while ordinary restart stays unchanged", () => {
    const mainFile = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const configurationImports = [];
    const resetHandlers = [];
    const visit = node => {
        if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === "./configurationReset") {
            const bindings = node.importClause?.namedBindings;
            assert.ok(bindings && ts.isNamedImports(bindings), "configuration reset uses named imports");
            configurationImports.push(...bindings.elements.map(element => element.name.text));
        }
        if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === "reset-app") {
            resetHandlers.push(node.initializer);
        }
        ts.forEachChild(node, visit);
    };
    visit(mainFile);
    assert.deepEqual(configurationImports, [
        "ConfigurationResetError",
        "performConfigurationReset",
        "waitForBackendExitForConfigurationReset"
    ]);
    assert.equal(resetHandlers.length, 1, "reset handler must have one definition");
    const handler = resetHandlers[0].getText(mainFile);

    assert.match(handler, /isQuitting = true;/);
    assert.match(handler, /await performConfigurationReset\(\{/);
    assert.match(handler, /backend,\s*userDataPath: app\.getPath\("userData"\),\s*relaunch/s);
    assert.doesNotMatch(handler, /unlinkSync|CONFIGURATION_RESET_FILES|catch\s*\{\s*\/\* noop/);
    assert.ok(handler.indexOf("await performConfigurationReset") < handler.indexOf("return { success: true }"));
    assert.match(handler, /error instanceof ConfigurationResetError/);
    assert.match(handler, /dialog\.showErrorBox\("Gator configuration was not reset", failure\.message\)/);
    assert.match(handler, /throw failure;/);

    assert.match(mainSource, /"restart-via-terminal": restartInTerminal,/);
    assert.match(mainSource, /"hot-restart": relaunch,/);
    assert.match(mainSource, /"full-restart": relaunch,/);
});

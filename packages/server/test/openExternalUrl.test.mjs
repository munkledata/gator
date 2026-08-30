import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const helperSource = readFileSync(new URL("../src/openExternalUrl.ts", import.meta.url), "utf8");
const helperJavaScript = ts.transpileModule(helperSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const helperUrl = `data:text/javascript;base64,${Buffer.from(helperJavaScript).toString("base64")}`;
const helper = await import(helperUrl);

test("canonical opening stays pending and reports exact success only after the opener resolves", async () => {
    let release;
    const openerGate = new Promise(resolve => {
        release = resolve;
    });
    const opened = [];
    let settled = false;
    const resultPromise = helper.openExternalUrl(
        " HTTPS://EXAMPLE.COM:443/a/../oauth?continue=hello world#step ",
        async url => {
            opened.push(url);
            await openerGate;
        }
    );
    void resultPromise.then(() => {
        settled = true;
    });

    await Promise.resolve();
    assert.deepEqual(opened, ["https://example.com/oauth?continue=hello%20world#step"]);
    assert.equal(settled, false, "success must not precede host-opener settlement");

    release();
    assert.deepEqual(await resultPromise, { success: true });
    assert.equal(settled, true);
});

test("only bounded credential-free absolute http(s) URLs reach the opener", async () => {
    const opened = [];
    const opener = async url => {
        opened.push(url);
    };
    const invalidResult = {
        success: false,
        message: "Only a bounded credential-free http(s) URL may be opened"
    };
    const oversized = `https://example.test/${"a".repeat(helper.MAX_EXTERNAL_URL_BYTES)}`;
    const canonicalExpansion = `https://example.test/${"é".repeat(500)}`;
    const hostileInput = { toString: () => "https://must-not-open.example/" };

    for (const input of [
        undefined,
        null,
        hostileInput,
        "relative/path",
        "file:///Users/private/oauth.json",
        "javascript:alert(1)",
        "gator://oauth",
        "https://user@example.test/",
        "https://user:FCM_URL_PASSWORD_CANARY@example.test/",
        oversized,
        canonicalExpansion
    ]) {
        assert.deepEqual(await helper.openExternalUrl(input, opener), invalidResult);
    }
    assert.deepEqual(opened, []);

    const prefix = "https://example.test/";
    const boundaryUrl = `${prefix}${"a".repeat(helper.MAX_EXTERNAL_URL_BYTES - Buffer.byteLength(prefix))}`;
    assert.equal(Buffer.byteLength(boundaryUrl), helper.MAX_EXTERNAL_URL_BYTES);
    assert.deepEqual(await helper.openExternalUrl(boundaryUrl, opener), { success: true });
    assert.deepEqual(opened, [boundaryUrl]);
});

test("opener rejection returns one fixed result without reflecting hostile details", async () => {
    const canary = "FCM_SHELL_OPEN_CANARY /Users/private/oauth.json client_secret";
    const hostileReason = new Proxy(
        { canary },
        {
            get() {
                throw new Error(canary);
            }
        }
    );
    const expected = { success: false, message: "The URL could not be opened" };

    const rejected = await helper.openExternalUrl("https://example.test/oauth", async () => {
        throw hostileReason;
    });
    assert.deepEqual(rejected, expected);
    assert.doesNotMatch(JSON.stringify(rejected), /FCM_SHELL_OPEN_CANARY|private|client_secret/);

    const thrown = await helper.openExternalUrl("https://example.test/oauth", () => {
        throw new Error(canary);
    });
    assert.deepEqual(thrown, expected);
});

test("Electron shell wiring returns the helper promise instead of acknowledging fire-and-forget", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const mainFile = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const imports = [];
    const openExternalHandlers = [];
    const shellIpcHandlers = [];
    const visit = node => {
        if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === "./openExternalUrl") {
            const bindings = node.importClause?.namedBindings;
            assert.ok(bindings && ts.isNamedImports(bindings), "URL opener uses a named import");
            imports.push(...bindings.elements.map(element => element.name.text));
        }
        if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === "open-external") {
            openExternalHandlers.push(node.initializer);
        }
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(mainFile) === "ipcMain.handle" &&
            node.arguments[0]?.getText(mainFile) === "RENDERER_BRIDGE_CHANNELS.shell"
        ) {
            shellIpcHandlers.push(node.arguments[1]);
        }
        ts.forEachChild(node, visit);
    };
    visit(mainFile);
    assert.deepEqual(imports, ["openExternalUrl"]);
    assert.equal(openExternalHandlers.length, 1, "open-external handler must have one definition");
    const handlerSource = openExternalHandlers[0].getText(mainFile);
    assert.match(handlerSource, /data => openExternalUrl\(data, url => shell\.openExternal\(url\)\)/);
    assert.doesNotMatch(handlerSource, /void\s+shell\.openExternal|success\s*:\s*true|catch\s*\(/);

    assert.equal(shellIpcHandlers.length, 1, "shell IPC handler must have one definition");
    const returnStatements = [];
    const collectReturns = node => {
        if (ts.isReturnStatement(node)) returnStatements.push(node);
        ts.forEachChild(node, collectReturns);
    };
    collectReturns(shellIpcHandlers[0]);
    assert.equal(returnStatements.length, 1, "shell IPC must return exactly one dispatched result");
    const dispatched = returnStatements[0].expression;
    assert.ok(dispatched && ts.isCallExpression(dispatched));
    assert.equal(dispatched.expression.getText(mainFile), "invokeShellHandler");
    assert.deepEqual(
        dispatched.arguments.map(argument => argument.getText(mainFile)),
        [
            "handlers",
            "request.channel",
            "request.data as AdminShellInputByChannel[typeof request.channel]",
            "privacyEraseAuthority"
        ]
    );
});

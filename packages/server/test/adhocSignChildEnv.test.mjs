import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { minimalChildProcessEnv: minimalScriptChildEnv } = require("../scripts/child-process-env.js");
const { codesign, resolveSignId } = require("../scripts/adhoc-sign.js");
const { proveMessagesHelperContentEquivalent } = require("../scripts/messages-helper-signing-proof.js");

// Exercise the TypeScript implementation without making Node reinterpret this otherwise-CommonJS
// package as ESM (which emits MODULE_TYPELESS_PACKAGE_JSON on every test run).
const runtimeChildEnvSource = readFileSync(new URL("../src/childProcessEnv.ts", import.meta.url), "utf8");
const runtimeChildEnvJavaScript = ts.transpileModule(runtimeChildEnvSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const runtimeChildEnvUrl = `data:text/javascript;base64,${Buffer.from(runtimeChildEnvJavaScript).toString("base64")}`;
const { minimalChildProcessEnv: minimalRuntimeChildEnv } = await import(runtimeChildEnvUrl);

const ordinaryMacEnvironment = {
    HOME: "/Users/example",
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: "/var/folders/example/T/",
    USER: "example",
    LOGNAME: "example",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    LC_CTYPE: "UTF-8",
    __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
    XPC_FLAGS: "0x0",
    XPC_SERVICE_NAME: "application.com.gator.server"
};

const secretCanaries = {
    NODE_OPTIONS: "--require=/tmp/must-not-reach-signing-tool.cjs",
    DYLD_INSERT_LIBRARIES: "/tmp/must-not-reach-signing-tool.dylib",
    AWS_SECRET_ACCESS_KEY: "aws-signing-canary",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/google-signing-canary.json",
    CLOUDFLARE_API_TOKEN: "cloudflare-signing-canary",
    GITHUB_TOKEN: "github-signing-canary",
    GH_TOKEN: "gh-signing-canary",
    SSH_AUTH_SOCK: "/tmp/ssh-agent-signing-canary.sock",
    APPLE_ID: "apple-signing-canary@example.invalid",
    APPLE_APP_SPECIFIC_PASSWORD: "apple-password-signing-canary",
    CSC_LINK: "/tmp/certificate-signing-canary.p12",
    CSC_KEY_PASSWORD: "certificate-password-signing-canary",
    GATOR_SIGN_ID: "identity-is-parent-only",
    BBD_LOCAL_AUTH: "daemon-token-signing-canary",
    BBD_UNRELATED_CANARY: "unreviewed-bbd-signing-canary"
};

function assertMinimalEnvironment(env) {
    assert.deepEqual(env, ordinaryMacEnvironment);
    for (const key of Object.keys(secretCanaries)) assert.equal(env[key], undefined, `${key} leaked`);
}

test("runtime and signing-script allowlists stay aligned and reject credential canaries", () => {
    const source = { ...ordinaryMacEnvironment, ...secretCanaries };
    const scriptEnv = minimalScriptChildEnv(source);
    assertMinimalEnvironment(scriptEnv);
    assert.deepEqual(scriptEnv, minimalRuntimeChildEnv(source));
});

test("signing identity is explicitly injected or ad hoc and is never locally discovered", () => {
    assert.equal(resolveSignId({ env: { ...ordinaryMacEnvironment, ...secretCanaries, GATOR_SIGN_ID: "" } }), "-");
    assert.equal(
        resolveSignId({ env: { GATOR_SIGN_ID: " 0123456789abcdef0123456789abcdef01234567 " } }),
        "0123456789abcdef0123456789abcdef01234567"
    );
    assert.throws(
        () => resolveSignId({ env: { GATOR_SIGN_ID: "Developer ID Application\nINJECTED" } }),
        /invalid character/
    );
});

test("codesign keeps its arguments but receives only the minimal child environment", () => {
    const calls = [];
    const args = ["--verify", "--deep", "--strict", "/tmp/Gator.app"];
    codesign(args, {
        env: { ...ordinaryMacEnvironment, ...secretCanaries },
        run: (file, childArgs, options) => calls.push({ file, childArgs, options })
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "codesign");
    assert.strictEqual(calls[0].childArgs, args);
    assert.equal(calls[0].options.stdio, "inherit");
    assertMinimalEnvironment(calls[0].options.env);
});

test("helper signing proof gives its injected executor only the minimal child environment", () => {
    const calls = [];
    const bytes = Buffer.from("identical inert helper-copy fixture");
    proveMessagesHelperContentEquivalent(bytes, bytes, {
        env: { ...ordinaryMacEnvironment, ...secretCanaries },
        run: (file, args, options) => calls.push({ file, args, options })
    });

    assert.equal(calls.length, 2);
    for (const call of calls) {
        assert.equal(call.file, "/usr/bin/codesign");
        assert.deepEqual(call.args.slice(0, -1), [
            "--force", "--sign", "-", "--identifier", "BlueBubblesHelper",
            "--options", "runtime", "--timestamp=none"
        ]);
        assert.equal(call.options.stdio, "pipe");
        assertMinimalEnvironment(call.options.env);
    }
});

const serverRoot = fileURLToPath(new URL("../", import.meta.url));

function sourceFiles(directory) {
    const files = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...sourceFiles(child));
        else if (entry.isFile() && /\.(?:js|mjs|ts)$/.test(entry.name)) files.push(child);
    }
    return files;
}

function childProcessInventory(file, source = readFileSync(file, "utf8")) {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const directBindings = new Map();
    const namespaces = new Set();
    const variableInitializers = new Map();
    const isChildProcessModule = value => value === "child_process" || value === "node:child_process";

    const requiredChildProcessModule = expression =>
        ts.isCallExpression(expression) &&
        expression.expression.getText(sourceFile) === "require" &&
        isChildProcessModule(expression.arguments[0]?.text);
    const collectBindings = node => {
        if (ts.isImportDeclaration(node) && isChildProcessModule(node.moduleSpecifier.text)) {
            const clause = node.importClause;
            if (clause?.name && !clause.isTypeOnly) namespaces.add(clause.name.text);
            if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
                if (!clause.isTypeOnly) namespaces.add(clause.namedBindings.name.text);
            } else if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
                for (const element of clause.namedBindings.elements) {
                    if (clause.isTypeOnly || element.isTypeOnly) continue;
                    directBindings.set(element.name.text, element.propertyName?.text ?? element.name.text);
                }
            }
        }
        if (ts.isVariableDeclaration(node)) {
            const declaration = node;
            const initializer = declaration.initializer;
            if (initializer && ts.isIdentifier(declaration.name)) {
                variableInitializers.set(declaration.name.text, initializer);
            }
            if (initializer && requiredChildProcessModule(initializer)) {
                if (ts.isIdentifier(declaration.name)) namespaces.add(declaration.name.text);
            } else if (
                initializer &&
                ts.isPropertyAccessExpression(initializer) &&
                requiredChildProcessModule(initializer.expression) &&
                ts.isIdentifier(declaration.name)
            ) {
                directBindings.set(declaration.name.text, initializer.name.text);
            }
            if (initializer && requiredChildProcessModule(initializer) && ts.isObjectBindingPattern(declaration.name)) {
                for (const element of declaration.name.elements) {
                    directBindings.set(
                        element.name.getText(sourceFile),
                        element.propertyName?.getText(sourceFile) ?? element.name.getText(sourceFile)
                    );
                }
            }
        }
        ts.forEachChild(node, collectBindings);
    };
    collectBindings(sourceFile);

    const calls = [];
    const environmentBoundary = node => {
        for (const argument of node.arguments) {
            if (!ts.isObjectLiteralExpression(argument)) continue;
            const env = argument.properties.find(
                property => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "env"
            );
            if (
                env &&
                ts.isPropertyAssignment(env) &&
                ts.isCallExpression(env.initializer) &&
                env.initializer.expression.getText(sourceFile) === "minimalChildProcessEnv"
            ) {
                return "minimal-inline";
            }
        }
        const options = node.arguments.at(-1);
        if (
            options &&
            ts.isPropertyAccessExpression(options) &&
            options.name.text === "options" &&
            ts.isIdentifier(options.expression)
        ) {
            const initializer = variableInitializers.get(options.expression.text);
            if (
                initializer &&
                ts.isCallExpression(initializer) &&
                initializer.expression.getText(sourceFile) === "buildGatorPrivacyEraseExternalLaunch" &&
                initializer.arguments.at(-1)?.getText(sourceFile) === "process.env"
            ) {
                return "minimal-via-privacy-erase-builder";
            }
        }
        return "missing";
    };
    const visit = node => {
        if (ts.isCallExpression(node)) {
            if (ts.isIdentifier(node.expression) && directBindings.has(node.expression.text)) {
                calls.push({
                    method: directBindings.get(node.expression.text),
                    environment: environmentBoundary(node)
                });
            } else if (
                ts.isPropertyAccessExpression(node.expression) &&
                ((ts.isIdentifier(node.expression.expression) && namespaces.has(node.expression.expression.text)) ||
                    requiredChildProcessModule(node.expression.expression))
            ) {
                calls.push({ method: node.expression.name.text, environment: environmentBoundary(node) });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return {
        imports: [
            ...[...directBindings.values()].map(name => String(name)),
            ...[...namespaces].map(name => `namespace:${name}`)
        ].sort(),
        calls: calls
            .map(call => ({ method: String(call.method), environment: call.environment }))
            .sort((left, right) => left.method.localeCompare(right.method)),
        spreadsProcessEnv: /\.\.\.\s*process\.env/.test(source)
    };
}

function assertPrivacyEraseBuilderUsesMinimalEnvironment() {
    const file = path.join(serverRoot, "src/privacyErase.ts");
    const source = readFileSync(file, "utf8");
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let builder = null;
    const visit = node => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === "buildGatorPrivacyEraseExternalLaunch") {
            assert.equal(builder, null, "privacy-erasure launch builder must have one definition");
            builder = node;
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    assert.ok(builder?.body, "privacy-erasure launch builder must remain discoverable");
    assert.equal(builder.parameters.at(-1)?.initializer?.getText(sourceFile), "process.env");

    const returnStatement = builder.body.statements.find(statement => ts.isReturnStatement(statement));
    assert.ok(returnStatement?.expression && ts.isCallExpression(returnStatement.expression));
    assert.equal(returnStatement.expression.expression.getText(sourceFile), "Object.freeze");
    const launchObject = returnStatement.expression.arguments[0];
    assert.ok(launchObject && ts.isObjectLiteralExpression(launchObject));
    const optionsProperty = launchObject.properties.find(
        property => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "options"
    );
    assert.ok(optionsProperty && ts.isPropertyAssignment(optionsProperty));
    assert.ok(ts.isCallExpression(optionsProperty.initializer));
    assert.equal(optionsProperty.initializer.expression.getText(sourceFile), "Object.freeze");
    const optionsObject = optionsProperty.initializer.arguments[0];
    assert.ok(optionsObject && ts.isObjectLiteralExpression(optionsObject));
    const environmentProperty = optionsObject.properties.find(
        property => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "env"
    );
    assert.ok(environmentProperty && ts.isPropertyAssignment(environmentProperty));
    assert.ok(ts.isCallExpression(environmentProperty.initializer));
    assert.equal(environmentProperty.initializer.expression.getText(sourceFile), "Object.freeze");
    const allowlist = environmentProperty.initializer.arguments[0];
    assert.ok(allowlist && ts.isCallExpression(allowlist));
    assert.equal(allowlist.expression.getText(sourceFile), "minimalChildProcessEnv");
    assert.equal(allowlist.arguments[0]?.getText(sourceFile), "environment");
}

test("child-process inventory recognizes nested, namespaced, aliased, and inline calls", () => {
    const fixture = childProcessInventory(
        "inventory-fixture.ts",
        `
        import * as childProcess from "node:child_process";
        const direct = require("child_process").execFileSync;
        function launch() {
            const { spawn: renamedSpawn } = require("node:child_process");
            childProcess.execFile("tool", [], { env: minimalChildProcessEnv() });
            direct("tool", [], { env: minimalChildProcessEnv() });
            renamedSpawn("tool", [], { env: minimalChildProcessEnv() });
            require("child_process").execSync("tool", { env: minimalChildProcessEnv() });
        }
    `
    );

    assert.deepEqual(fixture, {
        imports: ["execFileSync", "namespace:childProcess", "spawn"],
        calls: [
            { method: "execFile", environment: "minimal-inline" },
            { method: "execFileSync", environment: "minimal-inline" },
            { method: "execSync", environment: "minimal-inline" },
            { method: "spawn", environment: "minimal-inline" }
        ],
        spreadsProcessEnv: false
    });
});

test("direct Node child-process inventory cannot grow without an explicit review", () => {
    assertPrivacyEraseBuilderUsesMinimalEnvironment();
    const inventory = [];
    for (const root of [path.join(serverRoot, "src"), path.join(serverRoot, "scripts")]) {
        for (const file of sourceFiles(root)) {
            const result = childProcessInventory(file);
            const relative = path.relative(serverRoot, file).split(path.sep).join("/");
            assert.equal(result.spreadsProcessEnv, false, `${relative} spreads all of process.env`);
            for (const call of result.calls) {
                assert.notEqual(call.environment, "missing", `${relative} ${call.method} lacks a reviewed environment`);
            }
            if (result.imports.length > 0 || result.calls.length > 0) {
                inventory.push({ file: relative, imports: result.imports, calls: result.calls });
            }
        }
    }

    assert.deepEqual(inventory, [
        {
            file: "src/main.ts",
            imports: ["execFile", "execFileSync", "spawn"],
            calls: [
                { method: "execFile", environment: "minimal-inline" },
                { method: "execFile", environment: "minimal-inline" },
                { method: "execFileSync", environment: "minimal-inline" },
                { method: "execFileSync", environment: "minimal-inline" },
                { method: "spawn", environment: "minimal-via-privacy-erase-builder" }
            ]
        },
        {
            file: "src/privacyErase.ts",
            imports: ["spawn"],
            calls: [{ method: "spawn", environment: "minimal-inline" }]
        },
        { file: "scripts/adhoc-sign.js", imports: ["execFileSync", "spawnSync"], calls: [] },
        { file: "scripts/build-metadata.js", imports: ["execFileSync"], calls: [] },
        { file: "scripts/messages-helper-signing-proof.js", imports: ["execFileSync"], calls: [] }
    ]);
});

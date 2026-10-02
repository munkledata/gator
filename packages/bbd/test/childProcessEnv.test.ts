import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { minimalChildProcessEnv } from "../src/core/childProcessEnv";

const DUMP_CHILD = path.resolve(import.meta.dirname, "fixtures/dump-child-process.mjs");
const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");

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
    BBD_PASSWORD: "daemon-password-canary",
    BBD_LOCAL_AUTH: "local-admin-canary",
    BBD_UI_SESSION: "renderer-session-canary",
    BBD_PA_SECRET: "private-api-canary",
    ZROK_ENABLE_TOKEN: "zrok-v1-token-canary",
    ZROK2_ENABLE_TOKEN: "zrok-v2-token-canary",
    KEYCHAIN_PASSWORD: "keychain-canary",
    APPLE_APP_SPECIFIC_PASSWORD: "signing-password-canary",
    CSC_LINK: "/tmp/signing-certificate-canary.p12",
    CSC_KEY_PASSWORD: "signing-key-canary",
    AWS_SECRET_ACCESS_KEY: "aws-canary",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/google-canary.json",
    CLOUDFLARE_API_TOKEN: "cloudflare-canary",
    GITHUB_TOKEN: "github-canary",
    NPM_TOKEN: "npm-canary",
    SSH_AUTH_SOCK: "/tmp/ssh-agent-canary.sock",
    NODE_OPTIONS: "--require=/tmp/must-not-reach-child.cjs",
    DYLD_INSERT_LIBRARIES: "/tmp/must-not-reach-child.dylib"
};

test("a real daemon child receives session values but no ambient credentials", () => {
    const env = minimalChildProcessEnv({ ...ordinaryMacEnvironment, ...secretCanaries });
    const dumped = JSON.parse(
        execFileSync(process.execPath, [DUMP_CHILD, "reviewed-argument"], {
            encoding: "utf8",
            env
        })
    ) as { argv: string[]; env: NodeJS.ProcessEnv };

    assert.deepEqual(dumped.argv, ["reviewed-argument"]);
    assert.deepEqual(dumped.env, ordinaryMacEnvironment);
    for (const [key, value] of Object.entries(secretCanaries)) {
        assert.equal(Object.hasOwn(dumped.env, key), false, `${key} leaked to the child environment`);
        assert.equal(dumped.argv.includes(value), false, `${key} leaked to child argv`);
    }
});

function sourceFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...sourceFiles(child));
        else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(child);
    }
    return files;
}

type EnvironmentPolicy = "minimal" | "helper" | "empty" | "delegated" | "missing" | "unreviewed";

interface ChildCall {
    method: string;
    environment: EnvironmentPolicy;
}

interface ChildProcessInventory {
    imports: string[];
    calls: ChildCall[];
    spreadsProcessEnv: boolean;
}

interface LocatedCall {
    call: ts.CallExpression;
    method: string | undefined;
}

function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function replaceOnce(source: string, search: string, replacement: string): string {
    const index = source.indexOf(search);
    assert.notEqual(index, -1, `mutation source did not contain ${search}`);
    return source.slice(0, index) + replacement + source.slice(index + search.length);
}

function collectLocatedCalls(
    sourceFile: ts.SourceFile,
    matches: (expression: ts.LeftHandSideExpression) => boolean
): LocatedCall[] {
    const calls: LocatedCall[] = [];
    const visit = (node: ts.Node, containingMethod?: string): void => {
        const method = ts.isMethodDeclaration(node) ? node.name.getText(sourceFile) : containingMethod;
        if (ts.isCallExpression(node) && matches(node.expression)) calls.push({ call: node, method });
        ts.forEachChild(node, child => visit(child, method));
    };
    visit(sourceFile);
    return calls;
}

function childProcessImportBinding(sourceFile: ts.SourceFile, importedName: string): string {
    const bindings: string[] = [];
    for (const statement of sourceFile.statements) {
        if (
            !ts.isImportDeclaration(statement) ||
            !ts.isStringLiteral(statement.moduleSpecifier) ||
            !["child_process", "node:child_process"].includes(statement.moduleSpecifier.text)
        ) {
            continue;
        }
        const namedBindings = statement.importClause?.namedBindings;
        if (!namedBindings || !ts.isNamedImports(namedBindings)) continue;
        for (const element of namedBindings.elements) {
            if ((element.propertyName?.text ?? element.name.text) === importedName) bindings.push(element.name.text);
        }
    }
    assert.equal(bindings.length, 1, `expected one ${importedName} child-process import`);
    return bindings[0]!;
}

function assertPinnedOsascript(source: string): void {
    const sourceFile = ts.createSourceFile("OsascriptRunner.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const binding = childProcessImportBinding(sourceFile, "execFile");
    const calls = collectLocatedCalls(
        sourceFile,
        expression => ts.isIdentifier(expression) && expression.text === binding
    );
    assert.deepEqual(
        calls.map(call => call.method),
        ["run"],
        "OsascriptRunner must keep exactly one reviewed execFile launch in run()"
    );
    const executable = calls[0]!.call.arguments[0];
    assert.ok(executable, "osascript launch must include an executable");
    assert.ok(ts.isStringLiteral(executable), "osascript executable must be a string literal");
    assert.equal(executable.text, "/usr/bin/osascript", "osascript must use its reviewed system path");
}

function assertPinnedOpenssl(source: string): void {
    const sourceFile = ts.createSourceFile("CertificateService.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls = collectLocatedCalls(
        sourceFile,
        expression =>
            ts.isPropertyAccessExpression(expression) &&
            expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
            expression.name.getText(sourceFile) === "#run"
    );
    assert.deepEqual(
        calls.map(call => call.method),
        ["generateKeyAndCsr", "generateKeyAndCsr", "generateKeyAndCsr", "ensureSelfSigned", "ensureSelfSigned"],
        "CertificateService must keep every reviewed OpenSSL launch, including both fallback branches"
    );
    for (const { call } of calls) {
        const executable = call.arguments[0];
        assert.ok(executable, "OpenSSL launch must include an executable");
        assert.ok(ts.isStringLiteral(executable), "OpenSSL executable must be a string literal");
        assert.equal(executable.text, "/usr/bin/openssl", "OpenSSL must use its reviewed system path");
    }
}

function childProcessInventory(file: string): ChildProcessInventory {
    const source = fs.readFileSync(file, "utf8");
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const directBindings = new Map<string, string>();
    const promisifiedBindings = new Map<string, string>();
    const variableInitializers = new Map<string, ts.Expression>();
    const namespaces = new Set<string>();
    const isChildProcessModule = (value: string): boolean => value === "child_process" || value === "node:child_process";

    const requiredChildProcessModule = (expression: ts.Expression): expression is ts.CallExpression => {
        if (!ts.isCallExpression(expression) || expression.expression.getText(sourceFile) !== "require") {
            return false;
        }
        const moduleName = expression.arguments[0];
        return moduleName !== undefined && ts.isStringLiteral(moduleName) && isChildProcessModule(moduleName.text);
    };

    const collectBindings = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && isChildProcessModule(node.moduleSpecifier.text)) {
            const bindings = node.importClause?.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
            if (bindings && ts.isNamedImports(bindings)) {
                for (const element of bindings.elements) {
                    directBindings.set(element.name.text, element.propertyName?.text ?? element.name.text);
                }
            }
        }
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            variableInitializers.set(node.name.text, node.initializer);
            if (requiredChildProcessModule(node.initializer)) namespaces.add(node.name.text);
            if (
                ts.isPropertyAccessExpression(node.initializer) &&
                requiredChildProcessModule(node.initializer.expression)
            ) {
                directBindings.set(node.name.text, node.initializer.name.text);
            }
            if (ts.isCallExpression(node.initializer) && node.initializer.expression.getText(sourceFile) === "promisify") {
                const promisifiedFunction = node.initializer.arguments[0];
                if (promisifiedFunction !== undefined && ts.isIdentifier(promisifiedFunction)) {
                    const method = directBindings.get(promisifiedFunction.text);
                    if (method) promisifiedBindings.set(node.name.text, method);
                }
            }
        }
        if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && requiredChildProcessModule(node.initializer)) {
            for (const element of node.name.elements) {
                directBindings.set(
                    element.name.getText(sourceFile),
                    element.propertyName?.getText(sourceFile) ?? element.name.getText(sourceFile)
                );
            }
        }
        ts.forEachChild(node, collectBindings);
    };
    collectBindings(sourceFile);

    const environmentPolicy = (expression: ts.Expression | undefined, seen = new Set<string>()): EnvironmentPolicy => {
        if (!expression) return "missing";
        if (ts.isIdentifier(expression)) {
            if (seen.has(expression.text)) return "unreviewed";
            const initializer = variableInitializers.get(expression.text);
            if (!initializer) return "delegated";
            seen.add(expression.text);
            return environmentPolicy(initializer, seen);
        }
        if (!ts.isObjectLiteralExpression(expression)) return "unreviewed";
        const env = expression.properties.find(
            property => ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "env"
        );
        if (env && ts.isPropertyAssignment(env)) {
            const initializer = env.initializer;
            if (ts.isObjectLiteralExpression(initializer) && initializer.properties.length === 0) return "empty";
            if (ts.isCallExpression(initializer)) {
                const helper = initializer.expression.getText(sourceFile);
                if (helper === "minimalChildProcessEnv") return "minimal";
                if (helper === "helperChildProcessEnv") return "helper";
            }
            return "unreviewed";
        }
        return expression.properties.some(ts.isSpreadAssignment) ? "delegated" : "missing";
    };

    const calls: ChildCall[] = [];
    const recordCall = (node: ts.CallExpression, method: string): void => {
        calls.push({ method, environment: environmentPolicy(node.arguments[2]) });
    };
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            if (ts.isIdentifier(node.expression)) {
                const method = directBindings.get(node.expression.text) ?? promisifiedBindings.get(node.expression.text);
                if (method) recordCall(node, method);
            } else if (
                ts.isPropertyAccessExpression(node.expression) &&
                ((ts.isIdentifier(node.expression.expression) && namespaces.has(node.expression.expression.text)) ||
                    requiredChildProcessModule(node.expression.expression))
            ) {
                recordCall(node, node.expression.name.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    return {
        imports: [...new Set([...directBindings.values(), ...[...namespaces].map(name => `namespace:${name}`)])].sort(),
        calls: calls.sort((left, right) =>
            compareText(`${left.method}:${left.environment}`, `${right.method}:${right.environment}`)
        ),
        spreadsProcessEnv: /\.\.\.\s*process\.env/.test(source)
    };
}

test("the daemon child-process inventory cannot grow without explicit environment review", () => {
    const inventory = sourceFiles(SOURCE_ROOT)
        .map(file => ({ file, result: childProcessInventory(file) }))
        .filter(({ result }) => result.imports.length > 0 || result.calls.length > 0)
        .map(({ file, result }) => ({
            file: path.relative(SOURCE_ROOT, file).split(path.sep).join("/"),
            ...result
        }))
        .sort((left, right) => compareText(left.file, right.file));

    for (const entry of inventory) {
        assert.equal(entry.spreadsProcessEnv, false, `${entry.file} spreads all of process.env`);
        assert.equal(
            entry.calls.some(call => call.environment === "missing" || call.environment === "unreviewed"),
            false,
            `${entry.file} has a child launch without a reviewed environment`
        );
    }

    assert.deepEqual(inventory, [
        {
            file: "api/attachmentUploadRoutes.ts",
            imports: ["spawn"],
            calls: [{ method: "spawn", environment: "empty" }],
            spreadsProcessEnv: false
        },
        {
            file: "data/config-db/SecretStore.ts",
            imports: ["spawn"],
            calls: [{ method: "spawn", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "data/imessage/imageProcessing.ts",
            imports: ["execFile"],
            calls: [{ method: "execFile", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "data/imessage/transcriptBackground.ts",
            imports: ["execFile"],
            calls: [
                { method: "execFile", environment: "minimal" },
                { method: "execFile", environment: "minimal" }
            ],
            spreadsProcessEnv: false
        },
        {
            file: "findmy/FindMyLauncher.ts",
            imports: ["execFile"],
            calls: [{ method: "execFile", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "host-platform/HelperInjector.ts",
            imports: ["spawn"],
            calls: [
                { method: "spawn", environment: "helper" },
                { method: "spawn", environment: "helper" }
            ],
            spreadsProcessEnv: false
        },
        {
            file: "host-platform/backupExclusion.ts",
            imports: ["execFile"],
            calls: [
                { method: "execFile", environment: "delegated" },
                { method: "execFile", environment: "minimal" }
            ],
            spreadsProcessEnv: false
        },
        {
            file: "host-platform/capabilities.ts",
            imports: ["execFileSync"],
            calls: [{ method: "execFileSync", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "message-backup/SmbMounter.ts",
            imports: ["execFile"],
            calls: [{ method: "execFile", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "messaging/OsascriptRunner.ts",
            imports: ["execFile"],
            calls: [{ method: "execFile", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "networking/CertificateService.ts",
            imports: ["execFile"],
            calls: [{ method: "execFile", environment: "delegated" }],
            spreadsProcessEnv: false
        },
        {
            file: "networking/ZrokTunnel.ts",
            imports: ["spawn"],
            calls: [{ method: "spawn", environment: "delegated" }],
            spreadsProcessEnv: false
        },
        {
            file: "private-api/privateApiFilesystem.ts",
            imports: ["spawnSync"],
            calls: [{ method: "spawnSync", environment: "minimal" }],
            spreadsProcessEnv: false
        },
        {
            file: "rcs/RcsSidecarService.ts",
            imports: ["spawn"],
            calls: [{ method: "spawn", environment: "delegated" }],
            spreadsProcessEnv: false
        },
        {
            file: "system/CaffeinateService.ts",
            imports: ["ChildProcess", "spawn"],
            calls: [{ method: "spawn", environment: "delegated" }],
            spreadsProcessEnv: false
        }
    ]);
});

test("security-sensitive macOS child executables use exact reviewed system paths", () => {
    assertPinnedOsascript(fs.readFileSync(path.join(SOURCE_ROOT, "messaging/OsascriptRunner.ts"), "utf8"));
    assertPinnedOpenssl(fs.readFileSync(path.join(SOURCE_ROOT, "networking/CertificateService.ts"), "utf8"));
});

test("the executable-path guard rejects bare names, variables, decoys, and a missed fallback", () => {
    const osascript = fs.readFileSync(path.join(SOURCE_ROOT, "messaging/OsascriptRunner.ts"), "utf8");
    assert.throws(
        () => assertPinnedOsascript(replaceOnce(osascript, '"/usr/bin/osascript"', '"osascript"')),
        /reviewed system path/
    );
    assert.throws(
        () =>
            assertPinnedOsascript(
                `const reviewedOsascriptPath = "/usr/bin/osascript";\n${replaceOnce(
                    osascript,
                    '"/usr/bin/osascript"',
                    "reviewedOsascriptPath"
                )}`
            ),
        /string literal/
    );
    assert.throws(
        () =>
            assertPinnedOsascript(
                `${replaceOnce(osascript, '"/usr/bin/osascript"', '"osascript"')}\n` +
                    'const osascriptPathDecoy = "/usr/bin/osascript";\n'
            ),
        /reviewed system path/
    );

    const certificate = fs.readFileSync(path.join(SOURCE_ROOT, "networking/CertificateService.ts"), "utf8");
    assert.throws(
        () => assertPinnedOpenssl(replaceOnce(certificate, '"/usr/bin/openssl"', '"openssl"')),
        /reviewed system path/
    );
    assert.throws(
        () =>
            assertPinnedOpenssl(
                `const reviewedOpensslPath = "/usr/bin/openssl";\n${replaceOnce(
                    certificate,
                    '"/usr/bin/openssl"',
                    "reviewedOpensslPath"
                )}`
            ),
        /string literal/
    );
    assert.throws(
        () =>
            assertPinnedOpenssl(
                `${replaceOnce(certificate, '"/usr/bin/openssl"', '"openssl"')}\n` +
                    'const opensslPathDecoy = "/usr/bin/openssl";\n'
            ),
        /reviewed system path/
    );
    assert.throws(
        () =>
            assertPinnedOpenssl(
                replaceOnce(
                    certificate,
                    'options => this.#run("/usr/bin/openssl", base, options),',
                    "options => Promise.resolve({ base, options }),"
                )
            ),
        /every reviewed OpenSSL launch/
    );
});

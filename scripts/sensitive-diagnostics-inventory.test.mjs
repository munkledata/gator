import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

/**
 * Log and error-report retrieval must stay on the trusted local-admin boundary: only the desktop
 * shell may read or clear them, never a phone holding the shared password or a device token, and
 * never a network socket. This inventories every log/report operation and route in the daemon.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const relative = file => path.relative(root, file).split(path.sep).join("/");

function productionTypeScriptFiles(dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...productionTypeScriptFiles(full));
        else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name)) {
            files.push(full);
        }
    }
    return files.sort();
}

function parse(file) {
    const source = fs.readFileSync(file, "utf8");
    return { file, ast: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) };
}

function collect(ast, predicate) {
    const matches = [];
    const visit = node => {
        if (predicate(node)) matches.push(node);
        ts.forEachChild(node, visit);
    };
    visit(ast);
    return matches;
}

function unwrapExpression(node) {
    let current = node;
    while (
        current &&
        (ts.isSatisfiesExpression(current) || ts.isAsExpression(current) || ts.isParenthesizedExpression(current))
    ) {
        current = current.expression;
    }
    return current;
}

function property(object, name) {
    return object.properties.find(
        candidate =>
            ts.isPropertyAssignment(candidate) &&
            (ts.isIdentifier(candidate.name) || ts.isStringLiteralLike(candidate.name)) &&
            candidate.name.text === name
    );
}

/** Local aliases of shared route records: `const contract = AdminDashboardOperations.key` -> record. */
function routeAliases(parsed, routes) {
    const aliases = new Map();
    for (const declaration of collect(
        parsed.ast,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
    )) {
        const record = sharedRouteRecord(declaration.initializer, aliases, routes);
        if (record) aliases.set(declaration.name.text, record);
    }
    return aliases;
}

/** The route record named by `AdminDashboardOperations.key` or by a local alias of it, if any. */
function sharedRouteRecord(node, aliases, routes) {
    node = unwrapExpression(node);
    if (!node) return undefined;
    if (ts.isIdentifier(node)) return aliases.get(node.text);
    if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "AdminDashboardOperations"
    ) {
        assert.ok(routes.has(node.name.text), `unknown shared admin route ${node.name.text}`);
        return routes.get(node.name.text);
    }
    return undefined;
}

function staticValue(node, parsed, aliases, routes) {
    if (!node) return undefined;
    node = unwrapExpression(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isPropertyAccessExpression(node)) {
        // `contract.name` / `AdminDashboardOperations.key.path` read the shared route record.
        const record = sharedRouteRecord(node.expression, aliases, routes);
        if (record && Object.hasOwn(record, node.name.text)) return record[node.name.text];
    }
    return node.getText(parsed.ast);
}

/** The shared admin route map, read from its literal source: route key -> { name, method, path }. */
function sharedAdminRoutes() {
    const source = fs.readFileSync(path.join(root, "packages/admin-contract/src/routes.ts"), "utf8");
    const methodFor = { get: "GET", post: "POST", put: "PUT", del: "DELETE" };
    const routes = new Map();
    for (const match of source.matchAll(/^\s*(\w+): (get|post|put|del)\("([^"]+)", "([^"]+)"\)/gm)) {
        routes.set(match[1], { name: match[3], method: methodFor[match[2]], path: match[4] });
    }
    assert.ok(routes.size > 50, "failed to read the shared admin route map");
    return routes;
}

/** The shared contract an operation descriptor spreads in (`...AdminDashboardOperations.key` or an alias). */
function spreadContract(descriptor, aliases, routes) {
    for (const member of descriptor.properties) {
        if (!ts.isSpreadAssignment(member)) continue;
        const record = sharedRouteRecord(member.expression, aliases, routes);
        if (record) return record;
    }
    return undefined;
}

const isSensitive = value => /(?:^|[-_/])(?:logs?|reports?|error-reports?)(?:$|[-_/])/i.test(String(value));
const isReadLike = operation =>
    operation.method === "GET" || /(?:^|-)(?:get|list|read|download|export|stream)(?:-|$)/i.test(operation.name);

test("every log/report retrieval and stream stays on the trusted local-admin boundary", () => {
    const routes = sharedAdminRoutes();
    const sensitiveOperations = [];
    for (const file of productionTypeScriptFiles(path.join(root, "packages/bbd/src/api/operations"))) {
        const parsed = parse(file);
        for (const call of collect(
            parsed.ast,
            node =>
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                (node.expression.text === "defineOperation" || node.expression.text === "defineContractOperation")
        )) {
            const descriptor = unwrapExpression(call.arguments[0]);
            if (!descriptor || !ts.isObjectLiteralExpression(descriptor)) continue;
            const aliases = routeAliases(parsed, routes);
            const contract = spreadContract(descriptor, aliases, routes) ?? {};
            const value = field =>
                staticValue(property(descriptor, field)?.initializer, parsed, aliases, routes) ?? contract[field];
            const name = value("name");
            const pathValue = value("path");
            const socketEvent = value("socketEvent");
            if (![name, pathValue, socketEvent].some(isSensitive)) continue;
            sensitiveOperations.push({
                file: relative(file),
                name,
                method: value("method"),
                path: pathValue,
                auth: value("auth"),
                adminOnly: value("adminOnly") ?? false
            });
        }
    }
    assert.deepEqual(
        sensitiveOperations,
        [
            {
                file: "packages/bbd/src/api/operations/diagnosticsOperations.ts",
                name: "diagnostics-clear-logs",
                method: "DELETE",
                path: "/api/v1/diagnostics/logs",
                auth: true,
                adminOnly: true
            },
            {
                file: "packages/bbd/src/api/operations/errorReportOperations.ts",
                name: "ingest-error-reports",
                method: "POST",
                path: "/api/v1/error-reports",
                auth: true,
                adminOnly: false
            }
        ],
        "a new log/report operation must be reviewed and added to this explicit inventory"
    );
    for (const operation of sensitiveOperations.filter(isReadLike)) {
        assert.equal(operation.adminOnly, true, `${operation.name} must require the trusted local-admin token`);
    }

    // Catch manual Fastify routes too: every sensitive API path string is inventoried, even when it
    // does not use the shared Operation registry.
    const apiPaths = [];
    for (const file of productionTypeScriptFiles(path.join(root, "packages/bbd/src/api"))) {
        const parsed = parse(file);
        for (const literal of collect(parsed.ast, node => ts.isStringLiteralLike(node))) {
            if (literal.text.startsWith("/") && isSensitive(literal.text)) {
                apiPaths.push({ file: relative(file), path: literal.text });
            }
        }
    }
    assert.deepEqual(
        apiPaths,
        [
            {
                file: "packages/bbd/src/api/operations/errorReportOperations.ts",
                path: "/api/v1/error-reports"
            }
        ],
        "a new manual log/report route must be reviewed rather than silently bypassing the gate"
    );

    // Logs are never pushed to sockets, and sockets never receive the local-admin capability.
    const broadcasts = [];
    for (const file of productionTypeScriptFiles(path.join(root, "packages/bbd/src"))) {
        const parsed = parse(file);
        for (const call of collect(parsed.ast, node => ts.isCallExpression(node))) {
            const first = call.arguments[0];
            if (!first || !ts.isStringLiteralLike(first) || !isSensitive(first.text)) continue;
            const callee = call.expression;
            const callableName = ts.isIdentifier(callee)
                ? callee.text
                : ts.isPropertyAccessExpression(callee)
                  ? callee.name.text
                  : "";
            if (callableName !== "emit" && !callableName.startsWith("emitTo")) continue;
            broadcasts.push({ file: relative(file), emitter: callableName, event: first.text });
        }
    }
    assert.deepEqual(broadcasts, [], "sensitive diagnostics must never be broadcast over network sockets");

    const socketAdapter = fs.readFileSync(path.join(root, "packages/bbd/src/api/socketAdapter.ts"), "utf8");
    assert.doesNotMatch(socketAdapter, /TRUSTED_LOCAL_ROOM|auth\.localAuth|extractLocalToken/);
    assert.match(socketAdapter, /trusted:\s*false/);
});

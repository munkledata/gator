import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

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

function parseSource(file, source) {
    return {
        file,
        source,
        ast: ts.createSourceFile(
            file,
            source,
            ts.ScriptTarget.Latest,
            true,
            file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        )
    };
}

function parse(file) {
    return parseSource(file, fs.readFileSync(file, "utf8"));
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

function property(object, name) {
    return object.properties.find(
        candidate =>
            (ts.isPropertyAssignment(candidate) || ts.isMethodDeclaration(candidate)) &&
            propertyName(candidate.name) === name
    );
}

function propertyName(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
    return name.getText();
}

function staticValue(node, sourceFile, contractAliases = new Map()) {
    if (!node) return undefined;
    node = unwrapExpression(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const descriptor = contractAliases.get(node.expression.text);
        if (descriptor && Object.hasOwn(descriptor, node.name.text)) {
            return descriptor[node.name.text];
        }
    }
    return node.getText(sourceFile);
}

function variableInitializer(parsed, name) {
    const declarations = collect(
        parsed.ast,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
    );
    assert.equal(declarations.length, 1, `${relative(parsed.file)} must declare ${name} exactly once`);
    return unwrapExpression(declarations[0].initializer);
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

function objectKeys(object) {
    assert.ok(object && ts.isObjectLiteralExpression(object), "expected an object literal inventory");
    return object.properties
        .filter(candidate => ts.isPropertyAssignment(candidate) || ts.isMethodDeclaration(candidate))
        .map(candidate => propertyName(candidate.name));
}

function setStrings(initializer) {
    assert.ok(initializer && ts.isNewExpression(initializer), "expected a Set construction");
    const values = initializer.arguments?.[0];
    assert.ok(values && ts.isArrayLiteralExpression(values), "expected a literal Set inventory");
    return values.elements.filter(ts.isStringLiteralLike).map(element => element.text);
}

function arrayStrings(initializer) {
    assert.ok(initializer && ts.isArrayLiteralExpression(initializer), "expected a literal array inventory");
    return initializer.elements.filter(ts.isStringLiteralLike).map(element => element.text);
}

function exactConstDeclaration(parsed, name) {
    const declarations = collect(
        parsed.ast,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
    );
    assert.equal(declarations.length, 1, `${relative(parsed.file)} must declare ${name} exactly once`);
    const declaration = declarations[0];
    assert.ok(
        declaration.parent &&
            ts.isVariableDeclarationList(declaration.parent) &&
            (declaration.parent.flags & ts.NodeFlags.Const) !== 0,
        `${relative(parsed.file)} ${name} must remain a direct const binding`
    );
    assert.ok(declaration.initializer, `${relative(parsed.file)} ${name} must have an initializer`);
    return declaration;
}

function assertExactArrowParameter(parsed, parameter, name, owner) {
    assert.ok(
        parameter &&
            ts.isIdentifier(parameter.name) &&
            parameter.name.text === name &&
            parameter.dotDotDotToken === undefined &&
            parameter.questionToken === undefined &&
            parameter.initializer === undefined &&
            (parameter.modifiers?.length ?? 0) === 0,
        `${relative(parsed.file)} ${owner} must declare a plain ${name} parameter`
    );
}

const EXACT_ROUTE_FACTORY_METHODS = new Map([
    ["get", "GET"],
    ["post", "POST"],
    ["put", "PUT"],
    ["del", "DELETE"]
]);

function exactRouteFactoryBindings(parsed) {
    const routesForDeclaration = exactConstDeclaration(parsed, "routesFor");
    const routesFor = routesForDeclaration.initializer;
    assert.ok(
        ts.isArrowFunction(routesFor) && (routesFor.modifiers?.length ?? 0) === 0 && routesFor.parameters.length === 1,
        `${relative(parsed.file)} routesFor must remain one side-effect-free outer arrow`
    );
    assertExactArrowParameter(parsed, routesFor.parameters[0], "method", "routesFor");

    const routeBuilder = unwrapExpression(routesFor.body);
    assert.ok(
        routeBuilder &&
            ts.isArrowFunction(routeBuilder) &&
            (routeBuilder.modifiers?.length ?? 0) === 0 &&
            routeBuilder.parameters.length === 2,
        `${relative(parsed.file)} routesFor must return one side-effect-free route arrow`
    );
    assertExactArrowParameter(parsed, routeBuilder.parameters[0], "name", "routesFor route builder");
    assertExactArrowParameter(parsed, routeBuilder.parameters[1], "path", "routesFor route builder");

    const returnedRoute = unwrapExpression(routeBuilder.body);
    assert.ok(
        returnedRoute && ts.isObjectLiteralExpression(returnedRoute),
        `${relative(parsed.file)} routesFor must directly return a route object`
    );
    assert.equal(
        returnedRoute.properties.length,
        3,
        `${relative(parsed.file)} routesFor must return exactly three route fields`
    );
    assert.deepEqual(
        returnedRoute.properties.map(candidate => {
            assert.ok(
                ts.isShorthandPropertyAssignment(candidate) && candidate.objectAssignmentInitializer === undefined,
                `${relative(parsed.file)} routesFor fields must remain side-effect-free shorthands`
            );
            return candidate.name.text;
        }),
        ["name", "method", "path"],
        `${relative(parsed.file)} routesFor must return only name, method, and path in order`
    );

    const directFactoryBindings = collect(parsed.ast, node => {
        if (!ts.isVariableDeclaration(node) || !node.initializer) return false;
        const initializer = node.initializer;
        return (
            ts.isCallExpression(initializer) &&
            ts.isIdentifier(initializer.expression) &&
            initializer.expression.text === "routesFor"
        );
    });
    assert.deepEqual(
        directFactoryBindings
            .map(declaration => {
                assert.ok(
                    ts.isIdentifier(declaration.name),
                    `${relative(parsed.file)} routesFor bindings must use plain identifiers`
                );
                return declaration.name.text;
            })
            .sort(),
        [...EXACT_ROUTE_FACTORY_METHODS.keys()].sort(),
        `${relative(parsed.file)} routesFor must have exactly the four reviewed bindings`
    );

    const bindings = new Map();
    for (const [bindingName, expectedMethod] of EXACT_ROUTE_FACTORY_METHODS) {
        const declaration = exactConstDeclaration(parsed, bindingName);
        const initializer = declaration.initializer;
        assert.ok(
            ts.isCallExpression(initializer) &&
                ts.isIdentifier(initializer.expression) &&
                initializer.expression.text === "routesFor" &&
                initializer.questionDotToken === undefined &&
                (initializer.typeArguments?.length ?? 0) === 0,
            `${relative(parsed.file)} ${bindingName} must directly call routesFor`
        );
        assert.equal(
            initializer.arguments.length,
            1,
            `${relative(parsed.file)} ${bindingName} must bind exactly one route method`
        );
        const method = initializer.arguments[0];
        assert.ok(
            method && ts.isStringLiteral(method),
            `${relative(parsed.file)} ${bindingName} method must remain a plain string literal`
        );
        assert.equal(
            method.text,
            expectedMethod,
            `${relative(parsed.file)} ${bindingName} must bind ${expectedMethod}`
        );
        bindings.set(bindingName, expectedMethod);
    }
    return bindings;
}

function adminRouteDescriptors(parsed) {
    const factoryBindings = exactRouteFactoryBindings(parsed);
    const routes = variableInitializer(parsed, "AdminDashboardRoutes");
    assert.ok(routes && ts.isObjectLiteralExpression(routes), "AdminDashboardRoutes must remain a literal route map");
    const descriptors = new Map();
    for (const candidate of routes.properties) {
        assert.ok(
            ts.isPropertyAssignment(candidate) &&
                (ts.isIdentifier(candidate.name) || ts.isStringLiteral(candidate.name)),
            "AdminDashboardRoutes may contain only explicit route records"
        );
        const routeKey = propertyName(candidate.name);
        assert.equal(descriptors.has(routeKey), false, `AdminDashboardRoutes must declare ${routeKey} only once`);
        const call = candidate.initializer;
        assert.ok(
            ts.isCallExpression(call) &&
                ts.isIdentifier(call.expression) &&
                factoryBindings.has(call.expression.text) &&
                call.questionDotToken === undefined &&
                (call.typeArguments?.length ?? 0) === 0,
            `${routeKey} must directly call one reviewed route helper`
        );
        assert.equal(call.arguments.length, 2, `${routeKey} route helper must receive exactly two arguments`);
        const [name, routePath] = call.arguments;
        assert.ok(name && ts.isStringLiteral(name), `${routeKey} name must remain a plain string literal`);
        assert.ok(routePath && ts.isStringLiteral(routePath), `${routeKey} path must remain a plain string literal`);
        descriptors.set(routeKey, {
            name: name.text,
            method: factoryBindings.get(call.expression.text),
            path: routePath.text
        });
    }
    return descriptors;
}

const EXACT_ROUTE_HELPER_SOURCE = [
    'type RouteMethod = "GET" | "POST" | "PUT" | "DELETE";',
    "const routesFor = <const Method extends RouteMethod>(method: Method) => <const Name extends string, const Path extends string>(name: Name, path: Path) => ({ name, method, path } as const);",
    'const get = routesFor("GET");',
    'const post = routesFor("POST");',
    'const put = routesFor("PUT");',
    'const del = routesFor("DELETE");',
    "export const AdminDashboardRoutes = {",
    '  getRoute: get("get-route", "/get"),',
    '  postRoute: post("post-route", "/post"),',
    '  putRoute: put("put-route", "/put"),',
    '  deleteRoute: del("delete-route", "/delete")',
    "} as const;"
].join("\n");

function mutateExactRouteHelperSource(from, to) {
    assert.ok(EXACT_ROUTE_HELPER_SOURCE.includes(from), `missing synthetic mutation target: ${from}`);
    return EXACT_ROUTE_HELPER_SOURCE.replace(from, to);
}

test("the shared route helper grammar extracts only exact literal metadata", () => {
    const parsed = parseSource(path.join(root, "synthetic-admin-routes.ts"), EXACT_ROUTE_HELPER_SOURCE);
    assert.deepEqual(
        [...adminRouteDescriptors(parsed)],
        [
            ["getRoute", { name: "get-route", method: "GET", path: "/get" }],
            ["postRoute", { name: "post-route", method: "POST", path: "/post" }],
            ["putRoute", { name: "put-route", method: "PUT", path: "/put" }],
            ["deleteRoute", { name: "delete-route", method: "DELETE", path: "/delete" }]
        ]
    );
});

test("the shared route helper grammar fails closed on every dynamic or altered form", () => {
    const mutations = [
        {
            name: "wrong bound method",
            source: mutateExactRouteHelperSource('const get = routesFor("GET");', 'const get = routesFor("POST");')
        },
        {
            name: "altered factory fields",
            source: mutateExactRouteHelperSource(
                "({ name, method, path } as const)",
                "({ name, path, method } as const)"
            )
        },
        {
            name: "altered factory body",
            source: mutateExactRouteHelperSource(
                "({ name, method, path } as const)",
                "{ return { name, method, path } as const; }"
            )
        },
        {
            name: "unknown helper",
            source: mutateExactRouteHelperSource(
                'getRoute: get("get-route", "/get")',
                'getRoute: head("get-route", "/get")'
            )
        },
        {
            name: "aliased helper",
            source: mutateExactRouteHelperSource(
                'export const AdminDashboardRoutes = {\n  getRoute: get("get-route", "/get")',
                'const read = get;\nexport const AdminDashboardRoutes = {\n  getRoute: read("get-route", "/get")'
            )
        },
        {
            name: "identifier argument",
            source: mutateExactRouteHelperSource(
                'export const AdminDashboardRoutes = {\n  getRoute: get("get-route", "/get")',
                'const routeName = "get-route";\nexport const AdminDashboardRoutes = {\n  getRoute: get(routeName, "/get")'
            )
        },
        {
            name: "template argument",
            source: mutateExactRouteHelperSource(
                'getRoute: get("get-route", "/get")',
                'getRoute: get(`get-route`, "/get")'
            )
        },
        {
            name: "computed argument",
            source: mutateExactRouteHelperSource(
                'getRoute: get("get-route", "/get")',
                'getRoute: get("get-" + "route", "/get")'
            )
        },
        {
            name: "spread arguments",
            source: mutateExactRouteHelperSource(
                'getRoute: get("get-route", "/get")',
                'getRoute: get(...["get-route", "/get"])'
            )
        },
        {
            name: "extra argument",
            source: mutateExactRouteHelperSource(
                'getRoute: get("get-route", "/get")',
                'getRoute: get("get-route", "/get", "extra")'
            )
        },
        {
            name: "missing argument",
            source: mutateExactRouteHelperSource('getRoute: get("get-route", "/get")', 'getRoute: get("get-route")')
        }
    ];

    for (const mutation of mutations) {
        assert.throws(
            () =>
                adminRouteDescriptors(
                    parseSource(path.join(root, `synthetic-${mutation.name.replaceAll(" ", "-")}.ts`), mutation.source)
                ),
            undefined,
            mutation.name
        );
    }
});

function sharedAdminRouteDescriptors() {
    const parsed = parse(path.join(root, "packages/admin-contract/src/routes.ts"));
    return adminRouteDescriptors(parsed);
}

function sharedAdminContractDescriptors() {
    const parsed = parse(path.join(root, "packages/admin-contract/src/contracts.ts"));
    const routes = sharedAdminRouteDescriptors();
    const operations = variableInitializer(parsed, "AdminDashboardOperations");
    assert.ok(
        operations && ts.isObjectLiteralExpression(operations),
        "AdminDashboardOperations must remain a literal descriptor map"
    );
    const descriptors = new Map();
    for (const candidate of operations.properties) {
        assert.ok(
            ts.isPropertyAssignment(candidate),
            "AdminDashboardOperations may contain only explicit operation records"
        );
        const operationKey = propertyName(candidate.name);
        const descriptor = unwrapExpression(candidate.initializer);
        assert.ok(
            descriptor && ts.isObjectLiteralExpression(descriptor),
            "AdminDashboardOperations entries must remain literal operation records"
        );
        const spreads = descriptor.properties.filter(ts.isSpreadAssignment);
        assert.equal(spreads.length, 1, `${operationKey} must spread exactly one pure AdminDashboardRoutes record`);
        const routeReference = unwrapExpression(spreads[0].expression);
        assert.ok(
            routeReference &&
                ts.isPropertyAccessExpression(routeReference) &&
                ts.isIdentifier(routeReference.expression) &&
                routeReference.expression.text === "AdminDashboardRoutes",
            `${operationKey} must derive routing metadata from AdminDashboardRoutes`
        );
        assert.equal(
            routeReference.name.text,
            operationKey,
            `${operationKey} must spread its same-key AdminDashboardRoutes record`
        );
        for (const field of ["name", "method", "path"]) {
            assert.equal(
                property(descriptor, field),
                undefined,
                `${operationKey} must not override shared ${field} metadata`
            );
        }
        const route = routes.get(operationKey);
        assert.ok(route, `${operationKey} must have a pure AdminDashboardRoutes record`);
        descriptors.set(operationKey, route);
    }
    assert.deepEqual(
        [...descriptors.keys()].sort(),
        [...routes.keys()].sort(),
        "AdminDashboardOperations and AdminDashboardRoutes must have exactly the same keys"
    );
    return descriptors;
}

const sharedAdminContracts = sharedAdminContractDescriptors();

function sharedContractAliases(parsed) {
    const aliases = new Map();
    for (const declaration of collect(
        parsed.ast,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
    )) {
        const initializer = unwrapExpression(declaration.initializer);
        if (
            !initializer ||
            !ts.isPropertyAccessExpression(initializer) ||
            !ts.isIdentifier(initializer.expression) ||
            initializer.expression.text !== "AdminDashboardOperations"
        ) {
            continue;
        }
        const descriptor = sharedAdminContracts.get(initializer.name.text);
        if (descriptor) aliases.set(declaration.name.text, descriptor);
    }
    return aliases;
}

const isSensitive = value => /(?:^|[-_/])(?:logs?|reports?|error-reports?)(?:$|[-_/])/i.test(String(value));
const isReadLike = operation =>
    operation.method === "GET" || /(?:^|-)(?:get|list|read|download|export|stream)(?:-|$)/i.test(operation.name);

test("every log/report retrieval and stream stays on the trusted local-admin boundary", () => {
    const operationFiles = productionTypeScriptFiles(path.join(root, "packages/bbd/src/api/operations"));
    const sensitiveOperations = [];
    for (const file of operationFiles) {
        const parsed = parse(file);
        const contractAliases = sharedContractAliases(parsed);
        for (const call of collect(
            parsed.ast,
            node =>
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                (node.expression.text === "defineOperation" || node.expression.text === "defineContractOperation")
        )) {
            const descriptor = call.arguments[0];
            if (!descriptor || !ts.isObjectLiteralExpression(descriptor)) continue;
            const name = staticValue(property(descriptor, "name")?.initializer, parsed.ast, contractAliases);
            const pathValue = staticValue(property(descriptor, "path")?.initializer, parsed.ast, contractAliases);
            const socketEvent = staticValue(
                property(descriptor, "socketEvent")?.initializer,
                parsed.ast,
                contractAliases
            );
            if (![name, pathValue, socketEvent].some(isSensitive)) continue;
            sensitiveOperations.push({
                file: relative(file),
                name,
                method: staticValue(property(descriptor, "method")?.initializer, parsed.ast, contractAliases),
                path: pathValue,
                auth: staticValue(property(descriptor, "auth")?.initializer, parsed.ast, contractAliases),
                adminOnly:
                    staticValue(property(descriptor, "adminOnly")?.initializer, parsed.ast, contractAliases) ?? false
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
            broadcasts.push({
                file: relative(file),
                emitter: callableName,
                event: first.text
            });
        }
    }
    assert.deepEqual(broadcasts, [], "sensitive diagnostics must never be broadcast over network sockets");

    const socketAdapter = fs.readFileSync(path.join(root, "packages/bbd/src/api/socketAdapter.ts"), "utf8");
    assert.doesNotMatch(socketAdapter, /TRUSTED_LOCAL_ROOM|auth\.localAuth|extractLocalToken/);
    assert.match(socketAdapter, /trusted:\s*false/);

    const shell = parse(path.join(root, "packages/server/src/main.ts"));
    const shellHandlerObject = variableInitializer(shell, "handlers");
    const sensitiveShellChannels = objectKeys(shellHandlerObject).filter(isSensitive).sort();
    assert.deepEqual(sensitiveShellChannels, ["open-log-location"]);
    const openLogLocationHandler = property(shellHandlerObject, "open-log-location");
    assert.ok(
        openLogLocationHandler &&
            ts.isPropertyAssignment(openLogLocationHandler) &&
            ts.isIdentifier(openLogLocationHandler.initializer) &&
            openLogLocationHandler.initializer.text === "openLogLocation",
        "the sensitive handler must delegate to the reviewed path-hiding helper"
    );
    const openLogLocation = unwrapExpression(exactConstDeclaration(shell, "openLogLocation").initializer);
    assert.ok(
        openLogLocation &&
            ts.isArrowFunction(openLogLocation) &&
            openLogLocation.parameters.length === 0 &&
            openLogLocation.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
            ts.isBlock(openLogLocation.body),
        "openLogLocation must remain an async no-input helper"
    );
    const openPathCalls = collect(
        openLogLocation.body,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "shell" &&
            node.expression.name.text === "openPath"
    );
    assert.equal(openPathCalls.length, 1, "the disk-log action must make one reviewed Finder request");
    const logsPath = openPathCalls[0].arguments[0];
    assert.ok(
        logsPath &&
            ts.isCallExpression(logsPath) &&
            logsPath.expression.getText(shell.ast) === "app.getPath" &&
            logsPath.arguments.length === 1 &&
            ts.isStringLiteral(logsPath.arguments[0]) &&
            logsPath.arguments[0].text === "logs",
        "the Finder request must target only Electron's logs directory"
    );
    const awaitedOpenPath = openPathCalls[0].parent;
    const resultDeclaration = awaitedOpenPath.parent;
    assert.ok(
        ts.isAwaitExpression(awaitedOpenPath) &&
            ts.isVariableDeclaration(resultDeclaration) &&
            ts.isIdentifier(resultDeclaration.name) &&
            resultDeclaration.name.text === "result" &&
            resultDeclaration.parent &&
            ts.isVariableDeclarationList(resultDeclaration.parent) &&
            (resultDeclaration.parent.flags & ts.NodeFlags.Const) !== 0,
        "the raw Electron result must remain local to one awaited const binding"
    );
    const returnedValues = collect(openLogLocation.body, node => ts.isReturnStatement(node));
    assert.equal(returnedValues.length, 1);
    const successfulReturn = returnedValues[0];
    const successGuard = successfulReturn.parent;
    assert.ok(
        successfulReturn.expression &&
            ts.isIdentifier(successfulReturn.expression) &&
            successfulReturn.expression.text === "result" &&
            ts.isIfStatement(successGuard) &&
            successGuard.thenStatement === successfulReturn &&
            ts.isBinaryExpression(successGuard.expression) &&
            successGuard.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
            ts.isIdentifier(successGuard.expression.left) &&
            successGuard.expression.left.text === "result" &&
            ts.isStringLiteral(successGuard.expression.right) &&
            successGuard.expression.right.text === "",
        "the helper may return only Electron's empty success sentinel"
    );
    const failures = collect(openLogLocation.body, node => ts.isThrowStatement(node));
    assert.equal(failures.length, 1);
    const fixedFailure = failures[0].expression;
    assert.ok(
        fixedFailure &&
            ts.isNewExpression(fixedFailure) &&
            ts.isIdentifier(fixedFailure.expression) &&
            fixedFailure.expression.text === "Error" &&
            fixedFailure.arguments?.length === 1 &&
            ts.isStringLiteral(fixedFailure.arguments[0]) &&
            fixedFailure.arguments[0].text === "Log folder could not be opened",
        "raw paths and platform failures must collapse to one fixed message"
    );
    assert.deepEqual(
        collect(openLogLocation.body, node => ts.isCallExpression(node))
            .map(call => call.expression.getText(shell.ast))
            .sort(),
        ["app.getPath", "shell.openPath"],
        "the Electron-only action may locate and open the log directory but must not read file content"
    );

    const apiClient = parse(path.join(root, "packages/ui/src/lib/apiClient.ts"));
    const shellChannelAlias = variableInitializer(apiClient, "SHELL_CHANNEL_VALUES");
    assert.ok(
        shellChannelAlias &&
            ts.isIdentifier(shellChannelAlias) &&
            shellChannelAlias.text === "ADMIN_SHELL_CHANNEL_VALUES",
        "the UI shell allowlist must come directly from the shared admin contract"
    );
    const shellContract = parse(path.join(root, "packages/admin-contract/src/shell.ts"));
    const frozenShellChannels = variableInitializer(shellContract, "ADMIN_SHELL_CHANNEL_VALUES");
    assert.ok(
        frozenShellChannels &&
            ts.isCallExpression(frozenShellChannels) &&
            frozenShellChannels.expression.getText(shellContract.ast) === "Object.freeze" &&
            frozenShellChannels.arguments.length === 1
    );
    const shellChannelArray = unwrapExpression(frozenShellChannels.arguments[0]);
    const shellAllowlist = new Set(arrayStrings(shellChannelArray));
    assert.ok(shellAllowlist.has("open-log-location"));
    assert.doesNotMatch(
        apiClient.source,
        /localAuth|x-bbd-local-auth/,
        "renderer code must not receive or present the raw local-admin credential"
    );
    const apiClientClasses = collect(
        apiClient.ast,
        node => ts.isClassDeclaration(node) && node.name?.text === "ApiClient"
    );
    assert.equal(apiClientClasses.length, 1);
    const assertClosedLogSubscription = (methodName, bridgeMethod) => {
        const method = apiClientClasses[0].members.find(
            member => ts.isMethodDeclaration(member) && propertyName(member.name) === methodName
        );
        assert.ok(method && ts.isMethodDeclaration(method) && method.body);
        const logBranches = collect(
            method.body,
            node =>
                ts.isIfStatement(node) &&
                collect(
                    node.expression,
                    candidate =>
                        ts.isBinaryExpression(candidate) &&
                        candidate.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
                        ts.isIdentifier(candidate.left) &&
                        candidate.left.text === "event" &&
                        candidate.right.getText(apiClient.ast) === "AdminDashboardEvents.newLog.name"
                ).length === 1
        );
        assert.equal(logBranches.length, 1, `${methodName} must have one shared-contract new-log branch`);
        const logBranch = logBranches[0];
        assert.equal(
            collect(logBranch.expression, node => node.getText(apiClient.ast) === "window.bbShell").length,
            0,
            `${methodName} must classify new-log before testing for the Electron bridge`
        );
        assert.ok(ts.isBlock(logBranch.thenStatement));
        assert.equal(logBranch.thenStatement.statements.length, 2);
        const [bridgeGuard, returnStatement] = logBranch.thenStatement.statements;
        assert.ok(ts.isIfStatement(bridgeGuard));
        assert.equal(
            collect(
                bridgeGuard.expression,
                node =>
                    ts.isBinaryExpression(node) &&
                    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
                    ts.isTypeOfExpression(node.left) &&
                    ts.isIdentifier(node.left.expression) &&
                    node.left.expression.text === "window" &&
                    ts.isStringLiteral(node.right) &&
                    node.right.text === "undefined"
            ).length,
            1,
            `${methodName} preload access must remain safe outside a browser`
        );
        assert.equal(
            collect(bridgeGuard.expression, node => node.getText(apiClient.ast) === "window.bbShell").length,
            1,
            `${methodName} must require the closed preload bridge`
        );
        const bridgeCalls = collect(
            bridgeGuard.thenStatement,
            node =>
                ts.isCallExpression(node) && node.expression.getText(apiClient.ast) === `window.bbShell.${bridgeMethod}`
        );
        assert.equal(bridgeCalls.length, 1);
        assert.equal(bridgeCalls[0].arguments.length, 1);
        assert.ok(ts.isIdentifier(bridgeCalls[0].arguments[0]) && bridgeCalls[0].arguments[0].text === "cb");
        assert.ok(
            ts.isReturnStatement(returnStatement) && returnStatement.expression === undefined,
            `${methodName} must return for new-log even when no preload bridge exists`
        );
    };
    assertClosedLogSubscription("on", "onLog");
    assertClosedLogSubscription("off", "offLog");
    const dashboardContracts = parse(path.join(root, "packages/admin-contract/src/routes.ts"));
    const frozenEvents = variableInitializer(dashboardContracts, "AdminDashboardEvents");
    assert.ok(
        frozenEvents &&
            ts.isCallExpression(frozenEvents) &&
            frozenEvents.expression.getText(dashboardContracts.ast) === "Object.freeze" &&
            frozenEvents.arguments.length === 1
    );
    const eventObject = unwrapExpression(frozenEvents.arguments[0]);
    assert.ok(eventObject && ts.isObjectLiteralExpression(eventObject));
    const newLogEvent = property(eventObject, "newLog");
    assert.ok(newLogEvent && ts.isPropertyAssignment(newLogEvent));
    const newLogEventBuilder = unwrapExpression(newLogEvent.initializer);
    assert.ok(
        newLogEventBuilder &&
            ts.isCallExpression(newLogEventBuilder) &&
            newLogEventBuilder.expression.getText(dashboardContracts.ast) === "dashboardEvent" &&
            newLogEventBuilder.arguments.length === 1 &&
            ts.isStringLiteral(newLogEventBuilder.arguments[0]) &&
            newLogEventBuilder.arguments[0].text === "new-log",
        "the logical packaged-log event must retain its exact reviewed name"
    );
    const sharedEventNames = new Map();
    for (const candidate of eventObject.properties) {
        assert.ok(
            ts.isPropertyAssignment(candidate) && ts.isIdentifier(candidate.name),
            "shared dashboard events must remain explicit named descriptors"
        );
        let descriptor = unwrapExpression(candidate.initializer);
        if (
            descriptor &&
            ts.isCallExpression(descriptor) &&
            descriptor.expression.getText(dashboardContracts.ast) === "dashboardEvent"
        ) {
            assert.equal(descriptor.arguments.length, 1);
            assert.ok(ts.isStringLiteral(descriptor.arguments[0]));
            sharedEventNames.set(candidate.name.text, descriptor.arguments[0].text);
            continue;
        }
        if (
            descriptor &&
            ts.isCallExpression(descriptor) &&
            descriptor.expression.getText(dashboardContracts.ast) === "Object.freeze" &&
            descriptor.arguments.length === 1
        ) {
            descriptor = unwrapExpression(descriptor.arguments[0]);
        }
        assert.ok(descriptor && ts.isObjectLiteralExpression(descriptor));
        const name = property(descriptor, "name");
        assert.ok(name && ts.isPropertyAssignment(name) && ts.isStringLiteral(name.initializer));
        sharedEventNames.set(candidate.name.text, name.initializer.text);
    }
    const preload = parse(path.join(root, "packages/server/src/preload.ts"));
    assert.doesNotMatch(preload.source, /localAuth|bbd-local-auth/);
    const logSubscriptions = collect(
        preload.ast,
        node => ts.isCallExpression(node) && node.expression.getText(preload.ast) === "ipcRenderer.on"
    );
    assert.equal(logSubscriptions.length, 1);
    const logChannel = unwrapExpression(logSubscriptions[0].arguments[0]);
    assert.ok(
        logChannel &&
            ts.isPropertyAccessExpression(logChannel) &&
            ts.isIdentifier(logChannel.expression) &&
            logChannel.expression.text === "RENDERER_BRIDGE_CHANNELS" &&
            logChannel.name.text === "newLog" &&
            ts.isIdentifier(logSubscriptions[0].arguments[1]) &&
            logSubscriptions[0].arguments[1].text === "wrapped",
        "packaged log streaming must use only the closed new-log preload channel"
    );
    const rendererChannels = parse(path.join(root, "packages/server/src/rendererBridgeChannels.ts"));
    const frozenChannels = variableInitializer(rendererChannels, "RENDERER_BRIDGE_CHANNELS");
    assert.ok(
        frozenChannels &&
            ts.isCallExpression(frozenChannels) &&
            frozenChannels.expression.getText(rendererChannels.ast) === "Object.freeze" &&
            frozenChannels.arguments.length === 1
    );
    const channelObject = unwrapExpression(frozenChannels.arguments[0]);
    assert.ok(channelObject && ts.isObjectLiteralExpression(channelObject));
    const physicalLogChannel = property(channelObject, "newLog");
    assert.ok(
        physicalLogChannel &&
            ts.isPropertyAssignment(physicalLogChannel) &&
            ts.isStringLiteral(physicalLogChannel.initializer) &&
            physicalLogChannel.initializer.text === "bridge:new-log",
        "the closed log stream must retain its exact reviewed physical channel"
    );

    const uiCalls = [];
    for (const file of productionTypeScriptFiles(path.join(root, "packages/ui/src"))) {
        const parsed = parse(file);
        for (const call of collect(
            parsed.ast,
            node =>
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                ["invoke", "onEvent"].includes(node.expression.text)
        )) {
            const first = unwrapExpression(call.arguments[0]);
            let value = first && ts.isStringLiteralLike(first) ? first.text : undefined;
            if (
                first &&
                ts.isPropertyAccessExpression(first) &&
                first.name.text === "name" &&
                ts.isPropertyAccessExpression(first.expression) &&
                ts.isIdentifier(first.expression.expression) &&
                first.expression.expression.text === "AdminDashboardEvents"
            ) {
                value = sharedEventNames.get(first.expression.name.text);
            }
            if (value !== undefined && isSensitive(value)) {
                uiCalls.push({
                    file: relative(file),
                    call: call.expression.text,
                    value
                });
            }
        }
    }
    assert.deepEqual(uiCalls, [
        {
            file: "packages/ui/src/app/utils/IpcUtils.ts",
            call: "invoke",
            value: "open-log-location"
        },
        { file: "packages/ui/src/index.tsx", call: "onEvent", value: "new-log" }
    ]);

    const reportStore = parse(path.join(root, "packages/bbd/src/errors/ErrorReportStore.ts"));
    const reportClass = collect(
        reportStore.ast,
        node => ts.isClassDeclaration(node) && node.name?.text === "ErrorReportStore"
    )[0];
    assert.ok(reportClass && ts.isClassDeclaration(reportClass));
    const publicMethods = reportClass.members
        .filter(ts.isMethodDeclaration)
        .filter(member => !member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.PrivateKeyword))
        .map(member => propertyName(member.name));
    assert.deepEqual(
        publicMethods,
        ["ingest", "startMaintenance", "stopMaintenance", "maintenanceState", "runMaintenance", "purge"],
        "stored reports may only expose reviewed ingest, lifecycle, and destructive methods; no read/list API"
    );
    const maintenanceState = reportClass.members.find(
        member => ts.isMethodDeclaration(member) && propertyName(member.name) === "maintenanceState"
    );
    assert.ok(maintenanceState && ts.isMethodDeclaration(maintenanceState) && maintenanceState.body);
    const returnedMaintenanceStates = [];
    for (const statement of collect(maintenanceState.body, node => ts.isReturnStatement(node))) {
        const returned = unwrapExpression(statement.expression);
        if (returned && ts.isStringLiteral(returned)) {
            returnedMaintenanceStates.push(returned.text);
            continue;
        }
        assert.ok(
            returned && ts.isConditionalExpression(returned),
            "maintenance health must return only fixed literals"
        );
        const whenTrue = unwrapExpression(returned.whenTrue);
        const whenFalse = unwrapExpression(returned.whenFalse);
        assert.ok(
            whenTrue && ts.isStringLiteral(whenTrue) && whenFalse && ts.isStringLiteral(whenFalse),
            "maintenance health branches must return only fixed literals"
        );
        returnedMaintenanceStates.push(whenTrue.text, whenFalse.text);
    }
    assert.deepEqual(
        returnedMaintenanceStates.sort(),
        ["maintenance-failed", "scheduling-active", "scheduling-inactive", "storage-unavailable"],
        "maintenance health may expose only fixed aggregate lifecycle states"
    );
    assert.equal(
        collect(maintenanceState.body, node => ts.isCallExpression(node)).length,
        0,
        "maintenance health must not read or enumerate stored reports"
    );
});

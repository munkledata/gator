import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { parse as parsePlist } from "plist";
import ts from "typescript";

const source = relative => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
const helper = source("packages/rcs-sidecar/ops/gator-rcs-refresh.py");
const launchAgent = parsePlist(source("packages/rcs-sidecar/ops/com.gator.rcs-refresh.plist"));
const protocol = source("packages/bbd/src/rcs/rcsRefreshProtocol.ts");
const service = source("packages/bbd/src/rcs/RcsRefreshIpcService.ts");
const operations = source("packages/bbd/src/api/operations/rcsOperations.ts");
const controlRuntime = source("packages/bbd/src/rcs/composeRcsControlRuntime.ts");
const backgroundRuntime = source("packages/bbd/src/bootstrap/composeBackendBackgroundRuntime.ts");
const backend = source("packages/bbd/src/backend.ts");
const electronMain = source("packages/server/src/main.ts");
const runbook = source("docs/RCS_RUNBOOK.md");

const parseTypeScript = (fileName, text) =>
    ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const operationsAst = parseTypeScript("rcsOperations.ts", operations);
const controlRuntimeAst = parseTypeScript("composeRcsControlRuntime.ts", controlRuntime);
const backgroundRuntimeAst = parseTypeScript("composeBackendBackgroundRuntime.ts", backgroundRuntime);
const backendAst = parseTypeScript("backend.ts", backend);

function collectNodes(root, predicate) {
    const matches = [];
    const visit = node => {
        if (predicate(node)) matches.push(node);
        ts.forEachChild(node, visit);
    };
    visit(root);
    return matches;
}

function findFunction(sourceFile, name) {
    const matches = collectNodes(sourceFile, node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.equal(matches.length, 1, `expected one ${name} function`);
    return matches[0];
}

function findVariable(root, name) {
    const matches = collectNodes(
        root,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
    );
    assert.equal(matches.length, 1, `expected one ${name} variable`);
    assert.ok(matches[0].initializer, `${name} must have an initializer`);
    return matches[0];
}

function identifierCalls(root, name) {
    return collectNodes(
        root,
        node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name
    );
}

function propertyCalls(root, name) {
    return collectNodes(
        root,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === name
    );
}

function propertyInitializer(objectLiteral, name) {
    assert.ok(ts.isObjectLiteralExpression(objectLiteral), `${name} owner must be an object literal`);
    const matches = objectLiteral.properties.filter(
        property =>
            ts.isPropertyAssignment(property) &&
            (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
            property.name.text === name
    );
    assert.equal(matches.length, 1, `expected one ${name} property`);
    return matches[0].initializer;
}

function operationHandler(root, operationName) {
    const matches = identifierCalls(root, "defineContractOperation").filter(call => {
        const options = call.arguments[0];
        if (!options || !ts.isObjectLiteralExpression(options)) return false;
        const nameProperties = options.properties.filter(
            property =>
                ts.isPropertyAssignment(property) &&
                (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
                property.name.text === "name" &&
                ts.isStringLiteral(property.initializer) &&
                property.initializer.text === operationName
        );
        return nameProperties.length === 1;
    });
    assert.equal(matches.length, 1, `expected one ${operationName} operation`);
    return propertyInitializer(matches[0].arguments[0], "handler");
}

function singleOptionsObject(root, callName) {
    const calls = identifierCalls(root, callName);
    assert.equal(calls.length, 1, `expected one ${callName} call`);
    assert.ok(calls[0].arguments[0], `${callName} must receive options`);
    assert.ok(ts.isObjectLiteralExpression(calls[0].arguments[0]), `${callName} options must be an object`);
    return calls[0].arguments[0];
}

function assertPropertyAccess(expression, owner, property) {
    assert.ok(ts.isPropertyAccessExpression(expression));
    assert.ok(ts.isIdentifier(expression.expression));
    assert.equal(expression.expression.text, owner);
    assert.equal(expression.name.text, property);
}

test("scheduled RCS helper has no credential or generic-admin transport", () => {
    assert.doesNotMatch(
        helper,
        /\burllib\b|\bsqlite3\b|\bglob\b|\bshutil\b|\btempfile\b|bbd-local-auth|x-bbd-local-auth|\/api\/v1\/rcs|127\.0\.0\.1|shell\s*=\s*True/
    );
    assert.doesNotMatch(
        helper,
        /\bos\.environ\b|\bsys\.argv\b|\bPROFILE_GLOB\b|gator_local_auth_token|\b(?:ps|pgrep)\b/
    );
    assert.doesNotMatch(helper, /\b(?:SID|HSID|SSID|OSID|APISID|SAPISID)\b|socket\.AF_INET/);
    assert.match(helper, /REQUEST = b"RCS-REFRESH\/1\\n"/);
    assert.match(helper, /socket\.AF_UNIX/);
    assert.match(helper, /O_NOFOLLOW/);
    assert.match(helper, /stat\.S_ISSOCK/);
    assert.match(helper, /os\.fchmod\(descriptor, 0o700\)/);
    assert.match(helper, /os\.fchmod\(descriptor, 0o600\)/);
    assert.match(helper, /set\(payload\) != \{"version", "result", "stale"\}/);
    assert.equal(helper.match(/subprocess\.run\(/g)?.length, 1);
    assert.match(helper, /\["\/usr\/bin\/osascript", "-e", script\]/);
});

test("LaunchAgent uses an argument array and leaves no shared temporary output", () => {
    assert.deepEqual(launchAgent.ProgramArguments, ["/usr/bin/python3", "/Users/bubbles/bin/gator-rcs-refresh.py"]);
    assert.equal(launchAgent.StandardErrorPath, "/dev/null");
    assert.equal(launchAgent.StandardOutPath, "/dev/null");
    assert.equal(launchAgent.StartInterval, 900);
    assert.doesNotMatch(JSON.stringify(launchAgent), /\/tmp\//);
});

test("daemon refresh socket exposes one bounded owner-only capability", () => {
    assert.match(protocol, /RCS_REFRESH_TRIGGER_REQUEST = "RCS-REFRESH\/1\\n"/);
    for (const result of [
        "applied",
        "staged",
        "disabled",
        "unpaired",
        "missing-cookies",
        "unavailable",
        "busy",
        "invalid-request",
        "shutting-down"
    ]) {
        assert.match(protocol, new RegExp(`"${result}"`));
    }
    assert.match(service, /ensureOwnerOnlyDirectory\(path\.dirname\(this\.#configuredPath\)\)/);
    assert.match(service, /fs\.chmodSync\(socketPath, SOCKET_MODE\)/);
    assert.match(service, /const SOCKET_MODE = 0o600/);
    assert.match(service, /const MAX_REQUEST_BYTES = 64/);
    assert.match(service, /const MAX_CONNECTIONS = 8/);
    assert.doesNotMatch(service, /Authorization|Bearer|fetch\(|http:\/\//);
});

test("HTTP and scheduled refreshes share the FIFO and explicit unpair blocks Firefox pre-read", () => {
    const controlPlane = findFunction(operationsAst, "createRcsControlPlane");
    assert.equal(identifierCalls(controlPlane, "createExclusiveRunner").length, 1);

    const runControlOperation = findVariable(controlPlane, "runControlOperation");
    const controlQueueCalls = propertyCalls(runControlOperation.initializer, "run");
    assert.equal(controlQueueCalls.length, 1);
    assertPropertyAccess(controlQueueCalls[0].expression, "runExclusive", "run");

    const refreshForHttp = findVariable(controlPlane, "refreshForHttp");
    const refreshQueueCalls = propertyCalls(refreshForHttp.initializer, "run");
    assert.equal(refreshQueueCalls.length, 1);
    assertPropertyAccess(refreshQueueCalls[0].expression, "runExclusive", "run");
    assert.equal(identifierCalls(refreshForHttp.initializer, "refreshFromFirefox").length, 1);

    const httpHandler = operationHandler(controlPlane, "rcs-reauth-now");
    assert.equal(identifierCalls(httpHandler, "refreshForHttp").length, 1);
    const scheduledTrigger = findVariable(controlPlane, "triggerFirefoxRefresh");
    assert.equal(identifierCalls(scheduledTrigger.initializer, "refreshForHttp").length, 1);

    const firefoxRefresh = findFunction(operationsAst, "refreshFromFirefox");
    const policyChecks = propertyCalls(firefoxRefresh, "acceptsRecoveryCookies");
    const credentialReads = propertyCalls(firefoxRefresh, "readCookies");
    assert.equal(policyChecks.length, 1, "missing explicit-unpair policy check");
    assert.equal(credentialReads.length, 1, "missing Firefox credential read");
    assert.ok(
        policyChecks[0].getStart(operationsAst) < credentialReads[0].getStart(operationsAst),
        "Firefox must not be read before the explicit-unpair policy check"
    );
});

test("production composition wires one refresh service to the matching Gator owner path", () => {
    assert.match(electronMain, /app\.setPath\("userData", path\.join\(app\.getPath\("appData"\), "gator-server"\)\)/);
    assert.match(
        helper,
        /SOCKET_PATH = os\.path\.join\(HOME, "Library", "Application Support", "gator-server", "rcs-refresh\.sock"\)/
    );

    const composeControlRuntime = findFunction(controlRuntimeAst, "composeRcsControlRuntime");
    assert.equal(identifierCalls(composeControlRuntime, "createRcsControlPlane").length, 1);
    const refreshServices = collectNodes(
        composeControlRuntime,
        node =>
            ts.isNewExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "RcsRefreshIpcService"
    );
    assert.equal(refreshServices.length, 1);
    assert.ok(refreshServices[0].arguments?.[0]);
    const refreshOptions = refreshServices[0].arguments[0];
    assertPropertyAccess(propertyInitializer(refreshOptions, "socketPath"), "options", "refreshSocketPath");
    assertPropertyAccess(propertyInitializer(refreshOptions, "refresh"), "controlPlane", "triggerFirefoxRefresh");

    const composeBackgroundRuntime = findFunction(backgroundRuntimeAst, "composeBackendBackgroundRuntime");
    const controlOptions = singleOptionsObject(composeBackgroundRuntime, "composeRcsControlRuntime");
    const socketPath = propertyInitializer(controlOptions, "refreshSocketPath");
    assert.ok(ts.isCallExpression(socketPath));
    assert.ok(ts.isPropertyAccessExpression(socketPath.expression));
    assert.equal(socketPath.expression.getText(backgroundRuntimeAst), "path.join");
    assert.equal(socketPath.arguments[0]?.getText(backgroundRuntimeAst), "options.userDataDirectory");
    assert.ok(ts.isStringLiteral(socketPath.arguments[1]));
    assert.equal(socketPath.arguments[1].text, "rcs-refresh.sock");

    const daemonOptions = singleOptionsObject(backendAst, "composeBackendDaemon");
    const serviceList = propertyInitializer(daemonOptions, "services");
    assert.ok(ts.isArrayLiteralExpression(serviceList));
    const services = serviceList.elements.map(element => element.getText(backendAst).replace(/\s+/g, ""));
    const sidecar = services.indexOf("rcsSidecar");
    const listener = services.indexOf("rcsControlRuntime.services.listener");
    const reconciler = services.indexOf("rcsControlRuntime.services.reconciler");
    const controlPlane = services.indexOf("rcsControlRuntime.services.controlPlane");
    const refreshIpc = services.indexOf("rcsControlRuntime.services.refreshIpc");
    assert.ok(sidecar >= 0 && sidecar < listener, "sidecar must start before the event listener");
    assert.ok(listener < reconciler, "event listener must start before reconciliation");
    assert.ok(reconciler < controlPlane, "reconciliation must start before the control plane");
    assert.ok(controlPlane < refreshIpc, "control plane must start before its refresh IPC producer");

    for (const legacy of [
        "packages/bbd/src/rcs/rcsControlCoordinator.ts",
        "packages/bbd/src/rcs/rcsCookieRefresh.ts",
        "packages/bbd/src/rcs/RcsCookieRefreshService.ts"
    ]) {
        assert.equal(existsSync(new URL(`../${legacy}`, import.meta.url)), false, `${legacy} must stay retired`);
    }
});

test("operator docs describe the socket migration and reject the legacy fallback", () => {
    assert.match(runbook, /credential-blind helper/);
    assert.match(runbook, /owner-only[\s\S]*rcs-refresh\.sock/);
    assert.match(runbook, /no fallback to those legacy transports/);
    assert.doesNotMatch(runbook, /pick the \*\*longest\*\* `bbd-local-auth|no Gator local-auth token/);
});

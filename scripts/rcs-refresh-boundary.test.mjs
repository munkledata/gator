import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = relative => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
const operations = source("packages/bbd/src/api/operations/rcsOperations.ts");
const controlRuntime = source("packages/bbd/src/rcs/composeRcsControlRuntime.ts");
const backgroundRuntime = source("packages/bbd/src/bootstrap/composeBackendBackgroundRuntime.ts");
const backend = source("packages/bbd/src/backend.ts");
const rootPackage = JSON.parse(source("package.json"));
const runbook = source("docs/RCS_RUNBOOK.md");
const prodOps = source("docs/PROD_OPS.md");

const parseTypeScript = (fileName, text) =>
    ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const operationsAst = parseTypeScript("rcsOperations.ts", operations);
const controlRuntimeAst = parseTypeScript("composeRcsControlRuntime.ts", controlRuntime);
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

test("phone and scheduled refreshes share the FIFO and explicit unpair blocks Firefox pre-read", () => {
    const controlPlane = findFunction(operationsAst, "createRcsControlPlane");
    assert.equal(identifierCalls(controlPlane, "createExclusiveRunner").length, 1);

    const runControlOperation = findVariable(controlPlane, "runControlOperation");
    assert.equal(propertyCalls(runControlOperation.initializer, "run").filter(call =>
        call.expression.expression.getText(operationsAst) === "runExclusive"
    ).length, 1);

    const refreshForHttp = findVariable(controlPlane, "refreshForHttp");
    assert.equal(propertyCalls(refreshForHttp.initializer, "run").filter(call =>
        call.expression.expression.getText(operationsAst) === "runExclusive"
    ).length, 1);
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

test("the daemon runs the 5-minute refresh itself, after the control plane it calls", () => {
    assert.match(controlRuntime, /export const SCHEDULED_REFRESH_FIRST_DELAY_MS = 60_000;/);
    assert.match(controlRuntime, /export const SCHEDULED_REFRESH_INTERVAL_MS = 5 \* 60_000;/);
    assert.equal(controlRuntime.match(/timer\.unref\?\.\(\)/g)?.length, 2, "both timer arms must be unref'd");

    const composeControlRuntime = findFunction(controlRuntimeAst, "composeRcsControlRuntime");
    assert.equal(identifierCalls(composeControlRuntime, "createRcsControlPlane").length, 1);
    const refreshOptions = singleOptionsObject(composeControlRuntime, "createScheduledFirefoxRefresh");
    assertPropertyAccess(propertyInitializer(refreshOptions, "refresh"), "controlPlane", "triggerFirefoxRefresh");
    assertPropertyAccess(propertyInitializer(refreshOptions, "enabled"), "options", "enabled");

    const daemonOptions = singleOptionsObject(backendAst, "composeBackendDaemon");
    const serviceList = propertyInitializer(daemonOptions, "services");
    assert.ok(ts.isArrayLiteralExpression(serviceList));
    const services = serviceList.elements.map(element => element.getText(backendAst).replace(/\s+/g, ""));
    const sidecar = services.indexOf("rcsSidecar");
    const listener = services.indexOf("rcsControlRuntime.services.listener");
    const reconciler = services.indexOf("rcsControlRuntime.services.reconciler");
    const controlPlane = services.indexOf("rcsControlRuntime.services.controlPlane");
    const scheduledRefresh = services.indexOf("rcsControlRuntime.services.scheduledRefresh");
    assert.ok(sidecar >= 0 && sidecar < listener, "sidecar must start before the event listener");
    assert.ok(listener < reconciler, "event listener must start before reconciliation");
    assert.ok(reconciler < controlPlane, "reconciliation must start before the control plane");
    assert.ok(controlPlane < scheduledRefresh, "the control plane must start before the timer that calls it");
});

test("the refresh helper, its LaunchAgent and its socket stay retired", () => {
    for (const retired of [
        "packages/rcs-sidecar/ops",
        "packages/bbd/src/rcs/RcsRefreshIpcService.ts",
        "packages/bbd/src/rcs/rcsRefreshProtocol.ts",
        "packages/bbd/src/rcs/rcsControlCoordinator.ts",
        "packages/bbd/src/rcs/rcsCookieRefresh.ts",
        "packages/bbd/src/rcs/RcsCookieRefreshService.ts"
    ]) {
        assert.equal(existsSync(new URL(`../${retired}`, import.meta.url)), false, `${retired} must stay retired`);
    }
    assert.doesNotMatch(backgroundRuntime, /rcs-refresh\.sock/);
    assert.doesNotMatch(controlRuntime, /RcsRefreshIpcService|refreshSocketPath/);
    assert.doesNotMatch(rootPackage.scripts.test, /python3|rcs-sidecar\/ops/);
});

test("operator docs describe the in-daemon refresh and how to remove the old job", () => {
    assert.match(runbook, /rcs scheduled refresh; result=applied/);
    assert.match(runbook, /launchctl bootout gui\/\$\(id -u\)\/com\.gator\.rcs-refresh/);
    assert.doesNotMatch(runbook, /rcs-refresh\.sock|credential-blind helper/);
    assert.doesNotMatch(runbook, /pick the \*\*longest\*\* `bbd-local-auth|no Gator local-auth token/);

    assert.match(prodOps, /launchctl bootout gui\/\$\(id -u\)\/com\.gator\.rcs-refresh/);
    assert.match(prodOps, /rm ~\/Library\/LaunchAgents\/com\.gator\.rcs-refresh\.plist ~\/bin\/gator-rcs-refresh\.py/);
    assert.doesNotMatch(prodOps, /tail[^\n]*gator-rcs-refresh\.log/);
});

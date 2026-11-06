import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const mainSource = readFileSync(new URL("../packages/server/src/main.ts", import.meta.url), "utf8");
const preloadSource = readFileSync(new URL("../packages/server/src/preload.ts", import.meta.url), "utf8");
const rendererBridgeChannelsSource = readFileSync(
    new URL("../packages/server/src/rendererBridgeChannels.ts", import.meta.url),
    "utf8"
);
const nativePolicySource = readFileSync(
    new URL("../packages/server/src/nativeBinaryPolicy.ts", import.meta.url),
    "utf8"
);
const helperProtocolSource = readFileSync(new URL("../packages/protocol/src/helper/index.ts", import.meta.url), "utf8");
const mainFile = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const preloadFile = ts.createSourceFile("preload.ts", preloadSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const rendererBridgeChannelsFile = ts.createSourceFile(
    "rendererBridgeChannels.ts",
    rendererBridgeChannelsSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
);

function collect(root, predicate) {
    const matches = [];
    const visit = node => {
        if (predicate(node)) matches.push(node);
        ts.forEachChild(node, visit);
    };
    visit(root);
    return matches;
}

function property(object, name) {
    const match = object.properties.find(candidate => {
        if (!ts.isPropertyAssignment(candidate) && !ts.isShorthandPropertyAssignment(candidate)) return false;
        return candidate.name.getText() === name;
    });
    assert.ok(match, `missing object property: ${name}`);
    return match;
}

function assignedProperty(object, name) {
    const match = property(object, name);
    assert.ok(ts.isPropertyAssignment(match), `${name} must have an explicit value`);
    return match;
}

const compact = source => source.replace(/\s+/g, " ").trim();

function unwrapExpression(node) {
    let current = node;
    while (
        current &&
        (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current))
    ) {
        current = current.expression;
    }
    return current;
}

function variableInitializer(sourceFile, name) {
    const declarations = collect(
        sourceFile,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
    );
    assert.equal(declarations.length, 1, `${name} must be declared exactly once`);
    const declaration = declarations[0];
    assert.ok(declaration.initializer, `${name} must have an initializer`);
    assert.ok(
        declaration.parent &&
            ts.isVariableDeclarationList(declaration.parent) &&
            (declaration.parent.flags & ts.NodeFlags.Const) !== 0,
        `${name} must remain a const binding`
    );
    return unwrapExpression(declaration.initializer);
}

function rendererBridgeChannelMember(node, sourceFile) {
    const member = unwrapExpression(node);
    assert.ok(
        member &&
            ts.isPropertyAccessExpression(member) &&
            ts.isIdentifier(member.expression) &&
            member.expression.text === "RENDERER_BRIDGE_CHANNELS" &&
            member.questionDotToken === undefined,
        "renderer IPC must use a direct RENDERER_BRIDGE_CHANNELS member"
    );
    return member.name.text;
}

function rendererBridgeChannelMap() {
    const frozen = variableInitializer(rendererBridgeChannelsFile, "RENDERER_BRIDGE_CHANNELS");
    assert.ok(
        frozen &&
            ts.isCallExpression(frozen) &&
            frozen.expression.getText(rendererBridgeChannelsFile) === "Object.freeze" &&
            frozen.arguments.length === 1,
        "renderer bridge channels must remain one frozen literal"
    );
    const object = unwrapExpression(frozen.arguments[0]);
    assert.ok(object && ts.isObjectLiteralExpression(object));
    return Object.fromEntries(
        object.properties.map(candidate => {
            assert.ok(ts.isPropertyAssignment(candidate) && ts.isIdentifier(candidate.name));
            const value = unwrapExpression(candidate.initializer);
            assert.ok(value && ts.isStringLiteral(value), `${candidate.name.text} must remain a literal channel`);
            return [candidate.name.text, value.text];
        })
    );
}

function directCall(node, sourceFile, callee, message) {
    const call = unwrapExpression(node);
    assert.ok(call && ts.isCallExpression(call) && call.expression.getText(sourceFile) === callee, message);
    return call;
}

function assertIdentifier(node, name, message) {
    const value = unwrapExpression(node);
    assert.ok(value && ts.isIdentifier(value) && value.text === name, message);
}

function assertPathJoin(call, sourceFile, expected, message) {
    const pathJoin = directCall(call, sourceFile, "path.join", message);
    assert.deepEqual(
        pathJoin.arguments.map(argument => {
            const value = unwrapExpression(argument);
            if (value && ts.isIdentifier(value)) return { identifier: value.text };
            if (value && ts.isStringLiteral(value)) return { literal: value.text };
            return { unsupported: value?.getText(sourceFile) };
        }),
        expected,
        message
    );
}

function assertConditionalNativeEnv(name, binding) {
    const properties = collect(mainFile, node => ts.isPropertyAssignment(node) && node.name.getText(mainFile) === name);
    assert.equal(properties.length, 1, `${name} must be exported exactly once`);
    assertIdentifier(properties[0].initializer, binding, `${name} must receive only ${binding}`);
    const object = properties[0].parent;
    const conditional = object.parent;
    assert.ok(
        ts.isObjectLiteralExpression(object) &&
            ts.isConditionalExpression(conditional) &&
            conditional.whenTrue === object,
        `${name} must be gated by a conditional spread`
    );
    assertIdentifier(conditional.condition, binding, `${name} must be absent unless ${binding} was verified`);
    const absent = unwrapExpression(conditional.whenFalse);
    assert.ok(
        absent && ts.isObjectLiteralExpression(absent) && absent.properties.length === 0,
        `${name} must be omitted when verification fails`
    );
}

function assertPairedMessagesHelperEnv(sourceFile) {
    const pathProperties = collect(
        sourceFile,
        node => ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "BBD_MESSAGES_HELPER_PATH"
    );
    const digestProperties = collect(
        sourceFile,
        node => ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "BBD_MESSAGES_HELPER_SHA256"
    );
    assert.equal(pathProperties.length, 1, "the helper path must be exported exactly once");
    assert.equal(digestProperties.length, 1, "the helper digest must be exported exactly once");
    assert.equal(pathProperties[0].initializer.getText(sourceFile), "messagesHelper.path");
    assert.equal(digestProperties[0].initializer.getText(sourceFile), "messagesHelper.sha256");
    assert.equal(pathProperties[0].parent, digestProperties[0].parent, "the verified helper pair must stay atomic");

    const pair = pathProperties[0].parent;
    const conditional = pair.parent;
    assert.ok(ts.isObjectLiteralExpression(pair) && pair.properties.length === 2);
    assert.ok(ts.isConditionalExpression(conditional) && conditional.whenTrue === pair);
    assertIdentifier(conditional.condition, "messagesHelper", "the helper pair must be absent unless verified");
    const absent = unwrapExpression(conditional.whenFalse);
    assert.ok(absent && ts.isObjectLiteralExpression(absent) && absent.properties.length === 0);
}

function assertPairedFaceTimeHelperEnv(sourceFile) {
    const pathProperties = collect(
        sourceFile,
        node => ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "BBD_FACETIME_NARROW_HELPER_PATH"
    );
    const digestProperties = collect(
        sourceFile,
        node => ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "BBD_FACETIME_NARROW_HELPER_SHA256"
    );
    assert.equal(pathProperties.length, 1, "the FaceTime helper path must be exported exactly once");
    assert.equal(digestProperties.length, 1, "the FaceTime helper digest must be exported exactly once");
    assert.equal(pathProperties[0].initializer.getText(sourceFile), "faceTimeNarrowHelper.path");
    assert.equal(digestProperties[0].initializer.getText(sourceFile), "faceTimeNarrowHelper.sha256");
    assert.equal(pathProperties[0].parent, digestProperties[0].parent, "the verified FaceTime pair must stay atomic");

    const pair = pathProperties[0].parent;
    const conditional = pair.parent;
    assert.ok(ts.isObjectLiteralExpression(pair) && pair.properties.length === 2);
    assert.ok(ts.isConditionalExpression(conditional) && conditional.whenTrue === pair);
    assertIdentifier(
        conditional.condition,
        "faceTimeNarrowHelper",
        "the FaceTime helper pair must be absent unless independently verified"
    );
    const absent = unwrapExpression(conditional.whenFalse);
    assert.ok(absent && ts.isObjectLiteralExpression(absent) && absent.properties.length === 0);
}

function assertMessagesHelperRuntimeSelection(source) {
    const sourceFile = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const resolver = variableInitializer(sourceFile, "messagesHelperResource");
    assert.ok(resolver && ts.isArrowFunction(resolver) && ts.isBlock(resolver.body));
    const resolverSource = compact(resolver.body.getText(sourceFile));
    const runtimeGate = variableInitializer(sourceFile, "MESSAGES_HELPER_RUNTIME_ENABLED");
    assert.ok(
        runtimeGate && runtimeGate.kind === ts.SyntaxKind.TrueKeyword,
        "the reviewed read-only helper handoff must be explicitly enabled"
    );
    const firstStatement = resolver.body.statements[0];
    assert.ok(ts.isIfStatement(firstStatement), "the explicit helper gate must run before host inspection");
    assert.equal(compact(firstStatement.expression.getText(sourceFile)), "!MESSAGES_HELPER_RUNTIME_ENABLED");
    assert.equal(
        compact(firstStatement.thenStatement.getText(sourceFile)),
        "return undefined;",
        "disabling the helper gate must still return unavailable without side effects"
    );
    assert.match(
        resolverSource,
        /process\.platform !== "darwin" \|\| process\.arch !== "arm64"/,
        "the helper must stay unavailable outside Apple Silicon macOS"
    );
    assert.match(
        resolverSource,
        /macOSMajor === undefined \|\| macOSMajor < MINIMUM_MESSAGES_HELPER_MACOS_MAJOR/,
        "the helper must stay unavailable below its minimum macOS generation"
    );
    assert.match(
        resolverSource,
        /!isSystemIntegrityProtectionDisabled\(\)/,
        "the helper must stay unavailable unless SIP is fully disabled"
    );

    const helperPaths = collect(
        resolver.body,
        node => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "helperPath"
    );
    assert.equal(helperPaths.length, 1, "the helper must have one fixed path");
    const [helperPath] = helperPaths;
    assert.ok(helperPath?.initializer);
    assertPathJoin(
        helperPath.initializer,
        sourceFile,
        [
            { identifier: "resourcesRoot" },
            { literal: "private-api" },
            { literal: "macos11" },
            { literal: "BlueBubblesHelper.dylib" }
        ],
        "the helper resolver must use only the admitted Messages payload"
    );

    const strictVerificationCalls = collect(
        resolver.body,
        node =>
            ts.isCallExpression(node) && node.expression.getText(sourceFile) === "verification.verifyPrivateApiHelper"
    );
    assert.equal(strictVerificationCalls.length, 1, "the helper must pass through its strict pinned policy once");
    assertIdentifier(strictVerificationCalls[0].arguments[0], "helperPath", "the returned path must be verified");
    assert.equal(
        collect(
            resolver.body,
            node =>
                ts.isCallExpression(node) && node.expression.getText(sourceFile) === "verification.verifyNativeBinary"
        ).length,
        0,
        "the generic native verifier must never admit an injectable helper"
    );
    assert.match(
        resolverSource,
        /return \{ path: helperPath, sha256: entry\.sha256 \};/,
        "the handoff digest must come from the same strict manifest entry as the helper path"
    );

    const minimum = variableInitializer(sourceFile, "MINIMUM_MESSAGES_HELPER_MACOS_MAJOR");
    assert.ok(minimum && ts.isNumericLiteral(minimum) && minimum.text === "26");
    const versionResolver = variableInitializer(sourceFile, "currentMacOSMajorVersion");
    assert.match(versionResolver.getText(sourceFile), /process\.getSystemVersion\(\)/);
    const sipResolver = variableInitializer(sourceFile, "isSystemIntegrityProtectionDisabled");
    assert.match(sipResolver.getText(sourceFile), /execFileSync\("\/usr\/bin\/csrutil", \["status"\]/);
    assert.match(
        sipResolver.getText(sourceFile),
        /status\.trim\(\) === "System Integrity Protection status: disabled\."/,
        "partial or custom SIP states must not be accepted"
    );
}

function assertArm64BundledRuntimeSelection(source) {
    const sourceFile = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const [resolverName, pathParts, label] of [
        ["zrokBinPath", ["macos", "daemons", "zrok", "arm64", "zrok"], "zrok"],
        ["rcsBinPath", ["macos", "daemons", "gator-rcs", "arm64", "gator-rcs"], "RCS"],
        ["videoPosterBinPath", ["macos", "tools", "gator-video-poster", "arm64", "gator-video-poster"], "video poster"]
    ]) {
        const resolver = variableInitializer(sourceFile, resolverName);
        assert.ok(resolver && ts.isArrowFunction(resolver) && ts.isBlock(resolver.body));
        const guards = collect(resolver.body, node => {
            if (!ts.isIfStatement(node)) return false;
            const condition = unwrapExpression(node.expression);
            if (!condition || !ts.isBinaryExpression(condition)) return false;
            const left = unwrapExpression(condition.left);
            const right = unwrapExpression(condition.right);
            const returned = unwrapExpression(
                ts.isReturnStatement(node.thenStatement) ? node.thenStatement.expression : undefined
            );
            return (
                condition.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
                left?.getText(sourceFile) === "process.arch" &&
                right &&
                ts.isStringLiteral(right) &&
                right.text === "arm64" &&
                returned &&
                ts.isIdentifier(returned) &&
                returned.text === "undefined"
            );
        });
        assert.equal(guards.length, 1, "both bundled runtime resolvers must fail closed outside ARM64");

        const verifiedCalls = collect(
            resolver.body,
            node => ts.isCallExpression(node) && node.expression.getText(sourceFile) === "verifiedBundledBinary"
        );
        assert.equal(verifiedCalls.length, 1, `${label} must pass through verifiedBundledBinary exactly once`);
        assert.equal(verifiedCalls[0].arguments.length, 4);
        assertIdentifier(verifiedCalls[0].arguments[0], "verification", `${label} must use the pinned generation`);
        assertIdentifier(verifiedCalls[0].arguments[1], "resourcesRoot", `${label} must use the pinned resource root`);
        assertPathJoin(
            verifiedCalls[0].arguments[2],
            sourceFile,
            pathParts.map(literal => ({ literal })),
            `${label} must use only its hard-coded ARM64 payload`
        );
        assertIdentifier(verifiedCalls[0].arguments[3], "rejections", `${label} must record a refused payload`);
    }

    assert.doesNotMatch(
        source,
        /const arch = process\.arch|"(?:x86|x64|universal)"/i,
        "the shell must not derive or name a non-ARM bundled runtime"
    );
}

test("Electron main keeps the network renderer isolated behind the reviewed preload", () => {
    assert.deepEqual(rendererBridgeChannelMap(), {
        shell: "bridge:shell",
        adminRoute: "bridge:admin-route",
        newLog: "bridge:new-log"
    });
    const browserWindows = collect(
        mainFile,
        node => ts.isNewExpression(node) && node.expression.getText(mainFile) === "BrowserWindow"
    );
    assert.equal(browserWindows.length, 1, "production must have one reviewed BrowserWindow construction site");

    const options = browserWindows[0].arguments?.[0];
    assert.ok(options && ts.isObjectLiteralExpression(options));
    const webPreferences = assignedProperty(options, "webPreferences").initializer;
    assert.ok(ts.isObjectLiteralExpression(webPreferences));

    assert.equal(assignedProperty(webPreferences, "contextIsolation").initializer.kind, ts.SyntaxKind.TrueKeyword);
    assert.equal(assignedProperty(webPreferences, "nodeIntegration").initializer.kind, ts.SyntaxKind.FalseKeyword);
    assert.equal(assignedProperty(webPreferences, "sandbox").initializer.kind, ts.SyntaxKind.TrueKeyword);
    assert.equal(
        compact(assignedProperty(webPreferences, "preload").initializer.getText(mainFile)),
        'path.join(__dirname, "preload.js")'
    );
    assert.equal(
        compact(assignedProperty(webPreferences, "devTools").initializer.getText(mainFile)),
        "!app.isPackaged",
        "DevTools stay off in the packaged renderer"
    );
    const sessionPolicyCalls = collect(
        mainFile,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            compact(node.expression.expression.getText(mainFile)) === "session.defaultSession" &&
            ["setPermissionRequestHandler", "setPermissionCheckHandler"].includes(node.expression.name.text)
    ).map(node => node.expression.name.text);
    assert.deepEqual(
        [...sessionPolicyCalls].sort(),
        ["setPermissionCheckHandler", "setPermissionRequestHandler"],
        "the dashboard session denies every web permission request and check"
    );
    const applicationMenuCalls = collect(
        mainFile,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            compact(node.expression.getText(mainFile)) === "Menu.setApplicationMenu"
    );
    assert.equal(applicationMenuCalls.length, 1, "the shell installs one reviewed application menu without a View menu");
    const registrationMethods = new Set(["handle", "handleOnce", "on", "once", "addListener", "prependListener"]);
    const ipcRegistrations = collect(
        mainFile,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "ipcMain" &&
            registrationMethods.has(node.expression.name.text)
    );
    assert.deepEqual(
        ipcRegistrations
            .map(call => ({
                method: call.expression.name.text,
                channel: rendererBridgeChannelMember(call.arguments[0], mainFile)
            }))
            .sort((left, right) => left.channel.localeCompare(right.channel)),
        [
            { method: "handle", channel: "adminRoute" },
            { method: "handle", channel: "shell" }
        ],
        "only the two closed renderer bridge request families may be registered"
    );
});

test("Electron preload exposes only the reviewed namespaced shell bridge", () => {
    const exposures = collect(
        preloadFile,
        node => ts.isCallExpression(node) && node.expression.getText(preloadFile) === "contextBridge.exposeInMainWorld"
    );
    assert.equal(exposures.length, 1);
    assert.equal(exposures[0].arguments[0]?.getText(preloadFile), '"bbShell"');

    assert.equal(exposures[0].arguments[1]?.getText(preloadFile), "bridge");
    const bridgeDeclaration = collect(
        preloadFile,
        node => ts.isVariableDeclaration(node) && node.name.getText(preloadFile) === "bridge"
    );
    assert.equal(bridgeDeclaration.length, 1);
    const frozenBridge = bridgeDeclaration[0].initializer;
    assert.ok(frozenBridge && ts.isCallExpression(frozenBridge));
    assert.equal(frozenBridge.expression.getText(preloadFile), "Object.freeze");
    const bridge = frozenBridge.arguments[0];
    assert.ok(bridge && ts.isObjectLiteralExpression(bridge));
    const bridgeProperties = bridge.properties.map(candidate => candidate.name?.getText());
    assert.deepEqual(
        bridgeProperties,
        ["shell", "adminRoute", "onLog", "offLog"],
        "preload may expose only the reviewed typed bridge methods"
    );
    assert.doesNotMatch(preloadSource, /process\.argv|localAuth|bbd-local-auth/);
    const invokeTargets = collect(
        preloadFile,
        node => ts.isCallExpression(node) && node.expression.getText(preloadFile) === "ipcRenderer.invoke"
    ).map(call => rendererBridgeChannelMember(call.arguments[0], preloadFile));
    assert.deepEqual(invokeTargets, ["shell", "adminRoute"]);
    const unreviewedSends = collect(
        preloadFile,
        node =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "ipcRenderer" &&
            ["send", "sendSync", "postMessage", "sendTo", "sendToHost"].includes(node.expression.name.text)
    );
    assert.deepEqual(unreviewedSends, [], "preload must not expose an unreviewed renderer-to-main send path");
});

test("Dock visibility uses the macOS activation policy that survives window creation", () => {
    const declarations = collect(
        mainFile,
        node => ts.isFunctionDeclaration(node) && node.name?.text === "applyDockVisibility"
    );
    assert.equal(declarations.length, 1, "Dock visibility must have one reviewed implementation");
    const implementation = declarations[0];
    assert.ok(implementation.body);

    const platformGuard = implementation.body.statements[0];
    assert.ok(
        platformGuard &&
            ts.isIfStatement(platformGuard) &&
            compact(platformGuard.expression.getText(mainFile)) === 'process.platform !== "darwin"' &&
            ts.isReturnStatement(platformGuard.thenStatement),
        "activation policy must remain macOS-only"
    );

    const policyCalls = collect(
        implementation.body,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "app.setActivationPolicy"
    );
    assert.equal(policyCalls.length, 1, "Dock visibility must set exactly one activation policy");
    assert.equal(
        compact(policyCalls[0].arguments[0]?.getText(mainFile) ?? ""),
        'hide ? "accessory" : "regular"',
        "hidden mode must use accessory policy and visible mode must restore regular policy"
    );
    assert.doesNotMatch(mainSource, /\bapp\.dock\b/, "the brittle app.dock hide/show path must stay retired");

    const productionCalls = collect(
        mainFile,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "applyDockVisibility"
    );
    assert.equal(productionCalls.length, 2, "Dock visibility must be applied once at startup and once on live updates");

    const readyChains = collect(
        mainFile,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "app.whenReady().then"
    );
    assert.equal(readyChains.length, 1, "the shell must retain one reviewed app-ready startup path");
    const readyCallback = unwrapExpression(readyChains[0].arguments[0]);
    assert.ok(readyCallback && (ts.isArrowFunction(readyCallback) || ts.isFunctionExpression(readyCallback)));
    const startupPolicyCalls = collect(
        readyCallback,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "applyDockVisibility"
    );
    const initialWindowCalls = collect(
        readyCallback,
        node =>
            ts.isCallExpression(node) &&
            node.expression.getText(mainFile) === "createWindow" &&
            node.arguments[0]?.getText(mainFile) === "port"
    );
    assert.equal(startupPolicyCalls.length, 1, "startup must apply the daemon's Dock setting exactly once");
    assert.equal(initialWindowCalls.length, 1, "startup must create one initial window");
    assert.ok(
        startupPolicyCalls[0].end < initialWindowCalls[0].pos,
        "startup must choose the activation policy before creating the initial window"
    );

    const messageListeners = collect(
        mainFile,
        node =>
            ts.isCallExpression(node) &&
            node.expression.getText(mainFile) === "child.on" &&
            node.arguments[0]?.getText(mainFile) === '"message"'
    );
    const liveSettingsListeners = messageListeners.filter(listener => {
        const callback = unwrapExpression(listener.arguments[1]);
        if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) return false;
        return (
            collect(
                callback,
                node =>
                    ts.isBinaryExpression(node) &&
                    compact(node.getText(mainFile)) === 'msg?.type === "shell-settings" && msg.shellSettings'
            ).length === 1
        );
    });
    assert.equal(liveSettingsListeners.length, 1, "live shell settings must retain one reviewed message handler");
    const liveCallback = unwrapExpression(liveSettingsListeners[0].arguments[1]);
    assert.ok(liveCallback && (ts.isArrowFunction(liveCallback) || ts.isFunctionExpression(liveCallback)));
    assert.equal(
        collect(
            liveCallback,
            node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "applyDockVisibility"
        ).length,
        1,
        "live shell-settings updates must reapply Dock visibility"
    );
});

test("Electron admits only the verified Messages helper and keeps narrow FaceTime source-only", () => {
    const verifier = variableInitializer(mainFile, "verifiedBundledBinary");
    assert.ok(verifier && ts.isArrowFunction(verifier) && ts.isBlock(verifier.body));
    const verificationCalls = collect(
        verifier.body,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "verification.verifyNativeBinary"
    );
    assert.equal(verificationCalls.length, 1, "each native path must pass through its pinned verification generation");
    assert.equal(verificationCalls[0].arguments.length, 1);
    assertIdentifier(
        verificationCalls[0].arguments[0],
        "binary",
        "verification must inspect the path that is returned"
    );
    const binaryReturns = collect(
        verifier.body,
        node => ts.isReturnStatement(node) && unwrapExpression(node.expression)?.getText(mainFile) === "binary"
    );
    assert.equal(binaryReturns.length, 1, "the verified binary path must have one return site");
    assert.ok(
        verificationCalls[0].end < binaryReturns[0].pos,
        "the binary must be verified before its path is returned"
    );
    const verificationStatement = verificationCalls[0].parent;
    const binaryReturn = binaryReturns[0];
    assert.ok(
        ts.isExpressionStatement(verificationStatement) &&
            ts.isBlock(verificationStatement.parent) &&
            binaryReturn.parent === verificationStatement.parent &&
            verificationStatement.parent.statements.indexOf(binaryReturn) ===
                verificationStatement.parent.statements.indexOf(verificationStatement) + 1,
        "verification and path return must remain adjacent in the same guarded block"
    );

    const generation = variableInitializer(mainFile, "verifiedBundledNativeResources");
    assert.ok(generation && ts.isArrowFunction(generation) && ts.isBlock(generation.body));
    const generationCalls = collect(
        generation.body,
        node =>
            ts.isCallExpression(node) &&
            node.expression.getText(mainFile) === "createNativeBinaryVerificationGeneration"
    );
    assert.equal(generationCalls.length, 1, "one immutable manifest generation must cover one daemon launch");
    assert.equal(generationCalls[0].arguments.length, 1);
    assertPathJoin(
        generationCalls[0].arguments[0],
        mainFile,
        [{ identifier: "resourcesRoot" }, { literal: "native-binary-manifest.json" }],
        "the generation must load only the bundled native manifest"
    );
    for (const resolverName of ["zrokBinPath", "rcsBinPath", "videoPosterBinPath"]) {
        const resolverCalls = collect(
            generation.body,
            node => ts.isCallExpression(node) && node.expression.getText(mainFile) === resolverName
        );
        assert.equal(resolverCalls.length, 1, `${resolverName} must consume the one pinned generation`);
        assert.equal(resolverCalls[0].arguments.length, 3);
        assertIdentifier(
            resolverCalls[0].arguments[0],
            "verification",
            `${resolverName} must use the pinned generation`
        );
        assertIdentifier(resolverCalls[0].arguments[1], "resourcesRoot", `${resolverName} must use the pinned root`);
        assertIdentifier(
            resolverCalls[0].arguments[2],
            "rejections",
            `${resolverName} must record a refused payload for the dashboard alert`
        );
    }
    const helperResolverCalls = collect(
        generation.body,
        node => ts.isCallExpression(node) && node.expression.getText(mainFile) === "messagesHelperResource"
    );
    assert.equal(helperResolverCalls.length, 1, "the Messages helper must consume the one pinned generation");
    assertIdentifier(helperResolverCalls[0].arguments[0], "verification", "the helper must use the pinned generation");
    assertIdentifier(helperResolverCalls[0].arguments[1], "resourcesRoot", "the helper must use the pinned root");

    const generationReturns = collect(generation.body, node => ts.isReturnStatement(node));
    assert.equal(
        generationReturns.length,
        2,
        "native resource resolution has one manifest-failure and one result return"
    );
    // The manifest-failure return carries only the rejections list; the result return names every resource.
    const resourceResult = generationReturns
        .map(statement => unwrapExpression(statement.expression))
        .find(expression => expression && ts.isObjectLiteralExpression(expression) && expression.properties.length > 1);
    assert.ok(resourceResult && ts.isObjectLiteralExpression(resourceResult));
    const faceTimeResource = assignedProperty(resourceResult, "faceTimeNarrowHelper");
    const unavailableFaceTime = unwrapExpression(faceTimeResource.initializer);
    assert.ok(
        unavailableFaceTime && ts.isIdentifier(unavailableFaceTime) && unavailableFaceTime.text === "undefined",
        "FaceTime helper admission must stay absent until its own exact native profile exists"
    );
    assert.doesNotMatch(
        generation.body.getText(mainFile),
        /BlueBubblesFaceTimeHelper|verifyNativeBinary\([^)]*FaceTime/i,
        "the source-only FaceTime handoff must not borrow generic binary admission"
    );

    assertArm64BundledRuntimeSelection(mainSource);
    assertMessagesHelperRuntimeSelection(mainSource);
    assertConditionalNativeEnv("BBD_ZROK_BIN", "zrokBinary");
    assertConditionalNativeEnv("BBD_RCS_BIN", "rcsBinary");
    assertConditionalNativeEnv("BBD_VIDEO_POSTER_BIN", "videoPosterBinary");
    assertPairedMessagesHelperEnv(mainFile);
    assertPairedFaceTimeHelperEnv(mainFile);
    assert.doesNotMatch(mainSource, /BBD_RESOURCES_DIR|privateApiResources/);
    assert.doesNotMatch(
        mainSource,
        /BBD_(?:ZROK|RCS|VIDEO_POSTER)_BIN:\s*[^,}]*!|BBD_MESSAGES_HELPER_(?:PATH|SHA256):\s*[^,}]*!|BBD_FACETIME_NARROW_HELPER_(?:PATH|SHA256):\s*[^,}]*!/,
        "unverified non-null assertions must not bypass the gate"
    );
});

test("the ARM64 runtime guard rejects fallback architecture selection", () => {
    assert.throws(
        () =>
            assertArm64BundledRuntimeSelection(
                mainSource.replace('if (process.arch !== "arm64") return undefined;', "")
            ),
        /both bundled runtime resolvers must fail closed outside ARM64/
    );
    assert.throws(
        () =>
            assertArm64BundledRuntimeSelection(
                mainSource.replace(
                    'path.join("macos", "daemons", "zrok", "arm64", "zrok")',
                    'path.join("macos", "daemons", "zrok", "x86", "zrok")'
                )
            ),
        /zrok must use only its hard-coded ARM64 payload/
    );
});

test("the shell's strict helper policy stays synchronized with the shared helper protocol", () => {
    const policyVersion = nativePolicySource.match(/PRIVATE_API_HELPER_PROTOCOL_VERSION\s*=\s*(\d+)/)?.[1];
    const protocolVersion = helperProtocolSource.match(/HELPER_PROTOCOL_VERSION\s*=\s*(\d+)/)?.[1];
    assert.ok(policyVersion, "native helper policy must declare an exact protocol version");
    assert.ok(protocolVersion, "shared protocol package must declare an exact helper version");
    assert.equal(policyVersion, protocolVersion);
});

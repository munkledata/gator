import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/daemonBootstrap.ts", import.meta.url), "utf8");
const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`;
const protocol = await import(moduleUrl);

const localAuthToken = "a".repeat(64);
const uiSessionToken = "b".repeat(64);
const accepted = { type: "private-bootstrap-accepted", version: 1 };

class FakeTransport {
    messageListener;
    closeListener;
    posts = [];
    starts = 0;
    closes = 0;
    throwOnStart = false;
    throwOnPostType;
    throwOnClose = false;
    onPost;

    addMessageListener(listener) {
        this.messageListener = listener;
    }

    removeMessageListener(listener) {
        if (this.messageListener === listener) this.messageListener = undefined;
    }

    addCloseListener(listener) {
        this.closeListener = listener;
    }

    removeCloseListener(listener) {
        if (this.closeListener === listener) this.closeListener = undefined;
    }

    start() {
        this.starts += 1;
        if (this.throwOnStart) throw new Error("start canary");
    }

    postMessage(message) {
        this.posts.push(message);
        if (this.throwOnPostType === message.type) throw new Error("post canary");
        this.onPost?.(message);
    }

    close() {
        this.closes += 1;
        if (this.throwOnClose) throw new Error("close canary");
    }

    emitMessage(event) {
        this.messageListener?.(event);
    }

    emitClose() {
        this.closeListener?.();
    }
}

class ManualTimers {
    callback;
    cleared = false;
    observedTimeout;
    handle = Symbol("timer");

    set(callback, timeoutMs) {
        this.callback = callback;
        this.observedTimeout = timeoutMs;
        return this.handle;
    }

    clear(handle) {
        assert.equal(handle, this.handle);
        this.cleared = true;
        this.callback = undefined;
    }

    expire() {
        const callback = this.callback;
        this.callback = undefined;
        callback?.();
    }
}

function expectHandshakeError(code) {
    return error =>
        error instanceof protocol.DaemonBootstrapHandshakeError &&
        error.code === code &&
        !error.message.includes(localAuthToken) &&
        !error.message.includes(uiSessionToken);
}

test("the parent constructs exact bounded bootstrap and transfer records", () => {
    assert.deepEqual(protocol.createDaemonPrivateBootstrap(localAuthToken, uiSessionToken), {
        type: "private-bootstrap",
        version: 1,
        localAuthToken,
        uiSessionToken
    });
    assert.deepEqual(protocol.createDaemonBootstrapPortTransfer(), {
        type: "private-bootstrap-port",
        version: 1
    });
    assert.deepEqual(protocol.createDaemonBootstrapComplete(), {
        type: "private-bootstrap-complete",
        version: 1
    });
    for (const invalid of ["a".repeat(63), "A".repeat(64), "z".repeat(64), ""]) {
        assert.throws(
            () => protocol.createDaemonPrivateBootstrap(invalid, uiSessionToken),
            /256-bit lowercase hexadecimal/
        );
        assert.throws(
            () => protocol.createDaemonPrivateBootstrap(localAuthToken, invalid),
            /256-bit lowercase hexadecimal/
        );
    }
    const transferJson = JSON.stringify(protocol.createDaemonBootstrapPortTransfer());
    assert.equal(transferJson.includes(localAuthToken), false);
    assert.equal(transferJson.includes(uiSessionToken), false);
});

test("the dedicated port carries capabilities, acknowledgement, and completion then closes", async () => {
    const transport = new FakeTransport();
    const timers = new ManualTimers();
    const order = [];
    transport.onPost = message => order.push(`post:${message.type}`);

    const pending = protocol.runDaemonPrivateBootstrapHandshake(
        transport,
        localAuthToken,
        uiSessionToken,
        {
            timers,
            onAccepted: () => order.push("accepted")
        }
    );

    assert.equal(transport.starts, 1);
    assert.equal(timers.observedTimeout, protocol.DAEMON_BOOTSTRAP_TIMEOUT_MS);
    assert.deepEqual(transport.posts, [
        { type: "private-bootstrap", version: 1, localAuthToken, uiSessionToken }
    ]);
    transport.emitMessage({ data: accepted, ports: [] });
    assert.deepEqual(transport.posts, [
        { type: "private-bootstrap", version: 1, localAuthToken, uiSessionToken },
        { type: "private-bootstrap-complete", version: 1 }
    ]);
    assert.equal(transport.closes, 0, "the parent waits for the child to close its end");
    transport.emitClose();
    await pending;

    assert.deepEqual(order, ["post:private-bootstrap", "accepted", "post:private-bootstrap-complete"]);
    assert.equal(transport.closes, 1);
    assert.equal(transport.messageListener, undefined);
    assert.equal(transport.closeListener, undefined);
    assert.equal(timers.cleared, true);
});

test("malformed acknowledgements fail closed and fixed errors never contain capabilities", async () => {
    for (const event of [
        { data: { ...accepted, extra: true }, ports: [] },
        { data: { ...accepted, version: 2 }, ports: [] },
        { data: { ...accepted, localAuthToken }, ports: [] },
        { data: accepted, ports: [{}] },
        {
            data: Object.assign(Object.create({ inherited: true }), accepted),
            ports: []
        }
    ]) {
        const transport = new FakeTransport();
        const pending = protocol.runDaemonPrivateBootstrapHandshake(
            transport,
            localAuthToken,
            uiSessionToken,
            { timers: new ManualTimers() }
        );
        transport.emitMessage(event);
        await assert.rejects(pending, expectHandshakeError("BOOTSTRAP_ACK_INVALID"));
        assert.equal(transport.closes, 1);
    }
});

test("a duplicate acknowledgement during completion fails closed", async () => {
    const transport = new FakeTransport();
    transport.onPost = message => {
        if (message.type === "private-bootstrap-complete") {
            transport.emitMessage({ data: accepted, ports: [] });
        }
    };
    const pending = protocol.runDaemonPrivateBootstrapHandshake(
        transport,
        localAuthToken,
        uiSessionToken,
        { timers: new ManualTimers() }
    );
    transport.emitMessage({ data: accepted, ports: [] });
    await assert.rejects(pending, expectHandshakeError("BOOTSTRAP_ACK_INVALID"));
    assert.equal(transport.closes, 1);
});

test("timeouts and remote closes fail closed", async () => {
    const timeoutTransport = new FakeTransport();
    const timers = new ManualTimers();
    const timedOut = protocol.runDaemonPrivateBootstrapHandshake(
        timeoutTransport,
        localAuthToken,
        uiSessionToken,
        { timers }
    );
    timers.expire();
    await assert.rejects(timedOut, expectHandshakeError("BOOTSTRAP_TIMEOUT"));
    assert.equal(timeoutTransport.closes, 1);

    const acceptedTransport = new FakeTransport();
    const acceptedTimers = new ManualTimers();
    const acceptedButNotClosed = protocol.runDaemonPrivateBootstrapHandshake(
        acceptedTransport,
        localAuthToken,
        uiSessionToken,
        { timers: acceptedTimers }
    );
    acceptedTransport.emitMessage({ data: accepted, ports: [] });
    acceptedTimers.expire();
    await assert.rejects(acceptedButNotClosed, expectHandshakeError("BOOTSTRAP_TIMEOUT"));
    assert.equal(acceptedTransport.closes, 1);

    const closedTransport = new FakeTransport();
    const closed = protocol.runDaemonPrivateBootstrapHandshake(
        closedTransport,
        localAuthToken,
        uiSessionToken,
        { timers: new ManualTimers() }
    );
    closedTransport.emitClose();
    await assert.rejects(closed, expectHandshakeError("BOOTSTRAP_PORT_FAILED"));
    assert.equal(closedTransport.closes, 1);
});

test("dedicated-port start, send, and close failures reject with fixed errors", async () => {
    for (const configure of [
        transport => {
            transport.throwOnStart = true;
        },
        transport => {
            transport.throwOnPostType = "private-bootstrap";
        }
    ]) {
        const transport = new FakeTransport();
        configure(transport);
        await assert.rejects(
            protocol.runDaemonPrivateBootstrapHandshake(
                transport,
                localAuthToken,
                uiSessionToken,
                { timers: new ManualTimers() }
            ),
            expectHandshakeError("BOOTSTRAP_PORT_FAILED")
        );
        assert.equal(transport.closes, 1);
    }

    const completeSend = new FakeTransport();
    completeSend.throwOnPostType = "private-bootstrap-complete";
    const completePending = protocol.runDaemonPrivateBootstrapHandshake(
        completeSend,
        localAuthToken,
        uiSessionToken,
        { timers: new ManualTimers() }
    );
    completeSend.emitMessage({ data: accepted, ports: [] });
    await assert.rejects(completePending, expectHandshakeError("BOOTSTRAP_PORT_FAILED"));

    const closeTransport = new FakeTransport();
    closeTransport.throwOnClose = true;
    const closePending = protocol.runDaemonPrivateBootstrapHandshake(
        closeTransport,
        localAuthToken,
        uiSessionToken,
        { timers: new ManualTimers() }
    );
    closeTransport.emitMessage({ data: accepted, ports: [] });
    closeTransport.emitClose();
    await assert.rejects(closePending, expectHandshakeError("BOOTSTRAP_PORT_FAILED"));
});

test("the bootstrap state machine has no logging seam", () => {
    assert.doesNotMatch(source, /\b(?:console|logger|logStartupError)\b/);
});

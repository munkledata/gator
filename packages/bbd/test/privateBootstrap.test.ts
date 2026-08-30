import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
    DAEMON_BOOTSTRAP_TIMEOUT_MS,
    DaemonPrivateBootstrapError,
    isDaemonBootstrapComplete,
    isDaemonBootstrapPortTransfer,
    parseDaemonPrivateBootstrap,
    receiveDaemonPrivateBootstrap,
    type BootstrapTimers,
    type StructuralParentPort,
    type StructuralPrivatePort
} from "../src/bootstrap/privateBootstrap";

type StructuralMessageEvent = { data?: unknown; ports?: unknown };
type MessageListener = (event: StructuralMessageEvent) => void;
type CloseListener = () => void;

class FakeParentPort implements StructuralParentPort {
    listener: MessageListener | undefined;
    throwOnOn = false;

    on(_event: "message", listener: MessageListener): this {
        if (this.throwOnOn) throw new Error("parent on canary");
        this.listener = listener;
        return this;
    }

    off(_event: "message", listener: MessageListener): this {
        if (this.listener === listener) this.listener = undefined;
        return this;
    }

    emit(event: StructuralMessageEvent): void {
        this.listener?.(event);
    }
}

class FakePrivatePort implements StructuralPrivatePort {
    messageListener: MessageListener | undefined;
    closeListener: CloseListener | undefined;
    posts: { type: "private-bootstrap-accepted"; version: 1 }[] = [];
    starts = 0;
    closes = 0;
    throwOnStart = false;
    throwOnPost = false;
    throwOnClose = false;

    on(event: "message", listener: MessageListener): this;
    on(event: "close", listener: CloseListener): this;
    on(event: "message" | "close", listener: MessageListener | CloseListener): this {
        if (event === "message") this.messageListener = listener as MessageListener;
        else this.closeListener = listener as CloseListener;
        return this;
    }

    off(event: "message", listener: MessageListener): this;
    off(event: "close", listener: CloseListener): this;
    off(event: "message" | "close", listener: MessageListener | CloseListener): this {
        if (event === "message" && this.messageListener === listener) this.messageListener = undefined;
        if (event === "close" && this.closeListener === listener) this.closeListener = undefined;
        return this;
    }

    postMessage(message: { type: "private-bootstrap-accepted"; version: 1 }): void {
        this.posts.push(message);
        if (this.throwOnPost) throw new Error("private post canary");
    }

    start(): void {
        this.starts += 1;
        if (this.throwOnStart) throw new Error("private start canary");
    }

    close(): void {
        this.closes += 1;
        if (this.throwOnClose) throw new Error("private close canary");
    }

    emitMessage(event: StructuralMessageEvent): void {
        this.messageListener?.(event);
    }

    emitClose(): void {
        this.closeListener?.();
    }
}

class ManualTimers implements BootstrapTimers {
    callback: (() => void) | undefined;
    cleared = false;
    observedTimeout: number | undefined;
    readonly handle = Symbol("timer");

    set(callback: () => void, timeoutMs: number): unknown {
        this.callback = callback;
        this.observedTimeout = timeoutMs;
        return this.handle;
    }

    clear(handle: unknown): void {
        assert.equal(handle, this.handle);
        this.cleared = true;
        this.callback = undefined;
    }

    expire(): void {
        const callback = this.callback;
        this.callback = undefined;
        callback?.();
    }
}

const localAuthToken = "a".repeat(64);
const uiSessionToken = "b".repeat(64);
const transfer = { type: "private-bootstrap-port", version: 1 };
const message = {
    type: "private-bootstrap",
    version: 1,
    localAuthToken,
    uiSessionToken
};
const complete = { type: "private-bootstrap-complete", version: 1 };

function expectBootstrapError(code: string): (error: unknown) => boolean {
    return error =>
        error instanceof DaemonPrivateBootstrapError &&
        error.code === code &&
        !error.message.includes(localAuthToken) &&
        !error.message.includes(uiSessionToken);
}

test("private bootstrap validators require exact versioned records and bounded capabilities", () => {
    assert.equal(isDaemonBootstrapPortTransfer(transfer), true);
    assert.equal(isDaemonBootstrapPortTransfer({ ...transfer, extra: true }), false);
    assert.equal(isDaemonBootstrapPortTransfer({ ...transfer, version: 2 }), false);

    assert.equal(isDaemonBootstrapComplete(complete), true);
    assert.equal(isDaemonBootstrapComplete({ ...complete, extra: true }), false);
    assert.equal(isDaemonBootstrapComplete({ ...complete, version: 2 }), false);

    assert.deepEqual(parseDaemonPrivateBootstrap(message), { localAuthToken, uiSessionToken });
    for (const invalid of [
        { ...message, extra: true },
        { ...message, localAuthToken: "a".repeat(63) },
        { ...message, localAuthToken: "A".repeat(64) },
        { ...message, uiSessionToken: "not-hex" },
        { ...message, version: 2 },
        Object.assign(Object.create({ inherited: true }), message)
    ]) {
        assert.equal(parseDaemonPrivateBootstrap(invalid), undefined);
    }
});

test("a standalone daemon gets no private capability and does not arm a timer", async () => {
    const timers = new ManualTimers();
    assert.equal(await receiveDaemonPrivateBootstrap(undefined, { timers }), undefined);
    assert.equal(timers.callback, undefined);
});

test("the child completes the two-way exchange and closes its port before resolving", async () => {
    const parent = new FakeParentPort();
    const privatePort = new FakePrivatePort();
    const timers = new ManualTimers();
    let resolved = false;
    const pending = receiveDaemonPrivateBootstrap(parent, { timers }).then(result => {
        resolved = true;
        assert.equal(privatePort.closes, 1, "the bootstrap port must close before backend startup continues");
        return result;
    });

    assert.equal(timers.observedTimeout, DAEMON_BOOTSTRAP_TIMEOUT_MS);
    parent.emit({ data: transfer, ports: [privatePort] });
    assert.ok(parent.listener, "the transfer listener stays armed to reject duplicates");
    assert.equal(privatePort.starts, 1);
    privatePort.emitMessage({ data: message, ports: [] });
    assert.deepEqual(privatePort.posts, [{ type: "private-bootstrap-accepted", version: 1 }]);
    assert.equal(privatePort.closes, 0);
    assert.equal(resolved, false, "the backend must wait for the parent's completion signal");

    privatePort.emitMessage({ data: complete, ports: [] });
    assert.deepEqual(await pending, { localAuthToken, uiSessionToken });
    assert.equal(resolved, true);
    assert.equal(parent.listener, undefined);
    assert.equal(privatePort.messageListener, undefined);
    assert.equal(privatePort.closeListener, undefined);
    assert.equal(timers.cleared, true);
});

test("malformed transfers close any transferred ports and fail without retry", async () => {
    for (const createEvent of [
        () => ({ data: { ...transfer, extra: true }, ports: [new FakePrivatePort()] }),
        () => ({ data: transfer, ports: [] }),
        () => ({ data: transfer, ports: [new FakePrivatePort(), new FakePrivatePort()] }),
        () => ({ data: transfer, ports: [{}] })
    ]) {
        const parent = new FakeParentPort();
        const timers = new ManualTimers();
        const event = createEvent();
        const pending = receiveDaemonPrivateBootstrap(parent, { timers });
        parent.emit(event);
        await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_TRANSFER_INVALID"));
        assert.equal(parent.listener, undefined);
        assert.equal(timers.cleared, true);
        if (Array.isArray(event.ports)) {
            for (const port of event.ports) {
                if (port instanceof FakePrivatePort) assert.equal(port.closes, 1);
            }
        }
    }
});

test("a duplicate port transfer fails closed and closes both transferred ports", async () => {
    const parent = new FakeParentPort();
    const first = new FakePrivatePort();
    const duplicate = new FakePrivatePort();
    const pending = receiveDaemonPrivateBootstrap(parent, { timers: new ManualTimers() });
    parent.emit({ data: transfer, ports: [first] });
    parent.emit({ data: transfer, ports: [duplicate] });
    await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_TRANSFER_INVALID"));
    assert.equal(first.closes, 1);
    assert.equal(duplicate.closes, 1);
});

test("malformed, nested, and duplicate capability messages fail closed", async () => {
    for (const events of [
        [{ data: { ...message, extra: "rejected" }, ports: [] }],
        [{ data: { ...message, localAuthToken: "short" }, ports: [] }],
        [{ data: message, ports: [new FakePrivatePort()] }],
        [
            { data: message, ports: [] },
            { data: message, ports: [] }
        ]
    ]) {
        const parent = new FakeParentPort();
        const privatePort = new FakePrivatePort();
        const pending = receiveDaemonPrivateBootstrap(parent, { timers: new ManualTimers() });
        parent.emit({ data: transfer, ports: [privatePort] });
        for (const event of events) privatePort.emitMessage(event);
        await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_MESSAGE_INVALID"));
        assert.equal(privatePort.closes, 1);
        assert.equal(privatePort.messageListener, undefined);
    }
});

test("malformed completion messages fail closed", async () => {
    for (const event of [
        { data: { ...complete, extra: true }, ports: [] },
        { data: { ...complete, version: 2 }, ports: [] },
        { data: complete, ports: [{}] }
    ]) {
        const parent = new FakeParentPort();
        const privatePort = new FakePrivatePort();
        const pending = receiveDaemonPrivateBootstrap(parent, { timers: new ManualTimers() });
        parent.emit({ data: transfer, ports: [privatePort] });
        privatePort.emitMessage({ data: message, ports: [] });
        privatePort.emitMessage(event);
        await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_MESSAGE_INVALID"));
        assert.equal(privatePort.closes, 1);
    }
});

test("timeouts are deterministic before transfer and during either private-port phase", async () => {
    const beforeParent = new FakeParentPort();
    const beforeTimers = new ManualTimers();
    const before = receiveDaemonPrivateBootstrap(beforeParent, { timers: beforeTimers });
    beforeTimers.expire();
    await assert.rejects(before, expectBootstrapError("BOOTSTRAP_TIMEOUT"));
    assert.equal(beforeParent.listener, undefined);

    for (const acceptCapabilities of [false, true]) {
        const parent = new FakeParentPort();
        const privatePort = new FakePrivatePort();
        const timers = new ManualTimers();
        const pending = receiveDaemonPrivateBootstrap(parent, { timers });
        parent.emit({ data: transfer, ports: [privatePort] });
        if (acceptCapabilities) privatePort.emitMessage({ data: message, ports: [] });
        timers.expire();
        await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_TIMEOUT"));
        assert.equal(privatePort.closes, 1);
        assert.equal(privatePort.messageListener, undefined);
    }
});

test("dedicated-port setup, send, remote-close, and local-close failures prevent startup", async () => {
    for (const configure of [
        (port: FakePrivatePort) => {
            port.throwOnStart = true;
        },
        (port: FakePrivatePort) => {
            port.throwOnPost = true;
        }
    ]) {
        const parent = new FakeParentPort();
        const privatePort = new FakePrivatePort();
        configure(privatePort);
        const pending = receiveDaemonPrivateBootstrap(parent, { timers: new ManualTimers() });
        parent.emit({ data: transfer, ports: [privatePort] });
        if (!privatePort.throwOnStart) privatePort.emitMessage({ data: message, ports: [] });
        await assert.rejects(pending, expectBootstrapError("BOOTSTRAP_PORT_FAILED"));
    }

    const remoteParent = new FakeParentPort();
    const remotePort = new FakePrivatePort();
    const remotePending = receiveDaemonPrivateBootstrap(remoteParent, { timers: new ManualTimers() });
    remoteParent.emit({ data: transfer, ports: [remotePort] });
    remotePort.emitClose();
    await assert.rejects(remotePending, expectBootstrapError("BOOTSTRAP_PORT_FAILED"));

    const closeParent = new FakeParentPort();
    const closePort = new FakePrivatePort();
    closePort.throwOnClose = true;
    const closePending = receiveDaemonPrivateBootstrap(closeParent, { timers: new ManualTimers() });
    closeParent.emit({ data: transfer, ports: [closePort] });
    closePort.emitMessage({ data: message, ports: [] });
    closePort.emitMessage({ data: complete, ports: [] });
    await assert.rejects(closePending, expectBootstrapError("BOOTSTRAP_PORT_FAILED"));
});

test("the child bootstrap state machine has no logging seam", () => {
    const source = readFileSync(new URL("../src/bootstrap/privateBootstrap.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /\b(?:console|logger|logBuffer)\b/);
});

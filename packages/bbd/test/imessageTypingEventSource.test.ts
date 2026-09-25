import assert from "node:assert/strict";
import { test } from "node:test";
import { IMessageTypingEventSource } from "../src/private-api/IMessageTypingEventSource";
import type { EventHandler } from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;-;+15551234567";

function makeSource(enabled: boolean) {
    const helperHandlers: EventHandler[] = [];
    const delivered: Array<{ event: string; data: Record<string, unknown> }> = [];
    const source = new IMessageTypingEventSource({
        onEvent: handler => { helperHandlers.push(handler); }
    }, enabled);
    source.onEvent((event, data) => { delivered.push({ event, data }); });
    const controller = new AbortController();
    const emit = (event: string, data: Record<string, unknown>) => {
        helperHandlers[0]!(event, data, controller.signal);
    };
    return { delivered, controller, emit };
}

test("incoming iMessage typing is default-off even when the authenticated helper emits it", () => {
    const { delivered, emit } = makeSource(false);
    emit("typing-indicator", { guid, display: true });
    assert.deepEqual(delivered, []);
});

test("incoming typing forwards only the exact normalized one-to-one event", () => {
    const { delivered, controller, emit } = makeSource(true);
    emit("started-typing", { guid, display: true });
    emit("typing-indicator", { guid: "iMessage;+;group", display: true });
    emit("typing-indicator", { guid: "SMS;-;+15551234567", display: true });
    emit("typing-indicator", { guid: `iMessage;-;${"a".repeat(1025)}`, display: true });
    emit("typing-indicator", { guid: "iMessage;-;\nrecipient", display: true });
    emit("typing-indicator", { guid, display: "true" });
    emit("typing-indicator", { guid });
    emit("typing-indicator", { guid, display: true, privateDetail: "must-not-leak" });
    assert.deepEqual(delivered, []);

    emit("typing-indicator", { guid, display: true });
    emit("typing-indicator", { guid: "any;-;+15551234567", display: false });
    assert.deepEqual(delivered, [
        { event: "typing-indicator", data: { guid, display: true } },
        { event: "typing-indicator", data: { guid: "any;-;+15551234567", display: false } }
    ]);
    controller.abort();
    emit("typing-indicator", { guid, display: false });
    assert.equal(delivered.length, 2);
});

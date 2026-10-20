import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation } from "../src/api/Operation";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { OperationRegistry } from "../src/api/registry";
import type { MessageSender } from "../src/messaging/MessageSender";
import { TestBackendHost } from "./support/TestBackendHost";

// composeOperationRegistry.ts gives every operation from buildActionOperations the messages:write
// device scope, in one place. This checks that a real composed daemon still does, so moving an
// action operation into another file or builder cannot drop the scope without a failing test.
test("every action operation keeps the messages:write device scope", async t => {
    // Building the list calls none of its dependencies, so stand-ins are enough to read the names.
    const actionNames = buildActionOperations({
        sender: {} as MessageSender,
        chatReader: { getChatByGuid: () => undefined, getParticipants: () => new Map() }
    }).map(operation => operation.name);
    assert.equal(actionNames.length, 24, "update this count when an action operation is added or removed");

    // The same spy contractCorpus.test.ts uses: it records each operation the daemon registers.
    const register = t.mock.method(OperationRegistry.prototype, "register");
    const host = await TestBackendHost.create();
    await host.close();
    const registered = new Map<string, Operation>();
    for (const call of register.mock.calls) {
        const operation = call.arguments[0] as Operation;
        registered.set(operation.name, operation);
    }

    for (const name of actionNames) {
        assert.deepEqual(registered.get(name)?.deviceScopes, ["messages:write"], `${name} keeps messages:write`);
    }
});

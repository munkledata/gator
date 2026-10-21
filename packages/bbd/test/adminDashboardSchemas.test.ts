import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { z } from "zod";
import { AdminDashboardOperations } from "@bluebubbles/admin-contract";
import type { Operation } from "../src/api/Operation";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { TestBackendHost } from "./support/TestBackendHost";

// The dashboard's browser client is moving to trusting the daemon's answers instead of checking
// their shape again (the B8-67 pilot, then B8-68). That is safe only because the daemon checks
// every successful answer against the operation's own output schema before sending it
// (src/api/execute.ts). These tests prove it for every dashboard route of a real composed daemon.
// They walk the contract map, so a new dashboard route is covered too.
const contracts = Object.entries(AdminDashboardOperations);

let host: TestBackendHost | undefined;

before(async () => {
    host = await TestBackendHost.create();
});

after(async () => {
    await host?.close();
});

function liveOperation(key: string, name: string): Operation {
    assert.ok(host, "the test daemon did not start");
    const operation = host.operationRegistry.get(name);
    assert.ok(operation, `${key}: the daemon has no operation named ${name}`);
    return operation;
}

test("every dashboard route is a registered operation that checks its contract's own output schema", () => {
    assert.equal(contracts.length, 69, "update this count when a dashboard route is added or removed");
    for (const [key, contract] of contracts) {
        const operation = liveOperation(key, contract.name);
        assert.equal(`${operation.method} ${operation.path}`, `${contract.method} ${contract.path}`, key);
        // The same object, not a look-alike: a copy could drop refinements that OpenAPI cannot show.
        assert.equal(operation.outputSchema, contract.outputSchema, `${key}: must check the contract's own schema`);
    }
});

test("for every dashboard route the daemon answers 500 contract_violation instead of sending a non-contract value", async () => {
    const logger = createConsoleLogger("dashboard-schema-test", { level: "fatal" });
    for (const [key, contract] of contracts) {
        const operation = liveOperation(key, contract.name);
        // Keep the registered output schema; replace only the input check and the handler.
        const probe = { ...operation, input: z.unknown(), handler: () => ({ notTheContract: true }) };
        const response = await executeOperation(
            probe,
            { input: {}, trusted: true },
            { logger },
            { password: "unused" }
        );
        assert.equal(response.status, 500, key);
        assert.equal(response.error?.type, "contract_violation", key);
    }
});

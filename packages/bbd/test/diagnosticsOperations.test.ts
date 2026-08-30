import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
    CLEAR_LOGS_PARTIAL_FIXTURE,
    CLEAR_LOGS_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import { buildDiagnosticsOperations } from "../src/api/operations/diagnosticsOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("diagnostics-operations-test", { level: "fatal" });

test("clear-logs operation reports exact successful memory and disk mutations", async () => {
    let memoryCalls = 0;
    let diskCalls = 0;
    let reportCalls = 0;
    const [operation] = buildDiagnosticsOperations({
        logBuffer: {
            clear: () => {
                memoryCalls += 1;
                return 7;
            }
        },
        fileLogSink: {
            purge: () => {
                diskCalls += 1;
                return { filesRemoved: 3, bytesRemoved: 81, complete: true };
            }
        },
        errorReportStore: {
            purge: () => {
                reportCalls += 1;
                return { filesRemoved: 2, bytesRemoved: 19, complete: true };
            }
        }
    });

    assert.equal(operation?.method, "DELETE");
    assert.equal(operation?.path, "/api/v1/diagnostics/logs");
    assert.equal(operation?.adminOnly, true);
    assert.deepEqual(operation?.examples?.map(example => example.output), [
        CLEAR_LOGS_SUCCESS_FIXTURE,
        CLEAR_LOGS_PARTIAL_FIXTURE
    ]);
    const response = await executeOperation(operation!, { input: {}, trusted: true }, { logger }, { password: "pw" });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, {
        memoryEntriesRemoved: 7,
        diskFilesRemoved: 5,
        diskBytesRemoved: 100,
        memoryCleared: true,
        diskCleared: true,
        complete: true
    });
    assert.equal(memoryCalls, 1);
    assert.equal(diskCalls, 1);
    assert.equal(reportCalls, 1);
});

test("clear-logs operation preserves partial truth and always attempts all three stores", async () => {
    let diskCalls = 0;
    const [memoryFailed] = buildDiagnosticsOperations({
        logBuffer: {
            clear: () => {
                throw new Error("memory unavailable");
            }
        },
        fileLogSink: {
            purge: () => {
                diskCalls += 1;
                return { filesRemoved: 2, bytesRemoved: 40, complete: true };
            }
        },
        errorReportStore: {
            purge: () => ({ filesRemoved: 1, bytesRemoved: 10, complete: true })
        }
    });

    const memoryResponse = await executeOperation(
        memoryFailed!,
        { input: {}, trusted: true },
        { logger },
        { password: "pw" }
    );
    assert.deepEqual(memoryResponse.data, {
        memoryEntriesRemoved: 0,
        diskFilesRemoved: 3,
        diskBytesRemoved: 50,
        memoryCleared: false,
        diskCleared: true,
        complete: false
    });
    assert.equal(diskCalls, 1);

    let memoryCalls = 0;
    let reportCalls = 0;
    const [diskFailed] = buildDiagnosticsOperations({
        logBuffer: {
            clear: () => {
                memoryCalls += 1;
                return 5;
            }
        },
        fileLogSink: {
            purge: () => {
                throw new Error("disk unavailable");
            }
        },
        errorReportStore: {
            purge: () => {
                reportCalls += 1;
                return { filesRemoved: 1, bytesRemoved: 10, complete: true };
            }
        }
    });
    const diskResponse = await executeOperation(
        diskFailed!,
        { input: {}, trusted: true },
        { logger },
        { password: "pw" }
    );
    assert.deepEqual(diskResponse.data, {
        memoryEntriesRemoved: 5,
        diskFilesRemoved: 1,
        diskBytesRemoved: 10,
        memoryCleared: true,
        diskCleared: false,
        complete: false
    });
    assert.equal(memoryCalls, 1);
    assert.equal(reportCalls, 1, "report cleanup still runs after the log-file purge fails");
});

test("real Fastify DELETE adapter rejects password-only callers and accepts local trust", async () => {
    let clearCalls = 0;
    let purgeCalls = 0;
    let reportPurgeCalls = 0;
    const operations = buildDiagnosticsOperations({
        logBuffer: {
            clear: () => {
                clearCalls += 1;
                return 4;
            }
        },
        fileLogSink: {
            purge: () => {
                purgeCalls += 1;
                return { filesRemoved: 1, bytesRemoved: 9, complete: false };
            }
        },
        errorReportStore: {
            purge: () => {
                reportPurgeCalls += 1;
                return { filesRemoved: 2, bytesRemoved: 11, complete: true };
            }
        }
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger,
        auth: { password: "pw", localToken: "local-token" },
        allowLocalAdmin: true
    });

    const passwordOnly = await app.inject({
        method: "DELETE",
        url: "/api/v1/diagnostics/logs",
        headers: { authorization: "Bearer pw" }
    });
    assert.equal(passwordOnly.statusCode, 403);
    assert.equal(clearCalls, 0);
    assert.equal(purgeCalls, 0);
    assert.equal(reportPurgeCalls, 0);

    const local = await app.inject({
        method: "DELETE",
        url: "/api/v1/diagnostics/logs",
        headers: { "x-bbd-local-auth": "local-token" }
    });
    assert.equal(local.statusCode, 200);
    assert.deepEqual(local.json().data, {
        memoryEntriesRemoved: 4,
        diskFilesRemoved: 3,
        diskBytesRemoved: 20,
        memoryCleared: true,
        diskCleared: false,
        complete: false
    });
    assert.equal(clearCalls, 1);
    assert.equal(purgeCalls, 1);
    assert.equal(reportPurgeCalls, 1);

    await app.close();
});

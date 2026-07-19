import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { ErrorReportStore } from "../src/errors/ErrorReportStore";
import { buildErrorReportOperations } from "../src/api/operations/errorReportOperations";
import { buildCoreOperations } from "../src/api/operations/coreOperations";

const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };

function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "errop-"));
}
function ingestOp(enabled: boolean) {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    const [op] = buildErrorReportOperations({ store, isEnabled: () => enabled });
    return { dir, op: op! };
}
const batch = { reports: [{ level: "error", message: "boom", stack: "at F", timestamp: 1 }] };

test("ingest requires auth (401 without the password)", async () => {
    const { op } = ingestOp(true);
    const r = await executeOperation(op, { input: batch }, ctx, { password: "pw" });
    assert.equal(r.status, 401);
});

test("ingest stores the batch when enabled", async () => {
    const { op, dir } = ingestOp(true);
    const r = await executeOperation(op, { input: batch, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ingested: 1 });
    assert.ok(fs.existsSync(path.join(dir, "index.json")));
});

test("ingest no-ops with disabled:true when ingestion is off", async () => {
    const { op, dir } = ingestOp(false);
    const r = await executeOperation(op, { input: batch, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ingested: 0, disabled: true });
    assert.equal(fs.existsSync(path.join(dir, "index.json")), false);
});

test("ingest rejects malformed input (400)", async () => {
    const { op } = ingestOp(true);
    const r = await executeOperation(
        op,
        { input: { reports: [{ message: 123 }] }, credential: "pw" },
        ctx,
        { password: "pw" }
    );
    assert.equal(r.status, 400);
});

test("server-info advertises supports_error_log_upload from the config toggle", async () => {
    const serverInfoOp = (errorLogIngestionEnabled: boolean) => {
        const configStore = {
            getConfig: () => ({
                enablePrivateApi: false,
                tunnelProvider: "none",
                rcsEnabled: false,
                errorLogIngestionEnabled
            })
        } as never;
        const op = buildCoreOperations({ configStore, version: "1.0.0" }).find(o => o.name === "server-info");
        assert.ok(op);
        return op;
    };
    const on = await executeOperation(serverInfoOp(true), { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal((on.data as Record<string, unknown>).supports_error_log_upload, true);
    const off = await executeOperation(serverInfoOp(false), { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal((off.data as Record<string, unknown>).supports_error_log_upload, false);
});

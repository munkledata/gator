import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { executeOperation } from "../src/api/execute";
import { buildFaceTimeOperations } from "../src/api/operations/facetimeOperations";
import { createConsoleLogger } from "../src/core/logger";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import {
    FaceTimeCallStartOutcomeUnknownError,
    FaceTimeCallStartRejectedError,
    FaceTimeCallStartUnavailableError,
    type FaceTimeCallStarter
} from "../src/private-api/FaceTimeCallStarter";

const logger = createConsoleLogger("facetime-call-start-operation-test", { level: "fatal" });
const auth = { password: "pw" };
const context = { logger };

class FakeCallStarter implements FaceTimeCallStarter {
    connected = true;
    calls: Array<{ address: string; video: boolean }> = [];
    failure: unknown;
    result: unknown = { started: true };

    isConnected(): boolean {
        return this.connected;
    }

    async startCall(input: { address: string; video: boolean }): Promise<{ started: true }> {
        this.calls.push({ ...input });
        if (this.failure !== undefined) throw this.failure;
        return this.result as { started: true };
    }
}

function callOperation(starter?: FaceTimeCallStarter, idempotency?: IdempotencyCache<unknown>) {
    return buildFaceTimeOperations({
        callStarter: starter,
        idempotency
    }).find(operation => operation.name === "start-facetime-call")!;
}

async function execute(
    starter: FaceTimeCallStarter | undefined,
    idempotency: IdempotencyCache<unknown> | undefined,
    input: unknown,
    credential = "pw"
) {
    return await executeOperation(callOperation(starter, idempotency), { input, credential }, context, auth);
}

function createDurableTestLedger(): { cache: IdempotencyCache<unknown>; cleanup: () => void } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-call-start-operation-"));
    const runtime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    return {
        cache: runtime.send,
        cleanup: () => {
            runtime.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
}

test("the FaceTime call-start route is strict, authenticated, REST-only, and replay-safe", async t => {
    const starter = new FakeCallStarter();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    const operation = callOperation(starter, ledger.cache);

    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/facetime/call");
    assert.equal(operation.auth, true);
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(
        operation.input.safeParse({ address: "+15551234567", video: true, tempGuid: "ft-call-1" }).success,
        true
    );
    assert.equal(
        operation.input.safeParse({
            addresses: ["+15551234567"],
            video: true,
            from: "+15557654321",
            tempGuid: "legacy"
        }).success,
        false
    );
    assert.equal(
        operation.input.safeParse({
            address: "+15551234567",
            video: true,
            tempGuid: "ft-call-1",
            extra: true
        }).success,
        false
    );

    const unauthenticated = await executeOperation(
        operation,
        { input: { address: "+15551234567", video: true, tempGuid: "unauthenticated" } },
        context,
        auth
    );
    assert.equal(unauthenticated.status, 401);
    assert.equal(starter.calls.length, 0);

    const first = await execute(starter, ledger.cache, {
        address: "+15551234567",
        video: true,
        tempGuid: "ft-call-1"
    });
    const replay = await execute(starter, ledger.cache, {
        address: "+15551234567",
        video: true,
        tempGuid: "ft-call-1"
    });
    assert.deepEqual(first.data, { started: true });
    assert.deepEqual(replay.data, { started: true });
    assert.deepEqual(starter.calls, [{ address: "+15551234567", video: true }]);

    const mismatched = await execute(starter, ledger.cache, {
        address: "+15557654321",
        video: true,
        tempGuid: "ft-call-1"
    });
    assert.equal(mismatched.status, 409);
    assert.equal(mismatched.error?.type, "idempotency_key_reused");
    assert.equal(starter.calls.length, 1, "a fingerprint mismatch never dispatches");
});

test("call-start validates the exact target and maps only definite pre-dispatch failures as retryable", async t => {
    const starter = new FakeCallStarter();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);

    for (const address of ["15551234567", "UPPER@example.com", "a..b@example.com", "a@example"] as const) {
        const response = await execute(starter, ledger.cache, {
            address,
            video: false,
            tempGuid: `invalid-${address}`
        });
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "facetime_call_start_invalid");
    }
    assert.equal(starter.calls.length, 0);

    starter.connected = false;
    const unavailable = await execute(starter, ledger.cache, {
        address: "person@example.com",
        video: false,
        tempGuid: "disconnected"
    });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "facetime_call_start_unavailable");

    starter.connected = true;
    starter.failure = new FaceTimeCallStartUnavailableError();
    const preDispatch = await execute(starter, ledger.cache, {
        address: "person@example.com",
        video: false,
        tempGuid: "safe-retry"
    });
    assert.equal(preDispatch.error?.type, "facetime_call_start_unavailable");
    starter.failure = undefined;
    const retried = await execute(starter, ledger.cache, {
        address: "person@example.com",
        video: false,
        tempGuid: "safe-retry"
    });
    assert.deepEqual(retried.data, { started: true });

    starter.failure = new FaceTimeCallStartRejectedError();
    const rejected = await execute(starter, ledger.cache, {
        address: "person@example.com",
        video: true,
        tempGuid: "rejected"
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.error?.type, "facetime_call_start_rejected");
});

test("post-dispatch uncertainty and malformed acknowledgements create permanent unknown tombstones", async t => {
    const starter = new FakeCallStarter();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);

    starter.failure = new FaceTimeCallStartOutcomeUnknownError();
    const unknown = await execute(starter, ledger.cache, {
        address: "+15551234567",
        video: true,
        tempGuid: "unknown"
    });
    starter.failure = undefined;
    const unknownReplay = await execute(starter, ledger.cache, {
        address: "+15551234567",
        video: true,
        tempGuid: "unknown"
    });
    assert.equal(unknown.error?.type, "facetime_call_start_outcome_unknown");
    assert.equal(unknownReplay.error?.type, "facetime_call_start_outcome_unknown");
    assert.equal(starter.calls.length, 1);

    starter.result = { started: true, callUuid: "forbidden" };
    const malformed = await execute(starter, ledger.cache, {
        address: "+15557654321",
        video: false,
        tempGuid: "malformed"
    });
    const malformedReplay = await execute(starter, ledger.cache, {
        address: "+15557654321",
        video: false,
        tempGuid: "malformed"
    });
    assert.equal(malformed.error?.type, "facetime_call_start_outcome_unknown");
    assert.equal(malformedReplay.error?.type, "facetime_call_start_outcome_unknown");
    assert.equal(starter.calls.length, 2);

    const withoutLedger = await execute(starter, undefined, {
        address: "+15559876543",
        video: false,
        tempGuid: "no-ledger"
    });
    assert.equal(withoutLedger.status, 503);
    assert.equal(withoutLedger.error?.type, "idempotency_persistence_unavailable");

    const volatileLedger = new IdempotencyCache<unknown>();
    t.after(() => volatileLedger.close());
    const volatile = await execute(starter, volatileLedger, {
        address: "+15559876543",
        video: false,
        tempGuid: "volatile"
    });
    assert.equal(volatile.error?.type, "idempotency_persistence_unavailable");
    assert.equal(starter.calls.length, 2, "no call is dispatched without a crash-safe reservation");
});

test("call-start success and unknown state remain safe across a durable ledger reopen", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-call-start-idempotency-"));
    const firstStarter = new FakeCallStarter();
    let firstRuntime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    try {
        const success = await execute(firstStarter, firstRuntime.send, {
            address: "+15551234567",
            video: true,
            tempGuid: "durable-success"
        });
        assert.deepEqual(success.data, { started: true });

        firstStarter.failure = new FaceTimeCallStartOutcomeUnknownError();
        const unknown = await execute(firstStarter, firstRuntime.send, {
            address: "person@example.com",
            video: false,
            tempGuid: "durable-unknown"
        });
        assert.equal(unknown.error?.type, "facetime_call_start_outcome_unknown");

        firstRuntime.close();
        firstRuntime = undefined;
        const persisted = new Database(path.join(directory, "send-idempotency.db"), {
            readonly: true,
            fileMustExist: true
        });
        try {
            const successRow = persisted
                .prepare("SELECT state, value_json FROM send_idempotency WHERE key = ?")
                .get("durable-success") as { state: string; value_json: string | null } | undefined;
            assert.deepEqual(successRow, {
                state: "success",
                value_json: JSON.stringify({ faceTimeCallStarted: true })
            });
            assert.equal(successRow?.value_json?.includes("+15551234567"), false);
            assert.equal(successRow?.value_json?.includes("video"), false);
        } finally {
            persisted.close();
        }

        const secondStarter = new FakeCallStarter();
        const secondRuntime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await execute(secondStarter, secondRuntime.send, {
                address: "+15551234567",
                video: true,
                tempGuid: "durable-success"
            });
            const unknownReplay = await execute(secondStarter, secondRuntime.send, {
                address: "person@example.com",
                video: false,
                tempGuid: "durable-unknown"
            });
            assert.deepEqual(replay.data, { started: true });
            assert.equal(unknownReplay.error?.type, "facetime_call_start_outcome_unknown");
            assert.equal(secondStarter.calls.length, 0, "reopened rows never dispatch again");
        } finally {
            secondRuntime.close();
        }
    } finally {
        try {
            firstRuntime?.close();
        } catch {
            // The first runtime was already closed before reopening the same database.
        }
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

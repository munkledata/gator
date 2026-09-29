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
    FaceTimeCallAnswerOutcomeUnknownError,
    FaceTimeCallAnswerRejectedError,
    FaceTimeCallAnswerUnavailableError,
    FaceTimeCallLeaveOutcomeUnknownError,
    type FaceTimeCallAnswerer,
    type FaceTimeCallLeaver
} from "../src/private-api/FaceTimeCallController";

const logger = createConsoleLogger("facetime-call-control-operation-test", { level: "fatal" });
const auth = { password: "pw" };
const context = { logger };
const CALL_UUID = "01234567-89ab-cdef-0123-456789abcdef";

class FakeAnswerer implements FaceTimeCallAnswerer {
    connected = true;
    calls: string[] = [];
    failure: unknown = new FaceTimeCallAnswerOutcomeUnknownError();

    isConnected(): boolean {
        return this.connected;
    }

    async answerCall(input: { callUuid: string }): Promise<never> {
        this.calls.push(input.callUuid);
        throw this.failure;
    }
}

class FakeLeaver implements FaceTimeCallLeaver {
    connected = true;
    calls: string[] = [];
    failure: unknown = new FaceTimeCallLeaveOutcomeUnknownError();

    isConnected(): boolean {
        return this.connected;
    }

    async leaveCall(input: { callUuid: string }): Promise<never> {
        this.calls.push(input.callUuid);
        throw this.failure;
    }
}

function operation(
    name: "answer-facetime-call" | "leave-facetime-call",
    deps: {
        answerer?: FaceTimeCallAnswerer;
        leaver?: FaceTimeCallLeaver;
        idempotency?: IdempotencyCache<unknown>;
    }
) {
    return buildFaceTimeOperations({
        callAnswerer: deps.answerer,
        callLeaver: deps.leaver,
        idempotency: deps.idempotency
    }).find(candidate => candidate.name === name)!;
}

async function execute(
    name: "answer-facetime-call" | "leave-facetime-call",
    deps: {
        answerer?: FaceTimeCallAnswerer;
        leaver?: FaceTimeCallLeaver;
        idempotency?: IdempotencyCache<unknown>;
    },
    input: unknown,
    credential = "pw"
) {
    return await executeOperation(operation(name, deps), { input, credential }, context, auth);
}

function createDurableTestLedger(): { cache: IdempotencyCache<unknown>; cleanup: () => void } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-call-control-operation-"));
    const runtime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    return {
        cache: runtime.send,
        cleanup: () => {
            runtime.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
}

test("answer and leave replace the old paths with strict authenticated REST-only bodies", async t => {
    const answerer = new FakeAnswerer();
    const leaver = new FakeLeaver();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);

    for (const [name, pathName] of [
        ["answer-facetime-call", "answer"],
        ["leave-facetime-call", "leave"]
    ] as const) {
        const candidate = operation(name, { answerer, leaver, idempotency: ledger.cache });
        assert.equal(candidate.method, "POST");
        assert.equal(candidate.path, `/api/v1/facetime/call/${pathName}`);
        assert.equal(candidate.auth, true);
        assert.equal(candidate.restOnly, true);
        assert.equal(candidate.rejectHttpQuery, true);
        assert.equal(candidate.input.safeParse({ callUuid: CALL_UUID, tempGuid: `${pathName}-1` }).success, true);
        assert.equal(candidate.input.safeParse({ uuid: CALL_UUID, tempGuid: `${pathName}-1` }).success, false);
        assert.equal(
            candidate.input.safeParse({ callUuid: CALL_UUID, tempGuid: `${pathName}-1`, extra: true }).success,
            false
        );
        const unauthenticated = await executeOperation(
            candidate,
            { input: { callUuid: CALL_UUID, tempGuid: `${pathName}-auth` } },
            context,
            auth
        );
        assert.equal(unauthenticated.status, 401);
    }
    assert.equal(answerer.calls.length, 0);
    assert.equal(leaver.calls.length, 0);
});

test("current answer and leave dispatches always become permanent outcome-unknown tombstones", async t => {
    const answerer = new FakeAnswerer();
    const leaver = new FakeLeaver();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);

    const answer = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "answer-unknown" }
    );
    const answerReplay = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "answer-unknown" }
    );
    const leave = await execute(
        "leave-facetime-call",
        { leaver, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "leave-unknown" }
    );
    const leaveReplay = await execute(
        "leave-facetime-call",
        { leaver, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "leave-unknown" }
    );

    assert.equal(answer.error?.type, "facetime_call_answer_outcome_unknown");
    assert.equal(answerReplay.error?.type, "facetime_call_answer_outcome_unknown");
    assert.equal(leave.error?.type, "facetime_call_leave_outcome_unknown");
    assert.equal(leaveReplay.error?.type, "facetime_call_leave_outcome_unknown");
    assert.deepEqual(answerer.calls, [CALL_UUID]);
    assert.deepEqual(leaver.calls, [CALL_UUID]);

    const mismatched = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: "11111111-2222-3333-4444-555555555555", tempGuid: "answer-unknown" }
    );
    assert.equal(mismatched.error?.type, "idempotency_key_reused");
    assert.equal(answerer.calls.length, 1);
});

test("even a success-looking current control adapter result is tombstoned as outcome unknown", async t => {
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    let calls = 0;
    const unsafeFutureLookingAnswerer = {
        isConnected: () => true,
        answerCall: async () => {
            calls += 1;
            return { answered: true as const };
        }
    } as unknown as FaceTimeCallAnswerer;

    const first = await execute(
        "answer-facetime-call",
        { answerer: unsafeFutureLookingAnswerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "success-looking" }
    );
    const replay = await execute(
        "answer-facetime-call",
        { answerer: unsafeFutureLookingAnswerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "success-looking" }
    );
    assert.equal(first.error?.type, "facetime_call_answer_outcome_unknown");
    assert.equal(replay.error?.type, "facetime_call_answer_outcome_unknown");
    assert.equal(calls, 1);
});

test("only definite pre-dispatch control failures release their reservation", async t => {
    const answerer = new FakeAnswerer();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);

    const invalid = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID.toUpperCase(), tempGuid: "invalid" }
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "facetime_call_answer_invalid");
    assert.equal(answerer.calls.length, 0);

    answerer.connected = false;
    const disconnected = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "disconnected" }
    );
    assert.equal(disconnected.error?.type, "facetime_call_answer_unavailable");

    answerer.connected = true;
    answerer.failure = new FaceTimeCallAnswerUnavailableError();
    const unavailable = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "safe-retry" }
    );
    assert.equal(unavailable.error?.type, "facetime_call_answer_unavailable");
    answerer.failure = new FaceTimeCallAnswerRejectedError();
    const rejected = await execute(
        "answer-facetime-call",
        { answerer, idempotency: ledger.cache },
        { callUuid: CALL_UUID, tempGuid: "safe-retry" }
    );
    assert.equal(rejected.error?.type, "facetime_call_answer_rejected");
    assert.equal(answerer.calls.length, 2, "definite refusals release the exact reservation for an explicit retry");

    const withoutLedger = await execute(
        "answer-facetime-call",
        { answerer },
        { callUuid: CALL_UUID, tempGuid: "no-ledger" }
    );
    assert.equal(withoutLedger.error?.type, "idempotency_persistence_unavailable");
    const volatileLedger = new IdempotencyCache<unknown>();
    t.after(() => volatileLedger.close());
    const volatile = await execute(
        "answer-facetime-call",
        { answerer, idempotency: volatileLedger },
        { callUuid: CALL_UUID, tempGuid: "volatile" }
    );
    assert.equal(volatile.error?.type, "idempotency_persistence_unavailable");
    assert.equal(answerer.calls.length, 2);
});

test("control outcome tombstones survive a durable ledger reopen without storing the call UUID", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-call-control-idempotency-"));
    const firstAnswerer = new FakeAnswerer();
    let firstRuntime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    try {
        const first = await execute(
            "answer-facetime-call",
            { answerer: firstAnswerer, idempotency: firstRuntime.send },
            { callUuid: CALL_UUID, tempGuid: "durable-answer" }
        );
        assert.equal(first.error?.type, "facetime_call_answer_outcome_unknown");
        firstRuntime.close();
        firstRuntime = undefined;

        const persisted = new Database(path.join(directory, "send-idempotency.db"), {
            readonly: true,
            fileMustExist: true
        });
        try {
            const row = persisted
                .prepare("SELECT state, value_json FROM send_idempotency WHERE key = ?")
                .get("durable-answer") as { state: string; value_json: string | null } | undefined;
            assert.deepEqual(row, { state: "failure", value_json: null });
            const rendered = JSON.stringify(
                persisted.prepare("SELECT * FROM send_idempotency WHERE key = ?").get("durable-answer")
            );
            assert.equal(rendered.includes(CALL_UUID), false);
        } finally {
            persisted.close();
        }

        const secondAnswerer = new FakeAnswerer();
        const secondRuntime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await execute(
                "answer-facetime-call",
                { answerer: secondAnswerer, idempotency: secondRuntime.send },
                { callUuid: CALL_UUID, tempGuid: "durable-answer" }
            );
            assert.equal(replay.error?.type, "facetime_call_answer_outcome_unknown");
            assert.equal(secondAnswerer.calls.length, 0);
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

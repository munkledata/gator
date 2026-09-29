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
    FaceTimeLinkOutcomeUnknownError,
    FaceTimeLinkRejectedError,
    FaceTimeLinkUnavailableError,
    type FaceTimeLinkCreator
} from "../src/private-api/FaceTimeLinkCreator";

const logger = createConsoleLogger("facetime-link-operation-test", { level: "fatal" });
const auth = { password: "pw" };
const context = { logger };
const LINK_ONE =
    "https://facetime.apple.com/join#v=1&p=AQEBAQEBAQEBAQEBAQEBAQ&k=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const LINK_TWO =
    "https://facetime.apple.com/join#v=1&p=AgICAgICAgICAgICAgICAg&k=AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI";

class FakeLinkCreator implements FaceTimeLinkCreator {
    connected = true;
    calls = 0;
    link = LINK_ONE;
    failure: unknown;
    waitBeforeResult?: () => Promise<void>;

    isConnected(): boolean {
        return this.connected;
    }

    async createLink(input: Record<string, never>): Promise<{ link: string }> {
        assert.deepEqual(input, {});
        this.calls += 1;
        await this.waitBeforeResult?.();
        if (this.failure !== undefined) throw this.failure;
        return { link: this.link };
    }
}

function linkOperation(creator?: FaceTimeLinkCreator, idempotency?: IdempotencyCache<unknown>) {
    const operations = buildFaceTimeOperations({
        linkCreator: creator,
        idempotency
    });
    return operations.find(operation => operation.name === "create-facetime-link")!;
}

async function execute(
    creator: FaceTimeLinkCreator | undefined,
    idempotency: IdempotencyCache<unknown> | undefined,
    input: unknown,
    credential = "pw"
) {
    return await executeOperation(linkOperation(creator, idempotency), { input, credential }, context, auth);
}

function createDurableTestLedger(): { cache: IdempotencyCache<unknown>; cleanup: () => void } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-link-operation-"));
    const runtime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    let closed = false;
    return {
        cache: runtime.send,
        cleanup: () => {
            if (closed) return;
            closed = true;
            runtime.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
}

test("the FaceTime link route is strict, authenticated, REST-only, and never replays a bearer URL", async t => {
    const creator = new FakeLinkCreator();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    const idempotency = ledger.cache;
    const operation = linkOperation(creator, idempotency);

    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/facetime/link");
    assert.equal(operation.auth, true);
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.input.safeParse({ tempGuid: "ft-link-1" }).success, true);
    assert.equal(operation.input.safeParse({ tempGuid: "ft-link-1", addresses: ["forbidden"] }).success, false);

    const unauthenticated = await executeOperation(operation, { input: { tempGuid: "ft-auth" } }, context, auth);
    assert.equal(unauthenticated.status, 401);
    assert.equal(creator.calls, 0);

    const first = await execute(creator, idempotency, { tempGuid: "ft-link-1" });
    const replay = await execute(creator, idempotency, { tempGuid: "ft-link-1" });
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { link: LINK_ONE });
    assert.equal(replay.status, 409);
    assert.equal(replay.error?.type, "facetime_link_outcome_unknown");
    assert.equal(JSON.stringify(replay).includes(LINK_ONE), false);
    assert.equal(creator.calls, 1, "the same tempGuid never creates a second link");
});

test("a concurrent waiter receives outcome-unknown without a second link dispatch or bearer replay", async t => {
    const creator = new FakeLinkCreator();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    const idempotency = ledger.cache;
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
        markStarted = resolve;
    });
    const blocked = new Promise<void>(resolve => {
        release = resolve;
    });
    creator.waitBeforeResult = async () => {
        markStarted();
        await blocked;
    };

    const ownerPromise = execute(creator, idempotency, { tempGuid: "ft-concurrent" });
    await started;
    const waiterPromise = execute(creator, idempotency, { tempGuid: "ft-concurrent" });
    release();
    const [owner, waiter] = await Promise.all([ownerPromise, waiterPromise]);

    assert.deepEqual(owner.data, { link: LINK_ONE });
    assert.equal(waiter.status, 409);
    assert.equal(waiter.error?.type, "facetime_link_outcome_unknown");
    assert.equal(JSON.stringify(waiter).includes(LINK_ONE), false);
    assert.equal(creator.calls, 1);
});

test("an unexpected error after link invocation is tombstoned as outcome-unknown", async t => {
    const creator = new FakeLinkCreator();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    const idempotency = ledger.cache;
    creator.failure = new Error("unexpected adapter failure after invocation");

    const first = await execute(creator, idempotency, { tempGuid: "ft-generic-error" });
    const replay = await execute(creator, idempotency, { tempGuid: "ft-generic-error" });

    assert.equal(first.status, 409);
    assert.equal(first.error?.type, "facetime_link_outcome_unknown");
    assert.equal(replay.status, 409);
    assert.equal(replay.error?.type, "facetime_link_outcome_unknown");
    assert.equal(creator.calls, 1, "an unexpected post-invocation error never permits redispatch");
});

test("the FaceTime link route exposes typed invalid, unavailable, rejected, and outcome-unknown results", async t => {
    const creator = new FakeLinkCreator();
    const ledger = createDurableTestLedger();
    t.after(ledger.cleanup);
    const idempotency = ledger.cache;

    const invalid = await execute(creator, idempotency, { tempGuid: "" });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "facetime_link_invalid");
    assert.equal(creator.calls, 0);

    creator.connected = false;
    const unavailable = await execute(creator, idempotency, { tempGuid: "ft-unavailable" });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "facetime_link_unavailable");
    assert.equal(creator.calls, 0);

    creator.connected = true;
    creator.failure = new FaceTimeLinkUnavailableError();
    const provenNotDispatched = await execute(creator, idempotency, { tempGuid: "ft-proven-not-dispatched" });
    assert.equal(provenNotDispatched.status, 503);
    assert.equal(provenNotDispatched.error?.type, "facetime_link_unavailable");
    assert.equal(creator.calls, 1);

    creator.failure = undefined;
    const safeRetry = await execute(creator, idempotency, { tempGuid: "ft-proven-not-dispatched" });
    assert.deepEqual(safeRetry.data, { link: LINK_ONE });
    assert.equal(creator.calls, 2, "a proven pre-dispatch failure releases only its own reservation");

    creator.failure = new FaceTimeLinkRejectedError();
    const rejected = await execute(creator, idempotency, { tempGuid: "ft-rejected" });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.error?.type, "facetime_link_rejected");
    assert.equal(creator.calls, 3);

    creator.failure = new FaceTimeLinkOutcomeUnknownError();
    const unknown = await execute(creator, idempotency, { tempGuid: "ft-unknown" });
    const unknownReplay = await execute(creator, idempotency, { tempGuid: "ft-unknown" });
    assert.equal(unknown.status, 409);
    assert.equal(unknown.error?.type, "facetime_link_outcome_unknown");
    assert.equal(unknownReplay.error?.type, "facetime_link_outcome_unknown");
    assert.equal(creator.calls, 4, "the retained unknown tombstone prevents redispatch");

    creator.failure = undefined;
    creator.link = "https://example.com/not-facetime";
    const invalidAck = await execute(creator, idempotency, { tempGuid: "ft-invalid-ack" });
    const invalidAckReplay = await execute(creator, idempotency, { tempGuid: "ft-invalid-ack" });
    assert.equal(invalidAck.error?.type, "facetime_link_outcome_unknown");
    assert.equal(invalidAckReplay.error?.type, "facetime_link_outcome_unknown");
    assert.equal(creator.calls, 5, "an invalid acknowledgement is tombstoned before it can be persisted as success");

    const noLedger = await execute(creator, undefined, { tempGuid: "ft-no-ledger" });
    assert.equal(noLedger.status, 503);
    assert.equal(noLedger.error?.type, "idempotency_persistence_unavailable");
    assert.equal(creator.calls, 5);

    const volatileLedger = new IdempotencyCache<unknown>();
    t.after(() => volatileLedger.close());
    const noDurableLedger = await execute(creator, volatileLedger, { tempGuid: "ft-volatile-ledger" });
    assert.equal(noDurableLedger.status, 503);
    assert.equal(noDurableLedger.error?.type, "idempotency_persistence_unavailable");
    assert.equal(creator.calls, 5, "an in-memory reservation can never admit link creation");
});

test("FaceTime link success markers and uncertain outcomes remain fail-closed across a durable ledger reopen", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ft-link-idempotency-"));
    const firstCreator = new FakeLinkCreator();
    let firstRuntime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory,
        ttlMs: 5 * 60_000
    });
    try {
        const success = await execute(firstCreator, firstRuntime.send, { tempGuid: "ft-durable-success" });
        assert.deepEqual(success.data, { link: LINK_ONE });

        firstCreator.failure = new FaceTimeLinkOutcomeUnknownError();
        const unknown = await execute(firstCreator, firstRuntime.send, { tempGuid: "ft-durable-unknown" });
        assert.equal(unknown.error?.type, "facetime_link_outcome_unknown");
        assert.equal(firstCreator.calls, 2);

        firstRuntime.close();
        firstRuntime = undefined;
        const persisted = new Database(path.join(directory, "send-idempotency.db"), {
            readonly: true,
            fileMustExist: true
        });
        try {
            const successRow = persisted
                .prepare("SELECT state, value_json FROM send_idempotency WHERE key = ?")
                .get("ft-durable-success") as { state: string; value_json: string | null } | undefined;
            assert.deepEqual(successRow, {
                state: "success",
                value_json: JSON.stringify({ faceTimeLinkCreated: true })
            });
            assert.equal(successRow?.value_json?.includes(LINK_ONE), false);
            assert.equal(successRow?.value_json?.includes("facetime.apple.com"), false);
        } finally {
            persisted.close();
        }

        const secondCreator = new FakeLinkCreator();
        secondCreator.link = LINK_TWO;
        const secondRuntime = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
        try {
            const replay = await execute(secondCreator, secondRuntime.send, { tempGuid: "ft-durable-success" });
            const unknownReplay = await execute(secondCreator, secondRuntime.send, {
                tempGuid: "ft-durable-unknown"
            });
            assert.equal(replay.status, 409);
            assert.equal(replay.error?.type, "facetime_link_outcome_unknown");
            assert.equal(JSON.stringify(replay).includes(LINK_ONE), false);
            assert.equal(unknownReplay.error?.type, "facetime_link_outcome_unknown");
            assert.equal(secondCreator.calls, 0, "reopened success and unknown rows never redispatch");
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

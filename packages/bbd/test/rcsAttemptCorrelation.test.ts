import { test } from "node:test";
import assert from "node:assert/strict";
import {
    createRcsAttemptCorrelation,
    exactRcsAttemptCorrelation,
    parseRcsAttemptCorrelation,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX
} from "../src/rcs/rcsAttemptCorrelation";

const ATTEMPT_A = "11111111-1111-4111-8111-111111111111";

test("RCS v2 attempt correlation round-trips the app generation and both owned identities", () => {
    const created = createRcsAttemptCorrelation("temp-✓", ATTEMPT_A, 7);

    assert.equal(created.tempGuid, "temp-✓");
    assert.equal(created.attemptGuid, ATTEMPT_A);
    assert.equal(created.clientAttemptGeneration, 7);
    assert.notEqual(created.wireTmpId, created.tempGuid, "the sidecar token is an opaque envelope");
    assert.deepEqual(parseRcsAttemptCorrelation(created.wireTmpId), {
        tempGuid: "temp-✓",
        attemptGuid: ATTEMPT_A,
        clientAttemptGeneration: 7
    });
    assert.deepEqual(exactRcsAttemptCorrelation(parseRcsAttemptCorrelation(created.wireTmpId)), {
        tempGuid: "temp-✓",
        attemptGuid: ATTEMPT_A,
        clientAttemptGeneration: 7
    });
});

test("RCS attempt correlation keeps bounded legacy temp ids but rejects malformed reserved values", () => {
    const valid = createRcsAttemptCorrelation("legacy-temp", ATTEMPT_A).wireTmpId;
    const encodedStart = valid.lastIndexOf(":") + 1;
    const prefix = valid.slice(0, encodedStart);

    assert.deepEqual(parseRcsAttemptCorrelation("legacy-temp"), { tempGuid: "legacy-temp" });
    assert.deepEqual(parseRcsAttemptCorrelation(valid), {
        tempGuid: "legacy-temp",
        attemptGuid: ATTEMPT_A
    });
    assert.equal(exactRcsAttemptCorrelation(parseRcsAttemptCorrelation(valid)), undefined);
    assert.equal(parseRcsAttemptCorrelation(7), undefined);
    assert.equal(parseRcsAttemptCorrelation(`${prefix}${"A".repeat(343)}`), undefined);
    assert.equal(parseRcsAttemptCorrelation(valid.replace(ATTEMPT_A, "not-an-attempt")), undefined);
    assert.equal(parseRcsAttemptCorrelation(`${valid}:extra`), undefined);
    assert.equal(parseRcsAttemptCorrelation("gator-rcs-attempt-v3:anything"), undefined);
    const v2 = createRcsAttemptCorrelation("modern", ATTEMPT_A, 2).wireTmpId;
    assert.equal(parseRcsAttemptCorrelation(v2.replace(":2:", ":0:")), undefined);
    assert.equal(parseRcsAttemptCorrelation(v2.replace(":2:", ":2147483648:")), undefined);
    assert.equal(parseRcsAttemptCorrelation(v2.replace(":2:", ":02:")), undefined);
});

test("RCS attempt creation mints only absent ids and rejects supplied identities it cannot preserve", () => {
    const first = createRcsAttemptCorrelation(undefined);
    const second = createRcsAttemptCorrelation("");

    assert.match(first.tempGuid, /^[0-9a-f-]{36}$/);
    assert.match(first.attemptGuid, /^[0-9a-f-]{36}$/);
    assert.notEqual(first.attemptGuid, second.attemptGuid);
    assert.equal(
        createRcsAttemptCorrelation("a".repeat(256), ATTEMPT_A).tempGuid.length,
        256,
        "the exact UTF-8 byte boundary is admitted"
    );
    assert.throws(() => createRcsAttemptCorrelation("a".repeat(257), ATTEMPT_A), /exceeds the 256-byte limit/);
    assert.throws(() => createRcsAttemptCorrelation("é".repeat(129), ATTEMPT_A), /exceeds the 256-byte limit/);
    assert.throws(() => createRcsAttemptCorrelation("\ud800", ATTEMPT_A), /well-formed Unicode/);
    assert.throws(() => createRcsAttemptCorrelation("\udc00", ATTEMPT_A), /well-formed Unicode/);
    assert.throws(() => createRcsAttemptCorrelation("temp", ""), /invalid attemptGuid/);
    assert.throws(
        () => createRcsAttemptCorrelation("temp", "11111111-1111-1111-8111-111111111111"),
        /invalid attemptGuid/
    );
    assert.equal(
        createRcsAttemptCorrelation("temp", ATTEMPT_A, RCS_CLIENT_ATTEMPT_GENERATION_MAX)
            .clientAttemptGeneration,
        RCS_CLIENT_ATTEMPT_GENERATION_MAX
    );
    assert.throws(() => createRcsAttemptCorrelation("temp", ATTEMPT_A, 0), /must be an integer/);
    assert.throws(
        () => createRcsAttemptCorrelation("temp", ATTEMPT_A, RCS_CLIENT_ATTEMPT_GENERATION_MAX + 1),
        /must be an integer/
    );
    assert.throws(() => createRcsAttemptCorrelation("temp", ATTEMPT_A, 1.5), /must be an integer/);
});

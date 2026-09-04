import { test } from "node:test";
import assert from "node:assert/strict";
import { createRcsAttemptCorrelation, parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";

const ATTEMPT_A = "11111111-1111-4111-8111-111111111111";

test("RCS attempt correlation round-trips a bounded temp guid and its owned attempt id", () => {
    const created = createRcsAttemptCorrelation("temp-✓", ATTEMPT_A);

    assert.equal(created.tempGuid, "temp-✓");
    assert.equal(created.attemptGuid, ATTEMPT_A);
    assert.notEqual(created.wireTmpId, created.tempGuid, "the sidecar token is an opaque envelope");
    assert.deepEqual(parseRcsAttemptCorrelation(created.wireTmpId), {
        tempGuid: "temp-✓",
        attemptGuid: ATTEMPT_A
    });
});

test("RCS attempt correlation keeps bounded legacy temp ids but rejects malformed reserved values", () => {
    const valid = createRcsAttemptCorrelation("legacy-temp", ATTEMPT_A).wireTmpId;
    const encodedStart = valid.lastIndexOf(":") + 1;
    const prefix = valid.slice(0, encodedStart);

    assert.deepEqual(parseRcsAttemptCorrelation("legacy-temp"), { tempGuid: "legacy-temp" });
    assert.equal(parseRcsAttemptCorrelation(7), undefined);
    assert.equal(parseRcsAttemptCorrelation(`${prefix}${"A".repeat(343)}`), undefined);
    assert.equal(parseRcsAttemptCorrelation(valid.replace(ATTEMPT_A, "not-an-attempt")), undefined);
    assert.equal(parseRcsAttemptCorrelation(`${valid}:extra`), undefined);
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
});

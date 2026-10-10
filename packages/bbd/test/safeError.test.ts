import { test } from "node:test";
import assert from "node:assert/strict";
import { formatSafeErrorMetadata, withSafeErrorCode } from "../src/core/safeError";

test("withSafeErrorCode copies a reviewed code onto the fixed error, and nothing else", () => {
    const fixed = new Error("Backup could not be saved.");
    const cause = Object.assign(new Error("EACCES: permission denied, open '/private/path'"), {
        code: "EACCES",
        errno: -13,
        path: "/private/path"
    });

    const result = withSafeErrorCode(fixed, cause);

    assert.equal(result, fixed);
    assert.equal(result.message, "Backup could not be saved.");
    assert.deepEqual(Object.keys(result), ["code"]);
    assert.equal(formatSafeErrorMetadata(result), "code=EACCES");
});

test("withSafeErrorCode ignores unreviewed and non-string codes", () => {
    const causes = [{ code: "SECRET_CODE" }, { code: 13 }, { code: { toString: () => "EACCES" } }, "EACCES", null];
    for (const cause of causes) {
        const fixed = new Error("Backup could not be saved.");
        assert.equal(withSafeErrorCode(fixed, cause), fixed);
        assert.equal(Object.hasOwn(fixed, "code"), false);
    }
});

test("withSafeErrorCode returns the same object with its class preserved", () => {
    class FixedBackupError extends Error {}
    const fixed = new FixedBackupError("Backup could not be saved.");

    const result = withSafeErrorCode(fixed, { code: "ENOSPC" });

    assert.equal(result, fixed);
    assert.ok(result instanceof FixedBackupError);
    assert.equal((result as NodeJS.ErrnoException).code, "ENOSPC");
});

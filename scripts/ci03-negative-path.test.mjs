import assert from "node:assert/strict";
import test from "node:test";

test("CI-03 hosted failure canary (intentional; never merge)", () => {
    assert.fail("intentional CI-03 negative-path canary");
});

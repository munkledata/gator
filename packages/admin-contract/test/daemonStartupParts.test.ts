import assert from "node:assert/strict";
import { test } from "node:test";
import { DAEMON_STARTUP_PARTS, parseDaemonStartupPart } from "../src/index";

test("every startup part id survives the trip from the daemon to the shell", () => {
    const ids = Object.keys(DAEMON_STARTUP_PARTS);
    assert.ok(ids.includes("unknown"), "a part the daemon could not name still has a label");
    for (const id of ids) assert.equal(parseDaemonStartupPart(id), id);
    assert.equal(Object.isFrozen(DAEMON_STARTUP_PARTS), true, "labels cannot be changed at runtime");
});

test("anything that is not one of the fixed ids becomes 'unknown'", () => {
    for (const value of ["settings2", "", 7, null, undefined, "__proto__", "toString", "constructor", ["settings"]]) {
        assert.equal(parseDaemonStartupPart(value), "unknown", `${String(value)} must not be accepted`);
    }
});

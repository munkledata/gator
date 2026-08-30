import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";

test("InMemorySecretStore round-trips and reports availability", async () => {
    const s = new InMemorySecretStore();
    assert.equal(await s.available(), true);
    assert.equal(await s.get("a"), null);
    await s.set("a", "secret");
    assert.equal(await s.get("a"), "secret");
    await s.delete("a");
    assert.equal(await s.get("a"), null);

    const off = new InMemorySecretStore(false);
    assert.equal(await off.available(), false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { nextPatch, bumpVersionFiles, VERSION_FILES } from "./bump-version.mjs";

test("VERSION_FILES covers every workspace package.json (guards against a dropped package)", () => {
    const paths = VERSION_FILES.map(u => u.pathname);
    // root package.json (not under packages/)
    assert.ok(
        paths.some(p => p.endsWith("/package.json") && !p.includes("/packages/")),
        "root package.json must be in the lockstep set"
    );
    // every workspace package that carries the shared Gator version
    for (const pkg of ["server", "ui", "bbd", "protocol"]) {
        assert.ok(
            paths.some(p => p.endsWith(`/packages/${pkg}/package.json`)),
            `packages/${pkg}/package.json must be in the lockstep set`
        );
    }
    assert.equal(VERSION_FILES.length, 5, "expected exactly 5 lockstep package.json files");
});

test("nextPatch increments the patch component", () => {
    assert.equal(nextPatch("2.0.1"), "2.0.2");
    assert.equal(nextPatch("0.0.0"), "0.0.1");
    assert.equal(nextPatch("2.9.9"), "2.9.10"); // patch just increments; no carry into minor
    assert.equal(nextPatch("10.20.30"), "10.20.31");
});

test("nextPatch rejects anything that isn't plain X.Y.Z", () => {
    for (const bad of ["2.0", "2.0.0.0", "2.0.x", "v2.0.0", "2.0.0-beta.1", "", " 2.0.0"]) {
        assert.throws(() => nextPatch(bad), /not a plain X\.Y\.Z version/);
    }
});

test("bumpVersionFiles writes the SAME bumped version to every file (lockstep)", () => {
    // Start all three deliberately OUT of sync to prove the first file is the source of truth
    // and every file ends identical — the whole point of the lockstep behavior. Mirrors the
    // real VERSION_FILES set: root + server + ui.
    const store = {
        root: JSON.stringify({ name: "gator", version: "2.0.1", private: true }, null, 2),
        server: JSON.stringify({ name: "@bluebubbles/server", version: "2.0.0" }, null, 2),
        ui: JSON.stringify({ name: "@bluebubbles/ui", version: "1.9.5" }, null, 2)
    };
    const read = f => store[f];
    const write = (f, data) => {
        store[f] = data;
    };

    const result = bumpVersionFiles(["root", "server", "ui"], read, write);

    assert.deepEqual(result, { from: "2.0.1", to: "2.0.2" });
    assert.equal(JSON.parse(store.root).version, "2.0.2");
    assert.equal(JSON.parse(store.server).version, "2.0.2"); // dragged up to match root's bump
    assert.equal(JSON.parse(store.ui).version, "2.0.2"); // dragged up too, regardless of prior value
});

test("bumpVersionFiles preserves other fields and key order", () => {
    const original = { name: "gator", version: "1.2.3", private: true, scripts: { build: "x" } };
    const store = { pkg: JSON.stringify(original, null, 2) };

    bumpVersionFiles(
        ["pkg"],
        f => store[f],
        (f, d) => {
            store[f] = d;
        }
    );

    const out = JSON.parse(store.pkg);
    assert.equal(out.version, "1.2.4");
    assert.equal(out.name, "gator");
    assert.equal(out.private, true);
    assert.deepEqual(out.scripts, { build: "x" });
    assert.deepEqual(Object.keys(out), ["name", "version", "private", "scripts"]);
});

test("bumpVersionFiles ends each file with a trailing newline", () => {
    const store = { pkg: JSON.stringify({ version: "1.0.0" }, null, 2) };
    bumpVersionFiles(
        ["pkg"],
        f => store[f],
        (f, d) => {
            store[f] = d;
        }
    );
    assert.ok(store.pkg.endsWith("}\n"));
});

test("bumpVersionFiles surfaces a malformed source version", () => {
    const store = { pkg: JSON.stringify({ version: "not-semver" }, null, 2) };
    assert.throws(
        () =>
            bumpVersionFiles(
                ["pkg"],
                f => store[f],
                () => {}
            ),
        /not a plain X\.Y\.Z version/
    );
});

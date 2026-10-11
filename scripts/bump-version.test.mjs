import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    LOCKFILE,
    VERSION_FILES,
    VERSION_TARGETS,
    nextPatch,
    updateReleaseVersion
} from "./bump-version.mjs";

test("version targets cover every shared manifest and matching lockfile entry", () => {
    const paths = VERSION_FILES.map(url => url.pathname);
    assert.ok(
        paths.some(path => path.endsWith("/package.json") && !path.includes("/packages/")),
        "root package.json must be in the lockstep set"
    );
    for (const workspace of ["server", "ui", "bbd", "admin-contract", "protocol"]) {
        assert.ok(
            paths.some(path => path.endsWith(`/packages/${workspace}/package.json`)),
            `packages/${workspace}/package.json must be in the lockstep set`
        );
        assert.ok(
            VERSION_TARGETS.some(target => target.lockKey === `packages/${workspace}`),
            `packages/${workspace} must have a package-lock target`
        );
    }
    assert.equal(VERSION_TARGETS.length, 6, "expected exactly six versioned package manifests");
});

test("the checked-in manifests and lockfile are currently in lockstep", () => {
    const versions = VERSION_FILES.map(file => JSON.parse(readFileSync(file, "utf8")).version);
    const lock = JSON.parse(readFileSync(LOCKFILE, "utf8"));
    versions.push(lock.version, ...VERSION_TARGETS.map(target => lock.packages[target.lockKey].version));
    assert.equal(new Set(versions).size, 1, `found version drift: ${versions.join(", ")}`);
});

test("nextPatch increments plain patch versions and rejects other forms", () => {
    assert.equal(nextPatch("2.0.1"), "2.0.2");
    assert.equal(nextPatch("0.0.0"), "0.0.1");
    assert.equal(nextPatch("2.9.9"), "2.9.10");
    for (const bad of ["2.0", "v2.0.0", "2.0.0-beta.1", "02.0.0", "", " 2.0.0"]) {
        assert.throws(() => nextPatch(bad), /not a plain X\.Y\.Z version/);
    }
});

function fixture({ root = "2.0.1", server = "2.0.1", ui = "2.0.1" } = {}) {
    const store = {
        root: `${JSON.stringify({ name: "gator", version: root, private: true }, null, 2)}\n`,
        server: `${JSON.stringify({ name: "@bluebubbles/server", version: server }, null, 2)}\n`,
        ui: `${JSON.stringify({ name: "@bluebubbles/ui", version: ui }, null, 2)}\n`,
        lock: `${JSON.stringify(
            {
                name: "gator",
                version: root,
                lockfileVersion: 3,
                packages: {
                    "": { name: "gator", version: root },
                    "packages/server": { name: "@bluebubbles/server", version: server },
                    "packages/ui": { name: "@bluebubbles/ui", version: ui }
                }
            },
            null,
            2
        )}\n`
    };
    const writes = [];
    return {
        store,
        writes,
        options: {
            targets: [
                { file: "root", lockKey: "" },
                { file: "server", lockKey: "packages/server" },
                { file: "ui", lockKey: "packages/ui" }
            ],
            lockFile: "lock",
            read: file => store[file],
            write: (file, value) => {
                writes.push(file);
                store[file] = value;
            }
        }
    };
}

test("release:version updates every manifest and package-lock entry in lockstep", () => {
    const { store, writes, options } = fixture();
    const result = updateReleaseVersion(options);

    assert.deepEqual(result, { from: "2.0.1", to: "2.0.2", changedFiles: 4 });
    assert.deepEqual(writes, ["root", "server", "ui", "lock"]);
    for (const file of ["root", "server", "ui"]) {
        const manifest = JSON.parse(store[file]);
        assert.equal(manifest.version, "2.0.2");
        assert.ok(store[file].endsWith("}\n"));
    }
    const lock = JSON.parse(store.lock);
    assert.equal(lock.version, "2.0.2");
    assert.equal(lock.packages[""].version, "2.0.2");
    assert.equal(lock.packages["packages/server"].version, "2.0.2");
    assert.equal(lock.packages["packages/ui"].version, "2.0.2");
});

test("release:version accepts an explicit higher version and preserves unrelated fields", () => {
    const { store, options } = fixture();
    const result = updateReleaseVersion({ ...options, requestedVersion: "3.0.0" });

    assert.deepEqual(result, { from: "2.0.1", to: "3.0.0", changedFiles: 4 });
    assert.equal(JSON.parse(store.root).private, true);
    assert.equal(JSON.parse(store.lock).lockfileVersion, 3);
});

test("repeating an already-applied explicit version is a no-op", () => {
    const { writes, options } = fixture({ root: "2.0.1", server: "2.0.1", ui: "2.0.1" });
    const result = updateReleaseVersion({ ...options, requestedVersion: "2.0.1" });

    assert.deepEqual(result, { from: "2.0.1", to: "2.0.1", changedFiles: 0 });
    assert.deepEqual(writes, []);
});

// The real manifests are not all formatted alike: packages/ui uses 4-space indentation and
// packages/admin-contract keeps short arrays on one line. These two fixtures copy those shapes.
const FOUR_SPACE_UI = `${JSON.stringify(
    { name: "@bluebubbles/ui", version: "2.0.1", scripts: { test: "vitest run" } },
    null,
    4
)}\n`;
const COMPACT_ARRAY_SERVER = `{
  "name": "@bluebubbles/server",
  "version": "2.0.1",
  "typesVersions": {
    "*": {
      "shell": ["src/shell.ts"]
    }
  },
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "24.19.0"
    }
  }
}
`;

test("release:version changes only version values and keeps each manifest's formatting", () => {
    const { store, options } = fixture();
    store.ui = FOUR_SPACE_UI;
    store.server = COMPACT_ARRAY_SERVER;
    const originals = { root: store.root, server: store.server, ui: store.ui };

    updateReleaseVersion(options);

    for (const file of ["root", "server", "ui"]) {
        assert.equal(store[file], originals[file].replace('"version": "2.0.1"', '"version": "2.0.2"'));
    }
    assert.equal(JSON.parse(store.lock).version, "2.0.2");
});

test("repeating the current version keeps mixed-format manifests untouched", () => {
    const { store, writes, options } = fixture();
    store.ui = FOUR_SPACE_UI;
    store.server = COMPACT_ARRAY_SERVER;

    const result = updateReleaseVersion({ ...options, requestedVersion: "2.0.1" });

    assert.deepEqual(result, { from: "2.0.1", to: "2.0.1", changedFiles: 0 });
    assert.deepEqual(writes, []);
});

test("release:version refuses, without writing, a manifest whose first version line is not the top-level key", () => {
    const { store, writes, options } = fixture();
    store.server = `{
  "name": "@bluebubbles/server",
  "engines": {
    "version": "2.0.1"
  },
  "version": "2.0.1"
}
`;

    assert.throws(() => updateReleaseVersion(options), /could not change only the top-level version/);
    assert.deepEqual(writes, []);
});

test("a dry run on the real manifests changes only version lines", () => {
    // Uses the real files read-only: writes are captured in memory, never saved.
    const rendered = new Map();
    updateReleaseVersion({ requestedVersion: "999.0.0", write: (file, text) => rendered.set(String(file), text) });

    assert.equal(rendered.size, 7, "expected the six manifests and the lockfile to change");
    for (const [file, text] of rendered) {
        const before = readFileSync(new URL(file), "utf8").split("\n");
        const after = text.split("\n");
        assert.equal(after.length, before.length, `${file} gained or lost lines`);
        for (const [index, line] of after.entries()) {
            if (line === before[index]) continue;
            assert.ok(line.includes('"version": "999.0.0"'), `${file} line ${index + 1} changed: ${line}`);
        }
    }
});

test("release:version validates every target before writing anything", () => {
    const { store, writes, options } = fixture();
    store.lock = JSON.stringify({ name: "gator", version: "2.0.1", lockfileVersion: 3 });

    assert.throws(() => updateReleaseVersion(options), /has no packages map/);
    assert.deepEqual(writes, [], "a malformed lockfile must not leave a partial manifest update");
});

test("release:version rejects starting drift, including an ahead target, without writing", () => {
    const { store, writes, options } = fixture({ server: "3.0.0" });
    const originals = { ...store };

    assert.throws(
        () => updateReleaseVersion(options),
        /starting versions are out of lockstep with 2\.0\.1: .*server=3\.0\.0/
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(store, originals);
});

test("release:version restores every attempted file after a one-shot write failure", () => {
    const { store, options } = fixture();
    const originals = { ...store };
    const attempted = [];
    const writeError = new Error("simulated second write failure");
    let writeCount = 0;
    options.write = (file, value) => {
        attempted.push(file);
        writeCount += 1;
        if (writeCount === 2) throw writeError;
        store[file] = value;
    };

    let caught;
    try {
        updateReleaseVersion(options);
    } catch (error) {
        caught = error;
    }

    assert.equal(caught, writeError, "a successful rollback must preserve the original write error");
    assert.deepEqual(attempted, ["root", "server", "server", "root"]);
    assert.deepEqual(store, originals);
});

test("release:version reports the write and rollback errors while restoring the other files", () => {
    const { store, options } = fixture();
    const originalRoot = store.root;
    const writeError = new Error("simulated write failure");
    const rollbackError = new Error("simulated rollback failure");
    let writeCount = 0;
    options.write = (file, value) => {
        writeCount += 1;
        if (writeCount === 2) {
            store[file] = value;
            throw writeError;
        }
        if (writeCount === 3) throw rollbackError;
        store[file] = value;
    };

    let caught;
    try {
        updateReleaseVersion(options);
    } catch (error) {
        caught = error;
    }

    assert.ok(caught instanceof AggregateError);
    assert.deepEqual(caught.errors, [writeError, rollbackError]);
    assert.equal(store.root, originalRoot, "rollback must continue after another restoration fails");
});

test("release:version rejects malformed versions and version downgrades", () => {
    const { writes, options } = fixture();
    assert.throws(
        () => updateReleaseVersion({ ...options, requestedVersion: "2.0.0-beta.1" }),
        /not a plain X\.Y\.Z version/
    );
    assert.throws(
        () => updateReleaseVersion({ ...options, requestedVersion: "1.9.9" }),
        /refusing to move backwards/
    );
    assert.deepEqual(writes, []);
});

test("release:version handles SemVer components beyond JavaScript's safe-integer limit exactly", () => {
    assert.equal(nextPatch("1.2.9007199254740993"), "1.2.9007199254740994");

    const { writes, options } = fixture();
    assert.throws(
        () => updateReleaseVersion({ ...options, requestedVersion: "1.9007199254740993.0" }),
        /refusing to move backwards/
    );
    assert.deepEqual(writes, []);
});

test("ordinary build and publish entry points cannot invoke the version mutator", () => {
    const packageFiles = [
        new URL("../package.json", import.meta.url),
        new URL("../packages/server/package.json", import.meta.url),
        new URL("../packages/ui/package.json", import.meta.url),
        new URL("../packages/bbd/package.json", import.meta.url),
        new URL("../packages/admin-contract/package.json", import.meta.url),
        new URL("../packages/protocol/package.json", import.meta.url)
    ];
    const mutatorReferences = [];
    for (const file of packageFiles) {
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
            if (/bump-version\.mjs|npm\s+version|release:version/.test(command)) {
                mutatorReferences.push(`${pkg.name}:${name}`);
            }
        }
    }
    assert.deepEqual(mutatorReferences, ["gator:release:version"]);
});

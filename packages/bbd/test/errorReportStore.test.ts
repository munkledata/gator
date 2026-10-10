import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ErrorReportStore } from "../src/errors/ErrorReportStore";
import { composeErrorReports } from "../src/errors/composeErrorReports";
import { fingerprintReport } from "../src/errors/fingerprint";

function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "errstore-"));
}
function readIndex(dir: string): any {
    return JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
}

function activeCategoryPath(dir: string, fingerprint: string, index: any = readIndex(dir)): string {
    const entry = index.categories[fingerprint];
    assert.ok(entry, `missing index entry for ${fingerprint}`);
    const fileName = typeof entry.sampleFile === "string" ? entry.sampleFile : `${fingerprint}.jsonl`;
    return path.join(dir, "categories", fileName);
}

function categoryFilesForFingerprint(dir: string, fingerprint: string): string[] {
    return fs
        .readdirSync(path.join(dir, "categories"))
        .filter(
            fileName => fileName === `${fingerprint}.jsonl` || fileName.startsWith(`v1-${fingerprint.toLowerCase()}-`)
        );
}

type PrivateKeyLabel =
    | "PRIVATE KEY"
    | "RSA PRIVATE KEY"
    | "EC PRIVATE KEY"
    | "DSA PRIVATE KEY"
    | "OPENSSH PRIVATE KEY"
    | "ENCRYPTED PRIVATE KEY"
    | "PGP PRIVATE KEY BLOCK";

function privateKeyBlock(label: PrivateKeyLabel, body: string, endLabel: PrivateKeyLabel | null = label): string {
    const begin = ["-----BEGIN ", label, "-----"].join("");
    if (endLabel === null) return `${begin}\n${body}`;
    return `${begin}\n${body}\n${["-----END ", endLabel, "-----"].join("")}`;
}

function compactJwt(algorithm: string, claim: string, signature: string): string {
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    return `${encode({ alg: algorithm, typ: "JWT" })}.${encode({ claim })}.${Buffer.from(signature, "utf8").toString(
        "base64url"
    )}`;
}

function repeatToLength(seed: string, length: number): string {
    return seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
}

function prefixedCredentials(): Array<{ token: string; body: string }> {
    const credential = (prefixParts: string[], body: string) => ({
        token: `${prefixParts.join("")}${body}`,
        body
    });

    return [
        credential(["AK", "IA"], repeatToLength("A1B2C3D4", 16)),
        credential(["AS", "IA"], repeatToLength("Z9Y8X7W6", 16)),
        ...["p", "o", "u", "s", "r"].map((kind, index) =>
            credential(["gh", `${kind}_`], repeatToLength(`Github${index}`, 36))
        ),
        credential(["AI", "za"], repeatToLength("Google9_Key-", 35)),
        ...["a", "b", "p", "r", "s"].map((kind, index) =>
            credential(["xox", `${kind}-`], repeatToLength(`Slack-${index}-`, 12))
        )
    ];
}

test("ingest writes a per-fingerprint jsonl + a consistent index.json, grouping like errors", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const n = store.ingest(
        [
            {
                level: "error",
                message: "boom at 5",
                stack: "at Foo (app:1:1)",
                tag: "ui",
                timestamp: 100
            },
            {
                level: "error",
                message: "boom at 9",
                stack: "at Foo (app:2:2)",
                tag: "ui",
                timestamp: 200
            }
        ],
        { appVersion: "1.0.0", platform: "android" }
    );
    assert.equal(n, 2);

    const index = readIndex(dir);
    const fps = Object.keys(index.categories);
    assert.equal(fps.length, 1); // same normalized message + frame → one bucket
    const entry = index.categories[fps[0]!];
    assert.equal(entry.count, 2);
    assert.equal(entry.firstSeen, 100);
    assert.equal(entry.lastSeen, 200);
    assert.equal(index.total, 2);
    const categoryPath = activeCategoryPath(dir, fps[0]!, index);

    const jsonl = fs.readFileSync(categoryPath, "utf8").trim().split("\n");
    assert.equal(jsonl.length, 2);
    assert.equal(JSON.parse(jsonl[0]!).client.appVersion, "1.0.0");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, "categories")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, "index.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(categoryPath).mode & 0o777, 0o600);
});

test("server redaction runs before fingerprinting and persistence", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const canaries = [
        "password-canary",
        "bearer-canary",
        "query-canary",
        "cookie-canary",
        "alice@example.invalid",
        "/Users/Alice/private-folder/file.ts",
        "C:\\Users\\Alice\\private-folder\\file.ts",
        "device-secret-canary",
        "json-access-token-canary",
        "google-cookie-canary",
        "client-secret-canary",
        "private-key-canary",
        "webhook-secret-canary",
        "private-message-canary",
        "message-content-canary",
        "attachment-path-canary",
        "body-canary",
        "payload-canary"
    ];
    const report = {
        level: "error",
        message:
            "request failed password=password-canary at " +
            "https://example.invalid/private?token=query-canary for alice@example.invalid " +
            "private_message=private-message-canary " +
            '"message_content":"message-content-canary"',
        stack:
            "Error: failed\n" +
            "    at send (/Users/Alice/private-folder/file.ts:10:2)\n" +
            "    at windows (C:\\Users\\Alice\\private-folder\\file.ts:11:3)\n" +
            "Authorization: Bearer bearer-canary\n" +
            "attachment_path=attachment-path-canary body=body-canary",
        tag: "cookie=cookie-canary payload=payload-canary",
        timestamp: 10,
        meta:
            'token=query-canary {"access_token":"' +
            ["json-access-token", "canary"].join("-") +
            '","SAPISID":"' +
            ["google-cookie", "canary"].join("-") +
            '","private_key":"private-key-canary",' +
            '"webhook_secret":"webhook-secret-canary"}'
    };

    assert.equal(
        store.ingest([report], {
            deviceModel: 'secret=device-secret-canary {"client_secret":"client-secret-canary"}'
        }),
        1
    );

    const persisted = [
        fs.readFileSync(path.join(dir, "index.json"), "utf8"),
        ...fs
            .readdirSync(path.join(dir, "categories"))
            .map(file => fs.readFileSync(path.join(dir, "categories", file), "utf8"))
    ].join("\n");
    for (const canary of canaries)
        assert.doesNotMatch(persisted, new RegExp(canary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(persisted, /\[redacted(?:-url|-authorization|-email|-path)?\]/);

    const persistedFingerprint = Object.keys(readIndex(dir).categories)[0];
    assert.notEqual(
        persistedFingerprint,
        fingerprintReport(report).fingerprint,
        "the category must derive from the server-redacted report, not the raw credential text"
    );
});

test("complete, truncated, and mismatched private-key blocks are redacted before fingerprinting and persistence", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const bodies = {
        generic: "GENERIC_PEM_BODY_CANARY_69c2",
        rsa: "RSA_PEM_BODY_CANARY_17d4",
        ec: "EC_PEM_BODY_CANARY_48aa",
        openssh: "OPENSSH_PEM_BODY_CANARY_b329",
        encrypted: "ENCRYPTED_PEM_BODY_CANARY_1d0f",
        dsa: "DSA_PEM_BODY_CANARY_9c30",
        pgp: "PGP_PEM_BODY_CANARY_b615"
    };
    const blocks = {
        generic: privateKeyBlock("PRIVATE KEY", bodies.generic),
        rsa: privateKeyBlock("RSA PRIVATE KEY", bodies.rsa),
        ec: privateKeyBlock("EC PRIVATE KEY", bodies.ec, null),
        openssh: privateKeyBlock("OPENSSH PRIVATE KEY", bodies.openssh),
        encrypted: privateKeyBlock("ENCRYPTED PRIVATE KEY", bodies.encrypted),
        dsa: privateKeyBlock("DSA PRIVATE KEY", bodies.dsa, null),
        pgp: privateKeyBlock("PGP PRIVATE KEY BLOCK", bodies.pgp, "PRIVATE KEY")
    };
    const report = {
        level: "error",
        message: `provider failed\n${blocks.generic}\nordinary message suffix survives`,
        stack: `${blocks.openssh}\nat SafeFrame (app:1:1)`,
        tag: `${blocks.encrypted}\nordinary tag suffix survives`,
        timestamp: 10,
        meta: `${blocks.rsa}\nordinary meta suffix survives`
    };

    assert.equal(
        store.ingest([report], {
            osVersion: `${blocks.ec}\nTRUNCATED_EC_SUFFIX_MUST_NOT_SURVIVE`,
            deviceModel: `${blocks.dsa}\nTRUNCATED_DSA_SUFFIX_MUST_NOT_SURVIVE`,
            platform: `${blocks.pgp}\nMISMATCHED_PGP_SUFFIX_MUST_NOT_SURVIVE`
        }),
        1
    );

    const persisted = [
        fs.readFileSync(path.join(dir, "index.json"), "utf8"),
        ...fs
            .readdirSync(path.join(dir, "categories"))
            .map(file => fs.readFileSync(path.join(dir, "categories", file), "utf8"))
    ].join("\n");
    for (const body of Object.values(bodies)) {
        assert.equal(persisted.includes(body), false, "PEM body bytes must not persist");
    }
    for (const block of Object.values(blocks)) {
        assert.equal(persisted.includes(block.split("\n")[0]!), false, "PEM begin markers must not persist");
    }
    assert.match(persisted, /\[redacted-private-key\]/);
    assert.match(persisted, /ordinary message suffix survives/);
    assert.match(persisted, /ordinary meta suffix survives/);
    assert.match(persisted, /ordinary tag suffix survives/);
    assert.match(persisted, /at SafeFrame/);
    assert.doesNotMatch(persisted, /TRUNCATED_EC_SUFFIX_MUST_NOT_SURVIVE/);
    assert.doesNotMatch(persisted, /TRUNCATED_DSA_SUFFIX_MUST_NOT_SURVIVE/);
    assert.doesNotMatch(persisted, /MISMATCHED_PGP_SUFFIX_MUST_NOT_SURVIVE/);

    const persistedFingerprint = Object.keys(readIndex(dir).categories)[0];
    assert.notEqual(
        persistedFingerprint,
        fingerprintReport(report).fingerprint,
        "the category must derive from the PEM-redacted report"
    );
});

test("standalone and VAPID compact JWTs are redacted before fingerprinting and persistence", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const standalone = compactJwt("RS256", "FCM_ASSERTION_CLAIM_CANARY_2cb9", "FCM_ASSERTION_SIGNATURE_CANARY_26d8");
    const vapid = compactJwt("ES256", "VAPID_CLAIM_CANARY_74e1", "VAPID_SIGNATURE_CANARY_b172");
    const report = {
        level: "error",
        message: `assertion failed ${standalone}; ordinary message suffix survives`,
        stack: "at TokenExchange (app:2:1)",
        timestamp: 10,
        meta: `provider said vapid t=${vapid}, k=public-key; ordinary meta suffix survives`
    };

    assert.equal(store.ingest([report]), 1);

    const persisted = [
        fs.readFileSync(path.join(dir, "index.json"), "utf8"),
        ...fs
            .readdirSync(path.join(dir, "categories"))
            .map(file => fs.readFileSync(path.join(dir, "categories", file), "utf8"))
    ].join("\n");
    for (const token of [standalone, vapid]) {
        for (const segment of token.split(".")) {
            assert.equal(persisted.includes(segment), false, "no compact-JWT segment may persist");
        }
    }
    assert.match(persisted, /\[redacted-jwt\]/);
    assert.match(persisted, /ordinary message suffix survives/);
    assert.match(persisted, /ordinary meta suffix survives/);

    const persistedFingerprint = Object.keys(readIndex(dir).categories)[0];
    assert.notEqual(
        persistedFingerprint,
        fingerprintReport(report).fingerprint,
        "the category must derive from the compact-JWT-redacted report"
    );
});

test("standalone prefix-identifiable credentials are redacted before fingerprinting and persistence", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const credentials = prefixedCredentials();
    const tokens = credentials.map(({ token }) => token);
    const ordinary = "AKIA-short xoxa-short ghp_example";
    const report = {
        level: `error ${tokens[0]} ordinary level suffix survives`,
        message: `before ${tokens.slice(1, 4).join(" / ")} ordinary message suffix survives`,
        stack: `at Prefix (${tokens.slice(4, 7).join(";")}) ordinary stack suffix survives`,
        tag: `${tokens[7]} ordinary tag suffix survives`,
        timestamp: 10,
        meta: `${tokens.slice(8, 10).join(" ")} ordinary meta suffix survives`
    };

    assert.equal(
        store.ingest([report], {
            appVersion: `${tokens[10]} ordinary version suffix survives`,
            platform: `${tokens[11]} ordinary platform suffix survives`,
            deviceModel: `${tokens[12]} ${ordinary}`
        }),
        1
    );

    const persisted = [
        fs.readFileSync(path.join(dir, "index.json"), "utf8"),
        ...fs
            .readdirSync(path.join(dir, "categories"))
            .map(file => fs.readFileSync(path.join(dir, "categories", file), "utf8"))
    ].join("\n");
    for (const { token, body } of credentials) {
        assert.equal(persisted.includes(token), false, "the full credential must not persist");
        assert.equal(persisted.includes(body), false, "the credential body must not persist");
    }
    assert.match(persisted, /\[redacted-credential\]/);
    for (const suffix of [
        "ordinary level suffix survives",
        "ordinary message suffix survives",
        "ordinary stack suffix survives",
        "ordinary tag suffix survives",
        "ordinary meta suffix survives",
        "ordinary version suffix survives",
        "ordinary platform suffix survives",
        ordinary
    ]) {
        assert.match(persisted, new RegExp(suffix));
    }

    const persistedFingerprint = Object.keys(readIndex(dir).categories)[0];
    assert.notEqual(
        persistedFingerprint,
        fingerprintReport(report).fingerprint,
        "the category must derive from the prefix-credential-redacted report"
    );
});

test("Google auth cookie assignments and Netscape rows are redacted before persistence", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const sidValue = repeatToLength("Sid9_Value-", 24);
    const nidValue = repeatToLength("Nid8.Value_", 24);
    const secureValue = repeatToLength("Secure7_Value-", 24);
    const netscapePrefix = [".google.com", "TRUE", "/", "TRUE", "0", "SID"].join("\t");
    const shortRow = [".google.com", "TRUE", "/", "TRUE", "0", "SID", "short-value"].join("\t");
    const report = {
        level: "error",
        message: `${netscapePrefix}\t${sidValue}\nordinary message suffix survives`,
        stack: `NID="${nidValue}" ordinary stack suffix survives`,
        timestamp: 10,
        meta: `${shortRow}\nordinary meta suffix survives`
    };

    assert.equal(
        store.ingest([report], {
            deviceModel: `__Secure-3PSID=${secureValue}; ordinary device suffix survives`
        }),
        1
    );

    const categoryFile = fs.readdirSync(path.join(dir, "categories"))[0]!;
    const stored = JSON.parse(fs.readFileSync(path.join(dir, "categories", categoryFile), "utf8").trim());
    const persisted = `${fs.readFileSync(path.join(dir, "index.json"), "utf8")}\n${JSON.stringify(stored)}`;
    for (const value of [sidValue, nidValue, secureValue]) {
        assert.equal(persisted.includes(value), false, "the Google cookie value must not persist");
    }
    assert.match(persisted, /\[redacted-google-cookie\]/);
    assert.match(stored.message, /SID\t\[redacted-google-cookie\]/);
    assert.match(stored.stack, /NID="\[redacted-google-cookie\]"/);
    assert.match(stored.client.deviceModel, /__Secure-3PSID=\[redacted(?:-google-cookie)?\]/);
    assert.match(stored.message, /ordinary message suffix survives/);
    assert.match(stored.stack, /ordinary stack suffix survives/);
    assert.match(stored.client.deviceModel, /ordinary device suffix survives/);
    assert.match(stored.meta, /ordinary meta suffix survives/);
    assert.ok(stored.meta.includes(shortRow), "a short tab-separated look-alike must survive");

    const persistedFingerprint = Object.keys(readIndex(dir).categories)[0];
    assert.notEqual(
        persistedFingerprint,
        fingerprintReport(report).fingerprint,
        "the category must derive from the Google-cookie-redacted report"
    );
});

test("purge removes every stored report artifact and leaves the store reusable", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    assert.equal(
        store.ingest([
            { level: "error", message: "first category", stack: "at A", timestamp: 1 },
            { level: "error", message: "second category", stack: "at B", timestamp: 2 }
        ]),
        2
    );

    const reportFiles = [
        path.join(dir, "index.json"),
        ...fs.readdirSync(path.join(dir, "categories")).map(file => path.join(dir, "categories", file))
    ];
    const expectedBytes = reportFiles.reduce((total, file) => total + fs.statSync(file).size, 0);

    assert.deepEqual(store.purge(), {
        filesRemoved: reportFiles.length,
        bytesRemoved: expectedBytes,
        complete: true
    });
    assert.deepEqual(fs.readdirSync(dir), ["categories"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "categories")), []);

    assert.equal(store.ingest([{ level: "error", message: "after purge", stack: "at C", timestamp: 3 }]), 1);
    assert.equal(fs.existsSync(path.join(dir, "index.json")), true);
});

test("purge reports an unsafe report entry without following it and still removes safe files", () => {
    const dir = tmpDir();
    const outside = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    assert.equal(store.ingest([{ level: "error", message: "safe report", stack: "at A", timestamp: 1 }]), 1);
    const outsideCanary = path.join(outside, "outside-canary.jsonl");
    fs.writeFileSync(outsideCanary, "must-survive", { mode: 0o600 });
    const link = path.join(dir, "categories", "linked-canary.jsonl");
    fs.symlinkSync(outsideCanary, link);

    const result = store.purge();

    assert.equal(result.complete, false);
    assert.equal(result.filesRemoved, 2, "the safe category and index are independently removed");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(outsideCanary, "utf8"), "must-survive");
});

test("ingest appends across calls and accumulates the index count", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    store.ingest([{ level: "error", message: "x", stack: "at F", timestamp: 1 }]);
    store.ingest([{ level: "error", message: "x", stack: "at F", timestamp: 2 }]);
    const index = readIndex(dir);
    const fp = Object.keys(index.categories)[0]!;
    assert.equal(index.categories[fp].count, 2);
    assert.equal(index.total, 2);
});

test("ingest acknowledges only a confirmed index commit and a retry counts only the confirmed batch", () => {
    const dir = tmpDir();
    const privateWriterError = "PRIVATE_INDEX_WRITER_CANARY /Users/alice/error-reports token=secret";
    let failIndexCommit = false;
    const store = new ErrorReportStore(dir, {
        now: () => 10,
        persistFirstOccurrences: 1,
        persistEveryOccurrences: 100,
        indexWriter: commit => {
            if (failIndexCommit) throw new Error(privateWriterError);
            commit();
        }
    });
    const report = {
        level: "error",
        message: "unsampled truthful acknowledgement",
        stack: "at ConfirmedCommit",
        timestamp: 1
    };

    try {
        assert.equal(store.ingest([report]), 1);
        const fingerprint = fingerprintReport(report).fingerprint;
        const indexPath = path.join(dir, "index.json");
        const categoryPath = activeCategoryPath(dir, fingerprint);
        const durableIndexBeforeFailure = fs.readFileSync(indexPath, "utf8");
        const durableCategoryBeforeFailure = fs.readFileSync(categoryPath, "utf8");

        failIndexCommit = true;
        let failedAcknowledgement = -1;
        assert.doesNotThrow(() => {
            failedAcknowledgement = store.ingest([{ ...report, timestamp: 2 }]);
        });
        assert.equal(failedAcknowledgement, 0, "an unconfirmed aggregate index update cannot be acknowledged");
        assert.equal(
            fs.readFileSync(indexPath, "utf8"),
            durableIndexBeforeFailure,
            "the previous durable count remains authoritative"
        );
        assert.equal(
            fs.readFileSync(categoryPath, "utf8"),
            durableCategoryBeforeFailure,
            "the deliberately unsampled failed occurrence adds no category append"
        );
        assert.doesNotMatch(
            `${fs.readFileSync(indexPath, "utf8")}\n${fs.readFileSync(categoryPath, "utf8")}`,
            /PRIVATE_INDEX_WRITER_CANARY|alice|token=secret/
        );

        failIndexCommit = false;
        assert.equal(store.ingest([{ ...report, timestamp: 3 }]), 1);
        const recovered = readIndex(dir);
        assert.equal(recovered.total, 2, "the failed attempt is not double-counted on retry");
        assert.equal(recovered.categories[fingerprint].count, 2);
        assert.equal(
            fs.readFileSync(categoryPath, "utf8"),
            durableCategoryBeforeFailure,
            "the confirmed retry remains occurrence two and therefore unsampled"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("hot identical reports keep exact aggregate counts while persisting deterministic samples", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, {
        now: () => 1,
        persistFirstOccurrences: 2,
        persistEveryOccurrences: 5
    });
    const report = {
        level: "error",
        message: "hot sampled loop",
        stack: "at Spin",
        timestamp: 1
    };

    assert.equal(store.ingest(Array.from({ length: 12 }, () => report)), 12);

    const index = readIndex(dir);
    const fingerprint = Object.keys(index.categories)[0]!;
    assert.equal(index.total, 12);
    assert.equal(index.categories[fingerprint].count, 12);
    const lines = fs
        .readFileSync(activeCategoryPath(dir, fingerprint, index), "utf8")
        .trim()
        .split("\n");
    assert.equal(lines.length, 4, "occurrences 1, 2, 5, and 10 are persisted; every accepted occurrence is counted");
});

test("different errors land in different buckets", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    store.ingest([
        { level: "error", message: "one", stack: "at A", timestamp: 1 },
        { level: "error", message: "two", stack: "at B", timestamp: 1 }
    ]);
    assert.equal(Object.keys(readIndex(dir).categories).length, 2);
});

test("an empty batch writes nothing", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    assert.equal(store.ingest([]), 0);
    assert.equal(fs.existsSync(path.join(dir, "index.json")), false);
});

test("a corrupt or non-object index.json is discarded and ingestion starts fresh", () => {
    // Garbage that isn't JSON at all → recover from scratch, don't throw.
    const dirGarbage = tmpDir();
    fs.writeFileSync(path.join(dirGarbage, "index.json"), "not json");
    const nGarbage = new ErrorReportStore(dirGarbage, { now: () => 1 }).ingest([
        { level: "error", message: "x", stack: "at F", timestamp: 1 }
    ]);
    assert.equal(nGarbage, 1);
    const idxGarbage = readIndex(dirGarbage);
    assert.equal(idxGarbage.total, 1);
    assert.equal(Object.keys(idxGarbage.categories).length, 1);

    // Valid JSON but missing the "categories" key → also treated as unusable, seeded fresh.
    const dirNoCats = tmpDir();
    fs.writeFileSync(path.join(dirNoCats, "index.json"), JSON.stringify({ foo: 1, total: 99 }));
    const nNoCats = new ErrorReportStore(dirNoCats, { now: () => 1 }).ingest([
        { level: "error", message: "y", stack: "at G", timestamp: 1 }
    ]);
    assert.equal(nNoCats, 1);
    const idxNoCats = readIndex(dirNoCats);
    assert.equal(idxNoCats.total, 1); // the stale total:99 was discarded, not carried forward
    assert.equal(Object.keys(idxNoCats.categories).length, 1);
    assert.equal((idxNoCats as any).foo, undefined);

    for (const [label, categories] of [
        ["null entry", { badbadbadbadbadb: null }],
        ["array categories", []]
    ] as const) {
        const dirMalformed = tmpDir();
        fs.writeFileSync(
            path.join(dirMalformed, "index.json"),
            JSON.stringify({ updatedAt: 1, total: 99, categories })
        );
        const ingested = new ErrorReportStore(dirMalformed, {
            now: () => 2
        }).ingest([{ level: "error", message: `recover ${label}`, timestamp: 1 }]);
        assert.equal(ingested, 1, `${label} must not escape the best-effort store`);
        const recovered = readIndex(dirMalformed);
        assert.equal(Array.isArray(recovered.categories), false);
        assert.equal(Object.keys(recovered.categories).length, 1);
        assert.equal(recovered.total, 1, `${label} is discarded rather than carried forward`);
    }
});

test("an oversized category generation is replaced with only the newest bounded sample", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    const report = {
        level: "error",
        message: "hot loop",
        stack: "at Spin (app:1:1)",
        timestamp: 1
    };

    // First ingest creates the file so we can find its on-disk name.
    store.ingest([report]);
    const files = fs.readdirSync(path.join(dir, "categories"));
    assert.equal(files.length, 1);
    const file = path.join(dir, "categories", files[0]!);

    // Blow the file past 1 MiB with 600 fat filler lines (~1.2 MiB).
    const filler = `${JSON.stringify({ pad: "x".repeat(2000) })}\n`.repeat(600);
    fs.writeFileSync(file, filler);
    const bloatedSize = fs.statSync(file).size;
    assert.ok(bloatedSize > 1024 * 1024, "precondition: file must exceed the rotation threshold");

    // The oversized generation is not read back into memory. A new immutable generation keeps only
    // the bounded incoming report, and the old unreferenced generation is removed after commit.
    store.ingest([{ ...report, meta: "NEWEST" }]);

    const fingerprint = fingerprintReport(report).fingerprint;
    const replacement = activeCategoryPath(dir, fingerprint);
    const linesAfter = fs.readFileSync(replacement, "utf8").split("\n").filter(Boolean);
    assert.equal(linesAfter.length, 1);
    const trimmedSize = fs.statSync(replacement).size;
    assert.ok(trimmedSize < bloatedSize, "file should have shrunk after the trim");
    assert.ok(trimmedSize < 1024 * 1024, "file should be back under the rotation threshold");
    assert.equal(fs.existsSync(file), false, "the committed index no longer retains the oversized generation");
    // The very last line is the newest report, not stale filler.
    assert.equal(JSON.parse(linesAfter[linesAfter.length - 1]!).meta, "NEWEST");
});

test("the index evicts the least-recently-seen fingerprints past MAX_CATEGORIES", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    // Distinct, digit-free messages so each normalizes to its own fingerprint (digits → <n>).
    const letters = (i: number): string => {
        let s = "";
        i += 1;
        while (i > 0) {
            i -= 1;
            s = String.fromCharCode(97 + (i % 26)) + s;
            i = Math.floor(i / 26);
        }
        return s;
    };
    const COUNT = 2001; // one past MAX_CATEGORIES (2000) → exactly one eviction
    const reports = Array.from({ length: COUNT }, (_, i) => ({
        level: "error",
        message: `err ${letters(i)}`,
        stack: "at F (app:1:1)",
        timestamp: i + 1 // report 0 is the oldest by lastSeen
    }));
    store.ingest(reports);

    const index = readIndex(dir);
    assert.equal(Object.keys(index.categories).length, 2000); // capped at MAX_CATEGORIES

    const oldestFp = fingerprintReport(reports[0]!).fingerprint;
    const newestFp = fingerprintReport(reports[COUNT - 1]!).fingerprint;
    assert.equal(index.categories[oldestFp], undefined); // least-recently-seen was evicted
    assert.ok(index.categories[newestFp], "the most-recently-seen bucket must survive");
    assert.deepEqual(
        categoryFilesForFingerprint(dir, oldestFp),
        [],
        "index eviction must not leave a category generation orphaned"
    );
});

test("retention uses server receipt time and deletes expired category files", () => {
    const dir = tmpDir();
    let now = 1000;
    const store = new ErrorReportStore(dir, { now: () => now, retentionMs: 100 });
    const oldReport = {
        level: "error",
        message: "old failure",
        timestamp: Number.MAX_SAFE_INTEGER
    };
    store.ingest([oldReport]);
    const initialIndex = readIndex(dir);
    const oldFingerprint = Object.keys(initialIndex.categories)[0]!;
    const oldCategoryPath = activeCategoryPath(dir, oldFingerprint, initialIndex);
    assert.ok(fs.existsSync(oldCategoryPath));

    now = 1101;
    store.ingest([{ level: "error", message: "new failure", timestamp: 0 }]);
    assert.equal(readIndex(dir).categories[oldFingerprint], undefined);
    assert.equal(fs.existsSync(oldCategoryPath), false);
});

test("idle maintenance expires reports without waiting for another ingestion", () => {
    const dir = tmpDir();
    let now = 1000;
    let tick: (() => void) | undefined;
    const store = new ErrorReportStore(dir, {
        now: () => now,
        retentionMs: 100,
        maintenanceScheduler: {
            setInterval(callback) {
                tick = callback;
                return { timer: "idle-cleanup" };
            },
            clearInterval() {}
        }
    });
    store.ingest([{ level: "error", message: "idle old failure", timestamp: 1 }]);
    const initialIndex = readIndex(dir);
    const fingerprint = Object.keys(initialIndex.categories)[0]!;
    const categoryPath = activeCategoryPath(dir, fingerprint, initialIndex);

    store.startMaintenance();
    assert.ok(readIndex(dir).categories[fingerprint]);
    now = 1101;
    assert.ok(tick);
    tick();

    assert.equal(readIndex(dir).categories[fingerprint], undefined);
    assert.equal(fs.existsSync(categoryPath), false);
    store.stopMaintenance();
});

test("maintenance timer start and stop are idempotent and use the configured interval", () => {
    const dir = tmpDir();
    const handle = { timer: "maintenance" };
    let starts = 0;
    let stops = 0;
    let observedInterval = 0;
    let cleared: unknown;
    const store = new ErrorReportStore(dir, {
        now: () => 1,
        maintenanceIntervalMs: 1234,
        maintenanceScheduler: {
            setInterval(_callback, intervalMs) {
                starts += 1;
                observedInterval = intervalMs;
                return handle;
            },
            clearInterval(timer) {
                stops += 1;
                cleared = timer;
            }
        }
    });

    store.startMaintenance();
    store.startMaintenance();
    assert.equal(starts, 1);
    assert.equal(observedInterval, 1234);
    store.stopMaintenance();
    store.stopMaintenance();
    assert.equal(stops, 1);
    assert.equal(cleared, handle);

    store.startMaintenance();
    assert.equal(starts, 2, "a clean stop permits a later lifecycle restart");
    store.stopMaintenance();
});

test("maintenance scheduler and tick failures never escape lifecycle methods", () => {
    const dir = tmpDir();
    let failClock = true;
    let tick: (() => void) | undefined;
    const store = new ErrorReportStore(dir, {
        now: () => {
            if (failClock) throw new Error("clock unavailable");
            return 1;
        },
        maintenanceScheduler: {
            setInterval(callback) {
                tick = callback;
                return { timer: "failure-test" };
            },
            clearInterval() {
                throw new Error("timer host unavailable");
            }
        }
    });

    assert.doesNotThrow(() => store.startMaintenance());
    assert.ok(tick);
    assert.doesNotThrow(() => tick!());
    assert.doesNotThrow(() => store.stopMaintenance());
    failClock = false;
    assert.doesNotThrow(() => store.startMaintenance());
    assert.doesNotThrow(() => store.stopMaintenance());

    const unscheduled = new ErrorReportStore(tmpDir(), {
        maintenanceScheduler: {
            setInterval() {
                throw new Error("cannot schedule");
            },
            clearInterval() {}
        }
    });
    assert.doesNotThrow(() => unscheduled.startMaintenance());
    assert.doesNotThrow(() => unscheduled.stopMaintenance());
});

test("maintenance health retains a failed top-level pass until a later pass succeeds", () => {
    const dir = tmpDir();
    const indexPath = path.join(dir, "index.json");
    const composition = composeErrorReports({
        directory: dir,
        logBuffer: { clear: () => 0 },
        fileLogSink: {
            purge: () => ({ filesRemoved: 0, bytesRemoved: 0, complete: true })
        },
        isIngestionEnabled: () => false
    });
    fs.mkdirSync(indexPath);

    try {
        assert.doesNotThrow(() => composition.service.start());
        assert.deepEqual(composition.service.health?.(), {
            ok: false,
            detail: "Error report maintenance pass failed; retry is scheduled",
            classification: { state: "degraded", requirement: "optional" }
        });

        composition.service.stop?.();
        fs.rmdirSync(indexPath);
        assert.doesNotThrow(() => composition.service.start());
        assert.deepEqual(composition.service.health?.(), {
            ok: true,
            detail: "Error report maintenance scheduling is active",
            classification: { state: "healthy", requirement: "optional" }
        });
    } finally {
        composition.service.stop?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the total category quota evicts oldest files and removes unindexed files", () => {
    const dir = tmpDir();
    const maxTotalBytes = 1000;
    const store = new ErrorReportStore(dir, { now: () => 50, maxTotalBytes });
    const reports = ["alpha", "bravo", "charlie"].map(message => ({
        level: "error",
        message,
        meta: "x".repeat(400),
        timestamp: 1
    }));
    store.ingest(reports);

    const newestFingerprint = fingerprintReport(reports[2]!).fingerprint;
    const index = readIndex(dir);
    const files = fs.readdirSync(path.join(dir, "categories"));
    const total = files.reduce((sum, file) => sum + fs.statSync(path.join(dir, "categories", file)).size, 0);
    assert.ok(total <= maxTotalBytes, `category data exceeded ${maxTotalBytes} bytes`);
    assert.ok(index.categories[newestFingerprint], "the newest category should survive quota eviction");
    assert.ok(Object.keys(index.categories).length < reports.length);

    const orphan = path.join(dir, "categories", "orphan.jsonl");
    fs.writeFileSync(orphan, "{}\n", { mode: 0o600 });
    store.ingest([{ level: "error", message: "delta", timestamp: 2 }]);
    assert.equal(fs.existsSync(orphan), false);
});

test("a non-finite client timestamp falls back to the server receivedAt", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 7777 });
    store.ingest([{ level: "error", message: "z", stack: "at H", timestamp: NaN }]);
    const index = readIndex(dir);
    const entry = index.categories[Object.keys(index.categories)[0]!];
    assert.equal(entry.firstSeen, 7777); // NaN timestamp → server clock, not NaN
    assert.equal(entry.lastSeen, 7777);
});

test("startup corrects permissive legacy report directories and files", () => {
    const dir = tmpDir();
    const categories = path.join(dir, "categories");
    const legacyFingerprint = "aaaaaaaaaaaaaaaa";
    fs.mkdirSync(categories, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(
        path.join(dir, "index.json"),
        JSON.stringify({
            updatedAt: 10,
            total: 1,
            categories: {
                [legacyFingerprint]: {
                    count: 1,
                    firstSeen: 10,
                    lastSeen: 10,
                    level: "error",
                    title: "legacy",
                    topFrame: ""
                }
            }
        }),
        { mode: 0o644 }
    );
    fs.writeFileSync(path.join(categories, `${legacyFingerprint}.jsonl`), "{}\n", { mode: 0o644 });

    const store = new ErrorReportStore(dir, { now: () => 10 });
    assert.equal(store.ingest([{ level: "error", message: "new", timestamp: 10 }]), 1);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(categories).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, "index.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(categories, `${legacyFingerprint}.jsonl`)).mode & 0o777, 0o600);
});

test("a category-file symlink is never followed and the failed report is not counted", () => {
    const dir = tmpDir();
    const outside = tmpDir();
    try {
        const report = {
            level: "error",
            message: "linked failure",
            stack: "at Link",
            timestamp: 1
        };
        const store = new ErrorReportStore(dir, { now: () => 2 });
        assert.equal(store.ingest([report]), 1, "establish a committed sample generation");
        const initialIndex = readIndex(dir);
        const fingerprint = Object.keys(initialIndex.categories)[0]!;
        const categoryPath = activeCategoryPath(dir, fingerprint, initialIndex);
        const canary = path.join(outside, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.unlinkSync(categoryPath);
        fs.symlinkSync(canary, categoryPath);

        assert.equal(store.ingest([report]), 0);
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(readIndex(dir).total, 1, "the rejected second report is not counted");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test(
    "orphan cleanup never opens a FIFO or other non-file entry",
    {
        skip: process.platform === "win32" ? "mkfifo is unavailable on Windows" : false
    },
    () => {
        const dir = tmpDir();
        const store = new ErrorReportStore(dir, { now: () => 2 });
        const categories = path.join(dir, "categories");
        const fifo = path.join(categories, "orphan.pipe");
        execFileSync("mkfifo", [fifo]);
        const canonicalFifo = path.join(fs.realpathSync(categories), "orphan.pipe");
        const originalOpenSync = fs.openSync;
        const originalOpenDescriptor = Object.getOwnPropertyDescriptor(fs, "openSync");
        assert.ok(originalOpenDescriptor);
        let fifoOpenAttempts = 0;

        try {
            Object.defineProperty(fs, "openSync", {
                ...originalOpenDescriptor,
                value: ((...args: Parameters<typeof fs.openSync>) => {
                    if (path.resolve(String(args[0])) === canonicalFifo) {
                        fifoOpenAttempts += 1;
                        throw new Error("test prevented a blocking FIFO open");
                    }
                    return Reflect.apply(originalOpenSync, fs, args);
                }) as typeof fs.openSync
            });

            assert.equal(store.ingest([{ level: "error", message: "still accepted", timestamp: 1 }]), 1);
            assert.equal(fifoOpenAttempts, 0, "cleanup must classify the Dirent before opening it");
            assert.equal(fs.lstatSync(fifo).isFIFO(), true, "the unsafe orphan is left untouched");
        } finally {
            Object.defineProperty(fs, "openSync", originalOpenDescriptor);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "idle maintenance never opens a replacement FIFO index or removes valid categories",
    {
        skip: process.platform === "win32" ? "mkfifo is unavailable on Windows" : false
    },
    () => {
        const dir = tmpDir();
        const store = new ErrorReportStore(dir, { now: () => 2 });
        const report = {
            level: "error",
            message: "retained while index is unsafe",
            timestamp: 1
        };
        store.ingest([report]);
        const initialIndex = readIndex(dir);
        const fingerprint = Object.keys(initialIndex.categories)[0]!;
        const categoryFile = activeCategoryPath(dir, fingerprint, initialIndex);
        const indexFile = path.join(dir, "index.json");
        fs.unlinkSync(indexFile);
        execFileSync("mkfifo", [indexFile]);
        const canonicalIndex = path.join(fs.realpathSync(dir), "index.json");
        const originalOpenSync = fs.openSync;
        const originalOpenDescriptor = Object.getOwnPropertyDescriptor(fs, "openSync");
        assert.ok(originalOpenDescriptor);
        let fifoOpenAttempts = 0;

        try {
            Object.defineProperty(fs, "openSync", {
                ...originalOpenDescriptor,
                value: ((...args: Parameters<typeof fs.openSync>) => {
                    if (path.resolve(String(args[0])) === canonicalIndex) {
                        fifoOpenAttempts += 1;
                        throw new Error("test prevented a blocking FIFO open");
                    }
                    return Reflect.apply(originalOpenSync, fs, args);
                }) as typeof fs.openSync
            });

            assert.doesNotThrow(() => store.runMaintenance());
            assert.equal(fifoOpenAttempts, 0);
            assert.equal(fs.existsSync(categoryFile), true);
            assert.equal(fs.lstatSync(indexFile).isFIFO(), true);
        } finally {
            Object.defineProperty(fs, "openSync", originalOpenDescriptor);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("an unsafe or unavailable report directory disables persistence without throwing", () => {
    const root = tmpDir();
    try {
        const blocker = path.join(root, "not-a-directory");
        fs.writeFileSync(blocker, "canary");
        const store = new ErrorReportStore(path.join(blocker, "reports"));
        assert.doesNotThrow(() => {
            assert.equal(store.ingest([{ level: "error", message: "ignored", timestamp: 1 }]), 0);
        });
        assert.equal(fs.readFileSync(blocker, "utf8"), "canary");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test(
    "a permission-denied report parent returns zero without throwing",
    {
        skip: process.geteuid?.() === 0 ? "root bypasses directory permission checks" : false
    },
    () => {
        const root = tmpDir();
        const denied = path.join(root, "denied");
        fs.mkdirSync(denied);
        fs.chmodSync(denied, 0o000);
        try {
            const store = new ErrorReportStore(path.join(denied, "reports"));
            assert.equal(store.ingest([{ level: "error", message: "ignored", timestamp: 1 }]), 0);
        } finally {
            fs.chmodSync(denied, 0o700);
            assert.equal(fs.existsSync(path.join(denied, "reports")), false);
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

/** The index plus every category file, joined, so a test can look for leaked text. */
function readPersisted(dir: string): string {
    return [
        fs.readFileSync(path.join(dir, "index.json"), "utf8"),
        ...fs
            .readdirSync(path.join(dir, "categories"))
            .map(file => fs.readFileSync(path.join(dir, "categories", file), "utf8"))
    ].join("\n");
}

// Text shapes that once made a pattern re-read the same text over and over: '@' the Hermes
// stack-frame check, 'a-' the secret-key and e-mail patterns, 'token' the secret-key pattern,
// '_' and '._' the e-mail pattern, and tabs after a cookie name the Google-cookie pattern. The
// cookie name is joined at run time so the secret guard never sees a cookie-shaped line here.
const cookieName = ["S", "ID"].join("");
const BACKTRACKING_BAIT: Record<string, (length: number) => string> = {
    "a run of '@'": length => "@".repeat(length),
    "'a-' pairs": length => "a-".repeat(length / 2),
    "a run of 'token'": length => "token".repeat(length / 5),
    "a run of '_'": length => "_".repeat(length),
    "'._' pairs": length => "._".repeat(length / 2),
    "a cookie name followed by tabs": length => cookieName + "\t".repeat(length - cookieName.length)
};

for (const [shape, fill] of Object.entries(BACKTRACKING_BAIT)) {
    test(`a max-size report of ${shape} ingests quickly`, () => {
        const dir = tmpDir();
        try {
            const store = new ErrorReportStore(dir, { now: () => 1000 });
            // message, stack and meta are each filled to their schema limit.
            const report = {
                level: "error",
                message: fill(4_000),
                stack: fill(20_000),
                timestamp: 10,
                meta: fill(8_000)
            };
            const started = performance.now();
            assert.equal(store.ingest([report]), 1);
            const elapsedMs = performance.now() - started;
            // Plain text this size ingests in about 25 ms. The limit leaves room for a slow test
            // machine and still catches a pattern that re-reads the text.
            assert.ok(elapsedMs < 200, `ingest took ${elapsedMs.toFixed(0)} ms`);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
}

test("redaction covers keys containing a secret word, quoted JSON keys and leading dots of an address", () => {
    const dir = tmpDir();
    try {
        const store = new ErrorReportStore(dir, { now: () => 1000 });
        // Each assignment is joined at run time, so this file never holds a secret-shaped literal.
        const report = {
            level: "error",
            message: `send failed; ${["user-message", "canary-a"].join(": ")}`,
            stack: `Error: x\n    at send (app:1:1)\n${["my_password", "canary-b"].join("=")}`,
            tag: ["x__secure-foo", "canary-c"].join("="),
            timestamp: 10,
            meta: `{${['"client_secret"', '"canary-d"'].join(": ")}} reach ...john.doe@example.invalid`
        };
        assert.equal(store.ingest([report]), 1);

        const persisted = readPersisted(dir);
        for (const canary of ["canary-a", "canary-b", "canary-c", "canary-d", "john.doe"]) {
            assert.equal(persisted.includes(canary), false, `${canary} must not persist`);
        }
        assert.match(persisted, /reach \[redacted-email\]/, "the leading dots are removed with the address");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an e-mail address glued straight onto another one is still redacted", () => {
    const dir = tmpDir();
    try {
        const store = new ErrorReportStore(dir, { now: () => 1000 });
        // The old pattern took the second address in its next match. Starting a match only where a
        // run of address characters starts must not let that second address through.
        const report = {
            level: "error",
            message: "notify first.person@example.invalid+second.person@example.invalid now",
            timestamp: 10,
            meta: "cc a@example.invalid%third.person@example.invalid"
        };
        assert.equal(store.ingest([report]), 1);

        const persisted = readPersisted(dir);
        for (const name of ["first.person", "second.person", "third.person"]) {
            assert.equal(persisted.includes(name), false, `${name} must not persist`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

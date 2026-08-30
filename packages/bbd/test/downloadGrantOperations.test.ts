import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResponseFormat } from "@bluebubbles/protocol";
import {
    DOWNLOAD_GRANT_MINT_PATH,
    DOWNLOAD_GRANT_TARGETS,
    DownloadGrantService,
    type DownloadGrantTarget
} from "../src/api/downloadGrant";
import { executeOperation } from "../src/api/execute";
import { buildDownloadGrantOperations } from "../src/api/operations/downloadGrantOperations";
import { createConsoleLogger } from "../src/core/logger";

const NOW = 1_800_000_000_000;
const PASSWORD = "unit-password";
const logger = createConsoleLogger("download-grant-operation-test", { level: "fatal" });
const auth = { password: PASSWORD };

function grants(): DownloadGrantService {
    return new DownloadGrantService({
        key: Uint8Array.from({ length: 32 }, (_value, index) => index + 1),
        now: () => NOW
    });
}

function fakeService(output: unknown, onIssue: () => void = () => undefined): DownloadGrantService {
    return {
        issue: () => {
            onIssue();
            return output;
        }
    } as unknown as DownloadGrantService;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object";
}

function assertString(value: unknown): asserts value is string {
    assert.equal(typeof value, "string");
}

test("the minting operation is an authenticated, strict, runtime-validated POST contract", () => {
    const operations = buildDownloadGrantOperations(grants());
    assert.equal(operations.length, 1);
    const [operation] = operations;
    assert.ok(operation);
    assert.equal(operation.name, "create-download-grant");
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, DOWNLOAD_GRANT_MINT_PATH);
    assert.equal(operation.auth, true);
    assert.notEqual(operation.adminOnly, true, "password-authenticated mobile clients may mint grants");
    assert.ok(operation.outputSchema);
    assert.equal(operation.examples?.length, 1);
});

test("the operation issues every target without returning a reusable password or auth alias", async () => {
    const [operation] = buildDownloadGrantOperations(grants());
    assert.ok(operation);

    for (const target of Object.keys(DOWNLOAD_GRANT_TARGETS) as DownloadGrantTarget[]) {
        const result: ResponseFormat = await executeOperation(
            operation,
            {
                credential: PASSWORD,
                input: { target, resourceId: "resource-123" }
            },
            { logger },
            auth
        );

        assert.equal(result.status, 200, target);
        assert.ok(isRecord(result.data), `${target} returns an object`);
        assert.equal(result.data.expiresAt, NOW + 120_000);
        const url = result.data.url;
        assertString(url);
        assert.ok(url.startsWith("/"));
        const parsed = new URL(url, "https://server.example");
        assert.equal(parsed.origin, "https://server.example");
        assert.deepEqual([...parsed.searchParams.keys()], ["downloadGrant"]);
        assert.equal(parsed.searchParams.has("password"), false);
        assert.equal(parsed.searchParams.has("guid"), false);
        assert.equal(parsed.searchParams.has("token"), false);
        assert.doesNotMatch(JSON.stringify(result.data), /unit-password/);
    }
});

test("minting requires authentication before validation or issuance", async () => {
    let issueCalls = 0;
    const [operation] = buildDownloadGrantOperations(
        fakeService(
            {
                url: "/unreachable",
                expiresAt: NOW + 120_000
            },
            () => {
                issueCalls += 1;
            }
        )
    );
    assert.ok(operation);

    const missing = await executeOperation(
        operation,
        { input: { target: "attachment-download", resourceId: "resource-123" } },
        { logger },
        auth
    );
    const wrong = await executeOperation(
        operation,
        {
            credential: "wrong-password",
            input: { target: "attachment-download", resourceId: "resource-123" }
        },
        { logger },
        auth
    );

    assert.equal(missing.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(issueCalls, 0);
});

test("the strict input contract rejects unknown fields, targets, types, and unsafe identifiers before issuance", async () => {
    let issueCalls = 0;
    const fake = fakeService(
        {
            url: "/unreachable",
            expiresAt: NOW + 120_000
        },
        () => {
            issueCalls += 1;
        }
    );
    const [operation] = buildDownloadGrantOperations(fake);
    assert.ok(operation);
    const invalidInputs: unknown[] = [
        { target: "attachment-download", resourceId: "resource-123", extra: true },
        { target: "unrelated-route", resourceId: "resource-123" },
        { target: "attachment-download", resourceId: 123 },
        { target: "attachment-download" },
        { target: "attachment-download", resourceId: "" },
        { target: "attachment-download", resourceId: ".." },
        { target: "attachment-download", resourceId: "bad\nidentifier" },
        { target: "attachment-download", resourceId: "\ud800" },
        { target: "attachment-download", resourceId: "a".repeat(1_025) }
    ];

    for (const input of invalidInputs) {
        const response: ResponseFormat = await executeOperation(
            operation,
            { credential: PASSWORD, input },
            { logger },
            auth
        );
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "validation");
    }
    assert.equal(issueCalls, 0, "invalid input never reaches the grant service");
});

test("the strict output contract contains malformed or expanded service results", async () => {
    const invalidOutputs: unknown[] = [
        { url: "https://attacker.example/file", expiresAt: NOW + 120_000 },
        { url: "/api/v1/file", expiresAt: NOW + 120_000, password: "leaked-value" },
        { url: "/api/v1/file", expiresAt: -1 },
        { url: "/api/v1/file", expiresAt: NOW + 0.5 },
        { url: `/${"a".repeat(8_192)}`, expiresAt: NOW + 120_000 }
    ];

    for (const output of invalidOutputs) {
        const [operation] = buildDownloadGrantOperations(fakeService(output));
        assert.ok(operation);
        const response: ResponseFormat = await executeOperation(
            operation,
            {
                credential: PASSWORD,
                input: { target: "attachment-download", resourceId: "resource-123" }
            },
            { logger },
            auth
        );

        assert.equal(response.status, 500);
        assert.equal(response.error?.type, "contract_violation");
        assert.equal(response.error?.message, "operation returned an invalid response");
        assert.doesNotMatch(JSON.stringify(response), /attacker|leaked-value/);
    }
});

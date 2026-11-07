import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createAdminContractClient,
    IssueDeviceCredentialInputSchema,
    ListDeviceCredentialsResultSchema,
    parseConfigSnapshot,
    RevokeDeviceCredentialInputSchema,
    RevokeDeviceCredentialResultSchema,
    SanitizedConfigResultSchema,
    SANITIZED_CONFIG_FIXTURE,
    type IssueDeviceCredentialInput
} from "../src/index";

const credential = {
    id: "00000000-0000-4000-8000-000000000001",
    deviceId: "00000000-0000-4000-8000-000000000002",
    name: "Phone",
    scopes: ["messages:read"],
    createdAt: 1,
    lastUsedAt: null,
    revokedAt: null
};
const input = { name: "Phone", scopes: ["messages:read"] };
const output = { revoked: true, deviceId: credential.deviceId, deviceRemoved: false };
/** One code point but two UTF-16 units: both sides limit credential names in UTF-16 units. */
const EMOJI = String.fromCodePoint(0x1f600);
/** Malformed variants of a valid object: other shapes, an extra key, and each key missing, null or an object. */
const malformed = (valid: Record<string, unknown>): unknown[] => [
    null,
    [],
    {},
    "wrong shape",
    { ...valid, unexpected: true },
    ...Object.keys(valid).flatMap(key => {
        const missing = { ...valid };
        delete missing[key];
        const variants = [missing, { ...valid, [key]: {} }];
        // A key whose valid value is already null accepts null.
        return valid[key] === null ? variants : [...variants, { ...valid, [key]: null }];
    })
];

// Compare the public browser client boundary with the authoritative server schema.
test("credential issue input trimming matches the server's parsed value", async () => {
    for (const value of [
        { ...input, name: " Phone " },
        { ...input, name: ` ${"x".repeat(256)} ` },
        { ...input, name: EMOJI.repeat(128) }
    ]) {
        const sent: string[] = [];
        const client = createAdminContractClient(async (_method, _path, body) => {
            sent.push(JSON.stringify(body));
            return undefined;
        });
        await client.issueDeviceCredential(value as IssueDeviceCredentialInput);
        const parsed = IssueDeviceCredentialInputSchema.parse(value);
        assert.deepEqual(sent, [JSON.stringify(parsed)], `issue input disagreement: ${JSON.stringify(value)}`);
    }
});

// The browser client no longer checks these, so the daemon's schemas are the only check left.
test("credential revocation and inventory schemas are strict and bounded", () => {
    const revokeInput = { id: credential.id };
    assert.equal(RevokeDeviceCredentialInputSchema.safeParse(revokeInput).success, true);
    for (const value of [...malformed(revokeInput), { id: "not-a-uuid" }]) {
        assert.equal(
            RevokeDeviceCredentialInputSchema.safeParse(value).success,
            false,
            `revoke input ${JSON.stringify(value)}`
        );
    }
    for (const value of [output, { ...output, revoked: false }]) {
        assert.equal(RevokeDeviceCredentialResultSchema.safeParse(value).success, true, JSON.stringify(value));
    }
    for (const value of [...malformed(output), { ...output, deviceId: "invalid" }]) {
        assert.equal(
            RevokeDeviceCredentialResultSchema.safeParse(value).success,
            false,
            `revoke result ${JSON.stringify(value)}`
        );
    }

    const withTimestamps = (values: number[]) =>
        values.flatMap(value => ["createdAt", "lastUsedAt", "revokedAt"].map(key => ({ ...credential, [key]: value })));
    const acceptedSummaries = [
        credential,
        ...withTimestamps([0, Number.MAX_SAFE_INTEGER]),
        { ...credential, name: "x".repeat(256) },
        { ...credential, name: EMOJI.repeat(128) }
    ];
    const refusedSummaries = [
        ...malformed(credential),
        ...withTimestamps([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]),
        { ...credential, scopes: [] },
        { ...credential, scopes: ["messages:read", "messages:read"] },
        { ...credential, scopes: ["unreviewed"] },
        { ...credential, name: "" },
        { ...credential, name: "x".repeat(257) },
        { ...credential, name: EMOJI.repeat(129) }
    ];
    for (const value of [{ credentials: [] }, ...acceptedSummaries.map(summary => ({ credentials: [summary] }))]) {
        assert.equal(ListDeviceCredentialsResultSchema.safeParse(value).success, true, JSON.stringify(value));
    }
    for (const value of [
        ...malformed({ credentials: [credential] }),
        ...refusedSummaries.map(summary => ({ credentials: [summary] })),
        { credentials: Array.from({ length: 1_025 }, () => credential) },
        { status: 503, message: "unavailable", error: { type: "SERVER_ERROR", message: "not inventory" } }
    ]) {
        assert.equal(
            ListDeviceCredentialsResultSchema.safeParse(value).success,
            false,
            `inventory ${JSON.stringify(value)?.slice(0, 400)}`
        );
    }
});

test("every config response field agrees between the browser boundary and server schema", async () => {
    const candidates: unknown[] = [
        undefined,
        null,
        false,
        true,
        "",
        "none",
        "unset",
        "login-item",
        "launch-agent",
        "cloudflare",
        "lan",
        "zrok",
        "required",
        "complete",
        "hourly",
        "smb",
        "custom",
        "fcm",
        "webpush",
        -1,
        0,
        1,
        0.5,
        239,
        240,
        65_535,
        65_536,
        2_147_483,
        2_147_484,
        Infinity,
        {},
        []
    ];
    // The dashboard runs this check on every config-snapshot event.
    const authority = { generation: "11111111-1111-4111-8111-111111111111", revision: 1 };
    const agree = async (value: unknown, label: string): Promise<void> => {
        const accepted = parseConfigSnapshot({ authority, config: value }) !== null;
        assert.equal(accepted, SanitizedConfigResultSchema.safeParse(value).success, label);
    };
    for (const key of Object.keys(SanitizedConfigResultSchema.shape)) {
        const omitted: Record<string, unknown> = { ...SANITIZED_CONFIG_FIXTURE };
        delete omitted[key];
        await agree(omitted, `omitted config field ${key}`);
        for (const value of candidates) {
            await agree({ ...SANITIZED_CONFIG_FIXTURE, [key]: value }, `config field ${key}: ${String(value)}`);
        }
    }
    for (const forbidden of [
        "password",
        "password_configured",
        "cloudflareDdnsApiToken",
        "messageBackupSmbPassword",
        "unreviewed"
    ]) {
        await agree({ ...SANITIZED_CONFIG_FIXTURE, [forbidden]: "fixture" }, `forbidden config field ${forbidden}`);
    }
});

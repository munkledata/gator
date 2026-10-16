import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createAdminContractClient,
    IssueDeviceCredentialInputSchema,
    ListDeviceCredentialsResultSchema,
    QUERY_CHATS_RESULT_FIXTURE,
    RevokeDeviceCredentialInputSchema,
    RevokeDeviceCredentialResultSchema,
    SanitizedConfigResultSchema,
    SANITIZED_CONFIG_FIXTURE,
    SchedulingChatsResultSchema,
    type IssueDeviceCredentialInput,
    type RevokeDeviceCredentialInput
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
const mutations = (valid: Record<string, unknown>): unknown[] => [
    valid,
    null,
    [],
    {},
    "wrong shape",
    { ...valid, unexpected: true },
    ...Object.keys(valid).flatMap(key => {
        const missing = { ...valid };
        delete missing[key];
        return [missing, { ...valid, [key]: null }, { ...valid, [key]: {} }];
    })
];

// Compare the public browser client boundary with the authoritative server schema. Transport-call
// observation distinguishes input rejection from response rejection without exporting private guards.
test("credential issue inputs normalize and validate equivalently in browser and server", async () => {
    const cases = [
        ...mutations(input),
        { ...input, name: " Phone " },
        { ...input, name: ` ${"x".repeat(256)} ` },
        { ...input, name: " " },
        { ...input, name: "x".repeat(257) },
        { ...input, name: EMOJI.repeat(128) },
        { ...input, name: EMOJI.repeat(129) },
        { ...input, scopes: [] },
        { ...input, scopes: ["messages:read", "messages:read"] },
        { ...input, scopes: ["admin:everything"] },
        { ...input, scopes: [null] }
    ];
    for (const value of cases) {
        let calls = 0;
        let sent: unknown;
        const client = createAdminContractClient(async (_method, _path, body) => {
            calls += 1;
            sent = body;
            throw new Error("fixture transport reached");
        });
        await client.issueDeviceCredential(value as IssueDeviceCredentialInput).catch(() => undefined);
        const parsed = IssueDeviceCredentialInputSchema.safeParse(value);
        assert.equal(calls === 1, parsed.success, `issue input disagreement: ${JSON.stringify(value)}`);
        if (parsed.success) assert.deepEqual(JSON.parse(JSON.stringify(sent)), parsed.data);
    }
});

test("credential revocation inputs and results have equivalent strict shapes", async () => {
    for (const value of [...mutations({ id: credential.id }), { id: "not-a-uuid" }]) {
        let calls = 0;
        const client = createAdminContractClient(async () => {
            calls += 1;
            return output;
        });
        await client.revokeDeviceCredential(value as RevokeDeviceCredentialInput).catch(() => undefined);
        assert.equal(
            calls === 1,
            RevokeDeviceCredentialInputSchema.safeParse(value).success,
            `revoke input disagreement: ${JSON.stringify(value)}`
        );
    }
    for (const value of [...mutations(output), { ...output, revoked: false }, { ...output, deviceId: "invalid" }]) {
        const client = createAdminContractClient(async () => value);
        const accepted = await client.revokeDeviceCredential({ id: credential.id }).then(
            () => true,
            () => false
        );
        assert.equal(
            accepted,
            RevokeDeviceCredentialResultSchema.safeParse(value).success,
            `revoke result disagreement: ${JSON.stringify(value)}`
        );
    }
});

test("nested credential inventories agree on missing fields, nulls, numeric bounds and error responses", async () => {
    const summaries = [
        ...mutations(credential),
        ...[-1, 0, 0.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY].flatMap(value =>
            ["createdAt", "lastUsedAt", "revokedAt"].map(key => ({ ...credential, [key]: value }))
        ),
        { ...credential, scopes: [] },
        { ...credential, scopes: ["messages:read", "messages:read"] },
        { ...credential, scopes: ["unreviewed"] },
        { ...credential, name: "" },
        { ...credential, name: "x".repeat(256) },
        { ...credential, name: "x".repeat(257) },
        { ...credential, name: EMOJI.repeat(128) },
        { ...credential, name: EMOJI.repeat(129) }
    ];
    const cases = [
        ...mutations({ credentials: [credential] }),
        { credentials: [] },
        ...summaries.map(value => ({ credentials: [value] })),
        { credentials: Array.from({ length: 1_025 }, () => credential) },
        { status: 503, message: "unavailable", error: { type: "SERVER_ERROR", message: "not inventory" } }
    ];
    for (const value of cases) {
        const client = createAdminContractClient(async () => value);
        const accepted = await client.listDeviceCredentials().then(
            () => true,
            () => false
        );
        assert.equal(
            accepted,
            ListDeviceCredentialsResultSchema.safeParse(value).success,
            `inventory disagreement: ${JSON.stringify(value)?.slice(0, 400)}`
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
    const agree = async (value: unknown, label: string): Promise<void> => {
        const client = createAdminContractClient(async () => value);
        const accepted = await client.getConfig().then(
            () => true,
            () => false
        );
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

test("scheduling chat rows (get-chats) agree between browser and server, including every optional field", async () => {
    const chat = QUERY_CHATS_RESULT_FIXTURE.chats[0]!;
    const handle = chat.participants[0]!;
    const epoch = `gpe1_${"A".repeat(43)}`;
    // Valid and invalid samples for every optional field. `lastMessage` is never requested by the
    // picker, so both sides must reject it.
    const OPTIONAL_SAMPLES: Record<string, unknown[]> = {
        providerEpoch: [
            epoch,
            `gpe1_${"A".repeat(42)}Q`,
            `gpe1_${"A".repeat(42)}B`,
            `gpe1_${"A".repeat(42)}`,
            `gpe2_${"A".repeat(43)}`,
            "",
            null,
            1
        ],
        backgroundChannelGuid: ["background-guid", "", null, 1, {}],
        lastReadMessageTimestamp: [1_800_000_000_200, 0, -1, 0.5, Number.POSITIVE_INFINITY, null, "1"],
        lastMessage: [null, {}]
    };
    // A new server field without samples fails here, so the browser check cannot drift unnoticed.
    for (const key of Object.keys(SchedulingChatsResultSchema.shape.chats.element.shape)) {
        assert.ok(
            Object.hasOwn(chat, key) || Object.hasOwn(OPTIONAL_SAMPLES, key),
            `add parity samples for new get-chats field ${key}`
        );
    }
    const cases = [
        ...mutations({ chats: [chat] }),
        ...mutations(chat).map(c => ({ chats: [c] })),
        ...mutations(handle).map(h => ({ chats: [{ ...chat, participants: [h] }] })),
        ...Object.entries(OPTIONAL_SAMPLES).flatMap(([key, values]) =>
            values.map(value => ({ chats: [{ ...chat, [key]: value }] }))
        ),
        {
            chats: [
                {
                    ...chat,
                    guid: `RCS;-;g1.${epoch}.Z3JvdXA`,
                    providerEpoch: epoch,
                    participants: [{ ...handle, service: "RCS" }]
                }
            ]
        }
    ];
    for (const value of cases) {
        const accepted = await createAdminContractClient(async () => value)
            .queryChats()
            .then(
                () => true,
                () => false
            );
        assert.equal(
            accepted,
            SchedulingChatsResultSchema.safeParse(value).success,
            JSON.stringify(value).slice(0, 300)
        );
    }
});

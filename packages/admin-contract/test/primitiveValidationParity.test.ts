import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createAdminContractClient,
    parseMessageBackupStatusEvent,
    parseNewLogEvent,
    WebPushStatusSchema,
    StatisticsSnapshotResultSchema,
    CloudflareDdnsSyncResultSchema,
    MessageBackupStatusResultSchema,
    ListAlertsResultSchema,
    STATISTICS_SNAPSHOT_FIXTURE,
    CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE,
    MESSAGE_BACKUP_STATUS_FIXTURE,
    ADMIN_ALERT_FIXTURE,
    MESSAGE_BACKUP_STRING_MAX_LENGTH
} from "../src/index";

type Client = ReturnType<typeof createAdminContractClient>;
interface StringFieldCase {
    name: string;
    maximum: number;
    result: (value: unknown) => unknown;
    schema: { safeParse(value: unknown): { success: boolean } };
    invoke: (client: Client) => Promise<unknown>;
}
const fields: StringFieldCase[] = [
    {
        name: "unset Web Push subject",
        maximum: 2_048,
        result: subject => ({ publicKey: null, enabled: false, configured: false, subject }),
        schema: WebPushStatusSchema,
        invoke: client => client.getWebPushStatus()
    },
    ...(["topGroup", "bestFriend"] as const).map(key => ({
        name: `statistics ${key}`,
        maximum: 2_048,
        result: (value: unknown) => ({ ...STATISTICS_SNAPSHOT_FIXTURE, [key]: value }),
        schema: StatisticsSnapshotResultSchema,
        invoke: (client: Client) => client.getStatisticsSnapshot(STATISTICS_SNAPSHOT_FIXTURE.range)
    })),
    {
        name: "previous DDNS address",
        maximum: 45,
        result: previous => ({ ...CLOUDFLARE_DDNS_SYNC_CHANGED_FIXTURE, previous }),
        schema: CloudflareDdnsSyncResultSchema,
        invoke: client => client.syncCloudflareDdns()
    },
    ...(["error", "snapshotName"] as const).map(key => ({
        name: `backup history ${key}`,
        maximum: MESSAGE_BACKUP_STRING_MAX_LENGTH,
        result: (value: unknown) => ({
            ...MESSAGE_BACKUP_STATUS_FIXTURE,
            runs: [{ ...MESSAGE_BACKUP_STATUS_FIXTURE.runs[0], [key]: value }]
        }),
        schema: MessageBackupStatusResultSchema,
        invoke: (client: Client) => client.getMessageBackupStatus()
    })),
    {
        name: "alert text",
        maximum: 16_384,
        result: value => ({ alerts: [{ ...ADMIN_ALERT_FIXTURE, value }] }),
        schema: ListAlertsResultSchema,
        invoke: client => client.listAlerts()
    }
];
for (const field of fields) {
    test(`browser preserves empty and bounded ${field.name}`, async () => {
        for (const value of ["", "x", "x".repeat(field.maximum), "x".repeat(field.maximum + 1), null, false, 1, {}]) {
            const result = field.result(value);
            const expected = field.schema.safeParse(result).success;
            const actual = await field.invoke(createAdminContractClient(async () => result)).then(
                () => true,
                () => false
            );
            assert.equal(
                actual,
                expected,
                `${field.name}: ${typeof value}, length=${typeof value === "string" ? value.length : "n/a"}`
            );
        }
    });
}
test("log text permits empty messages while preserving the UTF-8 byte bound", () => {
    for (const message of ["", "x", "x".repeat(16 * 1024), "é".repeat(8 * 1024)]) {
        assert.deepEqual(parseNewLogEvent({ message, type: "info" }), { message, type: "info" });
    }
    for (const message of ["x".repeat(16 * 1024 + 1), "é".repeat(8 * 1024 + 1), null, false, 1]) {
        assert.equal(parseNewLogEvent({ message, type: "info" }), null);
    }
    assert.equal(parseNewLogEvent({ message: "", type: "" }), null, "log type remains nonempty");
});
test("backup success events preserve an empty bounded snapshot label without weakening run identity", () => {
    const event = {
        state: "success",
        runId: "run-1",
        trigger: "manual",
        finishedAt: 1,
        snapshotName: "",
        snapshotBytes: 0,
        chatsExported: 0,
        chatsSkipped: 0,
        attachmentsCopied: 0,
        attachmentsMissing: 0,
        bytesCopied: 0
    };
    assert.deepEqual(JSON.parse(JSON.stringify(parseMessageBackupStatusEvent(event))), event);
    assert.equal(
        parseMessageBackupStatusEvent({ ...event, snapshotName: "x".repeat(MESSAGE_BACKUP_STRING_MAX_LENGTH + 1) }),
        null
    );
    assert.equal(parseMessageBackupStatusEvent({ ...event, runId: "" }), null);
});

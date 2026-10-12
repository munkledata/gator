import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
    ACCEPTED_CONFIG_PATCH_KEYS,
    CONFIG_READ_FIELDS,
    SanitizedConfigResultSchema
} from "@bluebubbles/admin-contract";
import { type Config, DEFAULT_CONFIG, migrateConfigPayload, parseConfig } from "../src/config/configSchema";
import { sanitizeConfig } from "../src/config/sanitize";

// Ties the daemon's config rules (configSchema.ts and sanitize.ts) to the shared config response
// contract (SanitizedConfigResultSchema). get-config, get-config-snapshot and update-config answer
// with sanitizeConfig(stored config), and the operation executor checks that answer against the
// contract (the snapshot nests it), turning a mismatch into a 500. So a value the daemon stores but
// the contract refuses would make every later GET /config fail. The dashboard's copies of these
// rules (configFields.ts and client.ts) are checked against the same contract in
// packages/admin-contract/test/validationParity.test.ts.

/**
 * Values tried for every setting: each type, every enum member and both edges of every number range.
 * This list is written by hand, and a value that is not listed is never tried as a probe. So when
 * configSchema.ts gains an enum value or a new number range, add it here too; otherwise a value that
 * only the daemon accepts can slip through unnoticed.
 */
const PROBE_VALUES: readonly unknown[] = [
    ...[undefined, null, true, false, "", "x", {}, []],
    ...["required", "complete"], // setupState
    ...["unset", "login-item", "none", "launch-agent"], // autoStartMethod; "none" and "launch-agent" are retired
    ...["zrok", "lan", "none", "cloudflare"], // tunnelProvider; "cloudflare" is retired
    ...["self-signed", "letsencrypt", "custom"], // tlsMode
    ...["folder", "smb"], // messageBackupDestinationType
    ...["hourly", "daily", "weekly"], // messageBackupInterval
    // Notification provider names, tried only as whole setting values ("unifiedpush" is retired). They never
    // reach notifications.defaultProvider, which is covered by {} (default "fcm") and the two objects below.
    ...["fcm", "webpush", "unifiedpush"],
    ...[-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY], // not positive whole numbers
    ...[0, 1, Number.MAX_SAFE_INTEGER], // rcsDiscoveryMinutes and messageBackupRetainSnapshots: 1 and up
    ...[239, 240], // rcsPingMinutes: 1 to 239
    ...[65_535, 65_536], // socketPort and tlsPort: 1 to 65535
    ...[59, 60, 2_147_483, 2_147_484], // cloudflareDdnsIntervalSeconds: 60 to 2147483
    // notifications: the retired provider, then every nested public and secret field.
    { defaultProvider: "unifiedpush", unifiedpush: { enabled: true } },
    {
        defaultProvider: "webpush",
        fcm: { enabled: false, oauthClientId: "client-id", oauthClientSecret: "FAKE_SECRET", serviceAccount: "{}" },
        webpush: {
            enabled: true,
            vapidPublicKey: "public-key",
            vapidPrivateKey: "FAKE_PRIVATE_KEY",
            vapidSubject: "mailto:owner@example.test"
        }
    }
];

/** The config the daemon would keep, or undefined when its parser refuses the input. */
function configOrUndefined(parse: () => Config): Config | undefined {
    try {
        return parse();
    } catch (error) {
        // The parsers refuse a value with a ZodError; any other error is a bug and fails the test.
        if (error instanceof z.ZodError) return undefined;
        throw error;
    }
}

/** True when the config response built from this stored config passes the shared contract. */
function responsePassesContract(config: Config): boolean {
    return SanitizedConfigResultSchema.safeParse(sanitizeConfig(config)).success;
}

/** True when the stored config holds this setting exactly as it was written. */
function keptAsWritten(config: Config, key: string, value: unknown): boolean {
    return Object.hasOwn(config, key) && isDeepStrictEqual((config as Record<string, unknown>)[key], value);
}

test("each probe value the daemon accepts for a setting keeps the config response within the contract", () => {
    const refused: string[] = [];
    const keysNeverKeptAsWritten = new Set<string>(ACCEPTED_CONFIG_PATCH_KEYS);
    // ACCEPTED_CONFIG_PATCH_KEYS is every key the daemon's config parser lets through.
    for (const key of ACCEPTED_CONFIG_PATCH_KEYS) {
        for (const value of PROBE_VALUES) {
            // A settings write parses the current config merged with the change. A restart reads the
            // saved row back through the persisted-payload migration.
            const row = { ...DEFAULT_CONFIG, [key]: value };
            const afterWrite = configOrUndefined(() => parseConfig(row));
            const afterRestart = configOrUndefined(() => migrateConfigPayload(row, "persisted"));
            if (afterWrite && keptAsWritten(afterWrite, key, value)) keysNeverKeptAsWritten.delete(key);
            if (afterWrite && !responsePassesContract(afterWrite)) {
                refused.push(`${key} = ${inspect(value)} after a write`);
            }
            if (afterRestart && !responsePassesContract(afterRestart)) {
                refused.push(`${key} = ${inspect(value)} after a restart`);
            }
        }
    }

    assert.deepEqual(refused, [], "the daemon accepts these values, but its config response then fails the contract");
    // Without this, a setting whose type matches no probe value would pass without being checked.
    // undefined never counts: the daemon clears the setting, uses its default or refuses it.
    assert.deepEqual([...keysNeverKeptAsWritten], [], "add a probe value that these settings store unchanged");
});

test("sanitizeConfig sends every field of the config response contract and no other field", () => {
    // Start from the defaults, add the seven public settings that have no default, then copy each
    // value to its legacy snake_case spelling. config_schema_version and setup_state are stored but
    // never sent, so the field comparison below also checks that sanitizeConfig leaves them out.
    const everySetting: Record<string, unknown> = {
        ...DEFAULT_CONFIG,
        proxyService: "lan-url",
        autoLockMac: true,
        startMinimized: true,
        startViaTerminal: true,
        useCustomCertificate: true,
        facetimeCalling: true,
        hideDockIcon: true
    };
    for (const [setting, { alias }] of Object.entries(CONFIG_READ_FIELDS)) {
        if (alias !== setting && Object.hasOwn(everySetting, setting)) everySetting[alias] = everySetting[setting];
    }
    const responses = [
        sanitizeConfig(parseConfig(everySetting)),
        // A stored camelCase proxyService retires proxy_service, so the legacy spelling needs its own config.
        sanitizeConfig(parseConfig({ ...DEFAULT_CONFIG, proxy_service: "lan-url" }))
    ];

    // The four fields sanitizeConfig computes itself, in the order it adds them after the copied fields.
    const computedFields = ["passwordConfigured", "tutorialIsDone", "tutorial_is_done", "notifications"];
    for (const response of responses) {
        assert.equal(SanitizedConfigResultSchema.safeParse(response).success, true, "the response passes the contract");
        // The config snapshot socket event sends this object as it is, so this field order reaches clients.
        const copiedFields = Object.keys(SanitizedConfigResultSchema.shape).filter(
            field => Object.hasOwn(response, field) && !computedFields.includes(field)
        );
        assert.deepEqual(
            Object.keys(response),
            [...copiedFields, ...computedFields],
            "the copied fields come in the contract's order, then the computed fields"
        );
    }
    const sentFields = new Set(responses.flatMap(response => Object.keys(response)));
    assert.deepEqual(
        [...sentFields].sort(),
        Object.keys(SanitizedConfigResultSchema.shape).sort(),
        "sanitizeConfig's public field list and the response contract must name the same fields"
    );
});

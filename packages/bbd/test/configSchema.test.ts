import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCEPTED_CONFIG_PATCH_KEYS } from "@bluebubbles/admin-contract";
import {
    ConfigSchema,
    CURRENT_CONFIG_SCHEMA_VERSION,
    DEFAULT_CONFIG,
    migrateConfigPayload,
    migrateConfigPayloadWithUnknownFields,
    parseConfig,
    parseConfigSafe
} from "../src/config/configSchema";
import {
    CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
} from "../src/config/cloudflareDdnsPolicy";
import { CONFIG_ALIAS_FIXTURES, PRODUCTION_CONFIG_ROW_KEYS, productionShapedConfigRow } from "./fixtures/configSpellings";

test("FCM is the default push provider", () => {
    assert.equal(DEFAULT_CONFIG.notifications.defaultProvider, "fcm");
    assert.equal(DEFAULT_CONFIG.notifications.fcm.enabled, true);
    assert.equal(DEFAULT_CONFIG.notifications.webpush.enabled, false);
});

test("parsing an empty object yields every default", () => {
    const c = parseConfig({});
    assert.equal(c.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
    assert.equal(c.setupState, "required");
    assert.equal(c.socketPort, 1234);
    assert.equal(c.enablePrivateApi, false);
    assert.equal(c.tunnelProvider, "none");
    assert.equal(c.notifications.defaultProvider, "fcm");
});

test("schema metadata is required on current payload objects rather than silently field-defaulted", () => {
    assert.equal(ConfigSchema.safeParse({}).success, false);
    assert.equal(ConfigSchema.safeParse({ configSchemaVersion: 1 }).success, false);
    assert.equal(ConfigSchema.safeParse({ setupState: "required" }).success, false);
});

test("fresh version-0 payloads always require setup and discard legacy tutorial flags", () => {
    const input = { socketPort: 4321, tutorialIsDone: true };
    const before = structuredClone(input);
    const migrated = migrateConfigPayload(input, "fresh");

    assert.equal(migrated.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
    assert.equal(migrated.setupState, "required");
    assert.equal(migrated.socketPort, 4321);
    assert.equal("tutorialIsDone" in migrated, false);
    assert.deepEqual(input, before, "migration must not mutate its input");
});

test("temporary parseConfig compatibility preserves valid unversioned tutorial decisions", () => {
    const fixtures = [
        [{ tutorialIsDone: true }, "tutorialIsDone", true, "complete"],
        [{ tutorialIsDone: false }, "tutorialIsDone", false, "required"]
    ] as const;

    for (const [input, key, value, expectedState] of fixtures) {
        const parsed = parseConfig(input);
        assert.equal(parsed.setupState, expectedState);
        assert.equal(parsed[key], value, `${key} remains available to the temporary compatibility path`);
    }
});

test("temporary parseConfig compatibility requires a valid tutorial boolean", () => {
    assert.equal(parseConfig({}).setupState, "required");
    assert.equal(parseConfig({ socketPort: 4321 }).setupState, "required");
    assert.equal(parseConfigSafe({ tutorialIsDone: "yes" }).success, false);
    assert.equal(parseConfigSafe({ tutorialIsDone: null }).success, false);
    assert.equal(parseConfigSafe({ tutorial_is_done: true }).success, false, "the snake_case flag is an unknown key");
});

test("temporary parseConfig tutorial flags cannot override current-version setupState", () => {
    const required = parseConfig({ ...DEFAULT_CONFIG, setupState: "required", tutorialIsDone: true });
    const complete = parseConfig({ ...DEFAULT_CONFIG, setupState: "complete", tutorialIsDone: false });

    assert.equal(required.setupState, "required");
    assert.equal(required.tutorialIsDone, true, "the flag is retained only for the old consumer");
    assert.equal(complete.setupState, "complete");
    assert.equal(complete.tutorialIsDone, false, "the flag is retained only for the old consumer");
});

test("the tutorial flag and the Zrok command are explicit, strict, optional schemas", () => {
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const fixtures: ReadonlyArray<readonly [string, unknown, unknown]> = [
        ["tutorialIsDone", true, "true"],
        ["enableZrok", true, "true"]
    ];

    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing these keys does not bump the payload version");
    for (const [key, valid, invalid] of fixtures) {
        const parsed = parseConfig({ ...base, [key]: valid }) as Record<string, unknown>;
        assert.equal(parsed[key], valid, `${key}: a valid value round-trips exactly`);

        const tombstoned = parseConfig({ ...base, [key]: undefined }) as Record<string, unknown>;
        assert.equal(Object.hasOwn(tombstoned, key), false, `${key}: undefined normalizes to absence`);

        assert.equal(
            parseConfigSafe({ ...base, [key]: invalid }).success,
            false,
            `${key}: malformed direct input is rejected rather than riding passthrough`
        );
    }

    const unknownKey = "PENDING_UNKNOWN_QUARANTINE_KEY_CANARY";
    const unknownValue = "PENDING_UNKNOWN_QUARANTINE_VALUE_CANARY";
    assert.throws(
        () => parseConfig({ ...base, [unknownKey]: unknownValue }),
        error => {
            assert.ok(error instanceof Error);
            const rendered = `${String(error)} ${JSON.stringify(error)}`;
            assert.match(rendered, /Unknown configuration fields are not allowed/);
            assert.equal(rendered.includes(unknownKey), false);
            assert.equal(rendered.includes(unknownValue), false);
            return true;
        },
        "direct unknown fields fail with a fixed non-reflective error"
    );
});

test("persisted top-level unknown fields partition exactly without gaining config authority", () => {
    const source = JSON.parse(`{
        "configSchemaVersion": 1,
        "setupState": "complete",
        "socketPort": 4321,
        "computerId": "retired-runtime-identity",
        "zrokReserveTunnel": false,
        "zrokToken": "retired-zrok-token",
        "futurePrivateState": {"nested":[1,null,{"keep":true}]},
        "__proto__": {"polluted":true}
    }`) as Record<string, unknown>;
    const before = structuredClone(source);

    const migrated = migrateConfigPayloadWithUnknownFields(source, "persisted");

    assert.deepEqual(source, before, "partition and migration are clone-first");
    assert.equal(migrated.config.socketPort, 4321);
    assert.equal(Object.hasOwn(migrated.config, "futurePrivateState"), false);
    assert.equal(Object.hasOwn(migrated.config, "computerId"), false, "retired identity follows cleanup");
    assert.equal(Object.hasOwn(migrated.config, "zrokReserveTunnel"), false, "retired Zrok follows cleanup");
    assert.equal(Object.hasOwn(migrated.config, "zrokToken"), false, "retired Zrok token follows cleanup");
    assert.deepEqual(migrated.quarantinedUnknownFields.futurePrivateState, {
        nested: [1, null, { keep: true }]
    });
    assert.deepEqual(migrated.quarantinedUnknownFields.__proto__, { polluted: true });
    assert.equal(Object.hasOwn(migrated.quarantinedUnknownFields, "computerId"), false);
    assert.equal(Object.hasOwn(migrated.quarantinedUnknownFields, "zrokReserveTunnel"), false);
    assert.equal(Object.hasOwn(migrated.quarantinedUnknownFields, "zrokToken"), false);
    assert.equal(Object.hasOwn(migrateConfigPayload(source, "persisted"), "futurePrivateState"), false);
});

test("fresh and direct config boundaries reject every kind of unknown own key", () => {
    const unknownKey = "UNKNOWN_SCHEMA_KEY_CANARY";
    const unknownValue = "UNKNOWN_SCHEMA_VALUE_CANARY";
    const enumerable = { ...DEFAULT_CONFIG, [unknownKey]: unknownValue } as Record<PropertyKey, unknown>;
    const symbol = { ...DEFAULT_CONFIG } as Record<PropertyKey, unknown>;
    symbol[Symbol("UNKNOWN_SCHEMA_SYMBOL_CANARY")] = unknownValue;
    const nonEnumerable = { ...DEFAULT_CONFIG } as Record<PropertyKey, unknown>;
    Object.defineProperty(nonEnumerable, unknownKey, { value: unknownValue, enumerable: false });
    const constructorLike = JSON.parse(
        JSON.stringify({ ...DEFAULT_CONFIG, constructor: unknownValue })
    ) as Record<PropertyKey, unknown>;
    const prototypeLike = {
        ...DEFAULT_CONFIG,
        ...(JSON.parse(`{"__proto__":"${unknownValue}"}`) as Record<string, unknown>)
    } as Record<PropertyKey, unknown>;
    assert.equal(Object.hasOwn(prototypeLike, "__proto__"), true, "fixture has an inert own JSON __proto__ key");

    for (const input of [enumerable, symbol, nonEnumerable, constructorLike, prototypeLike]) {
        for (const parse of [
            () => ConfigSchema.parse(input),
            () => parseConfig(input),
            () => migrateConfigPayload(input, "fresh")
        ]) {
            assert.throws(parse, error => {
                assert.ok(error instanceof Error);
                const rendered = `${String(error)} ${JSON.stringify(error)}`;
                assert.match(rendered, /Unknown configuration fields are not allowed/);
                assert.equal(rendered.includes(unknownKey), false);
                assert.equal(rendered.includes(unknownValue), false);
                assert.equal(rendered.includes("__proto__"), false);
                return true;
            });
        }
    }
});

test("direct config boundaries reject non-plain configuration containers", () => {
    for (const input of [new Date(0), new Map<string, unknown>(), new Set<unknown>()]) {
        for (const parse of [
            () => ConfigSchema.parse(input),
            () => parseConfig(input),
            () => migrateConfigPayload(input, "fresh"),
            () => migrateConfigPayload(input, "persisted")
        ]) {
            assert.throws(parse, /Unknown configuration fields are not allowed/);
        }
    }
});

test("direct config boundaries reject accessors and proxy traps without executing or reflecting them", () => {
    const getterCanary = "UNKNOWN_CONFIG_GETTER_ERROR_CANARY";
    const proxyCanary = "UNKNOWN_CONFIG_PROXY_ERROR_CANARY";
    let getterCalls = 0;
    const acceptedGetter = { ...DEFAULT_CONFIG } as Record<string, unknown>;
    Object.defineProperty(acceptedGetter, "socketPort", {
        enumerable: true,
        get: () => {
            getterCalls += 1;
            throw new Error(getterCanary);
        }
    });
    const unknownGetter = { ...DEFAULT_CONFIG } as Record<string, unknown>;
    Object.defineProperty(unknownGetter, "unknownGetter", {
        enumerable: true,
        get: () => {
            getterCalls += 1;
            throw new Error(getterCanary);
        }
    });
    const trapped = new Proxy(
        { ...DEFAULT_CONFIG },
        {
            ownKeys: () => {
                throw new Error(proxyCanary);
            }
        }
    );

    for (const input of [acceptedGetter, unknownGetter, trapped]) {
        for (const parse of [
            () => ConfigSchema.parse(input),
            () => parseConfig(input),
            () => migrateConfigPayload(input, "fresh"),
            () => migrateConfigPayload(input, "persisted")
        ]) {
            assert.throws(parse, error => {
                assert.ok(error instanceof Error);
                const rendered = `${String(error)} ${JSON.stringify(error)}`;
                assert.match(rendered, /Unknown configuration fields are not allowed/);
                assert.equal(rendered.includes(getterCanary), false);
                assert.equal(rendered.includes(proxyCanary), false);
                return true;
            });
        }
    }
    assert.equal(getterCalls, 0, "top-level accessors are inspected but never invoked");
});

test("persisted metadata, secret and Zrok enablement aliases are dropped, and retired credentials discarded", () => {
    const cloudflareAliasCanary = "PERSISTED_CLOUDFLARE_ALIAS_CANARY";
    const smbAliasCanary = "PERSISTED_SMB_ALIAS_CANARY";
    const input = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        config_schema_version: 1,
        setup_state: "required",
        cloudflare_ddns_api_token: cloudflareAliasCanary,
        message_backup_smb_password: smbAliasCanary,
        enableZrok: true,
        enable_zrok: false,
        zrokToken: "canonical-zrok-token",
        zrok_token: "legacy-zrok-token",
        unrelated_passthrough: { remains: "exact" }
    };
    const before = structuredClone(input);
    const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

    assert.deepEqual(input, before, "migration does not mutate the source object");
    assert.equal(Object.hasOwn(migrated, "config_schema_version"), false, "the version metadata alias is dropped");
    assert.equal(Object.hasOwn(migrated, "setup_state"), false, "the setup metadata alias is dropped");
    assert.equal(migrated.setupState, "complete", "the canonical setup decision remains authoritative");
    assert.equal(Object.hasOwn(migrated, "cloudflare_ddns_api_token"), false);
    assert.equal(Object.hasOwn(migrated, "message_backup_smb_password"), false);
    assert.equal(migrated.enableZrok, true, "canonical Zrok enablement remains exact");
    assert.equal(Object.hasOwn(migrated, "enable_zrok"), false, "the Zrok enablement alias is dropped");
    assert.equal(Object.hasOwn(migrated, "zrokToken"), false, "canonical Zrok token is retired");
    assert.equal(Object.hasOwn(migrated, "zrok_token"), false, "legacy Zrok token is retired");
    assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false);
    assert.equal(JSON.stringify(migrated).includes(cloudflareAliasCanary), false);
    assert.equal(JSON.stringify(migrated).includes(smbAliasCanary), false);
    assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, "cleanup is idempotent");

    const malformedMetadata = migrateConfigPayload(
        {
            ...DEFAULT_CONFIG,
            setupState: "complete",
            config_schema_version: 2,
            setup_state: "pending"
        },
        "persisted"
    ) as Record<string, unknown>;
    assert.equal(Object.hasOwn(malformedMetadata, "config_schema_version"), false);
    assert.equal(Object.hasOwn(malformedMetadata, "setup_state"), false);
    assert.equal(malformedMetadata.configSchemaVersion, 1, "canonical version remains authoritative");
    assert.equal(malformedMetadata.setupState, "complete", "canonical setup remains authoritative");
});

test("a malformed persisted enableZrok stops the load, while a malformed enable_zrok alias is dropped", () => {
    const input = { ...DEFAULT_CONFIG, setupState: "complete" as const, enableZrok: "true" };
    const before = structuredClone(input);
    assert.throws(
        () => migrateConfigPayload(input, "persisted"),
        /enableZrok/,
        "active malformed state remains a recoverable boot error"
    );
    assert.deepEqual(input, before, "failed migration leaves the source byte-shape unchanged");

    const aliasInput = { ...DEFAULT_CONFIG, setupState: "complete" as const, enable_zrok: 1 };
    const aliasBefore = structuredClone(aliasInput);
    const migrated = migrateConfigPayload(aliasInput, "persisted") as Record<string, unknown>;
    assert.deepEqual(aliasInput, aliasBefore, "the load does not change its input");
    assert.equal(Object.hasOwn(migrated, "enable_zrok"), false, "the malformed alias is dropped");
    assert.equal(Object.hasOwn(migrated, "enableZrok"), false, "and never copied, so Zrok stays off");
});

test("persisted retired Zrok tokens are removed regardless of their historical value shape", () => {
    const input = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        zrokToken: { token: "PRIVATE_CANONICAL_ZROK_TOKEN_CANARY" },
        zrok_token: ["PRIVATE_ALIAS_ZROK_TOKEN_CANARY"]
    };
    const before = structuredClone(input);
    const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

    assert.deepEqual(input, before, "cleanup does not mutate the recovery payload");
    assert.equal(Object.hasOwn(migrated, "zrokToken"), false);
    assert.equal(Object.hasOwn(migrated, "zrok_token"), false);
    assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, "cleanup is idempotent");
});

test("persisted camelCase and snake_case tutorial booleans migrate into setupState", () => {
    const fixtures = [
        [{ tutorialIsDone: true }, "complete"],
        [{ tutorialIsDone: false }, "required"],
        [{ tutorial_is_done: true }, "complete"],
        [{ tutorial_is_done: false }, "required"]
    ] as const;

    for (const [input, expected] of fixtures) {
        const migrated = migrateConfigPayload(input, "persisted");
        assert.equal(migrated.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
        assert.equal(migrated.setupState, expected);
        assert.equal("tutorialIsDone" in migrated, false);
        assert.equal("tutorial_is_done" in migrated, false);
    }
});

test("a persisted payload without tutorial state is established and preserves supported values", () => {
    const migrated = migrateConfigPayload(
        {
            socketPort: 9876,
            serverAddress: "https://example.test",
            autoCaffeinate: true,
            proxyService: "lan-url",
            notifications: { defaultProvider: "webpush", webpush: { enabled: true } }
        },
        "persisted"
    );

    assert.equal(migrated.setupState, "complete");
    assert.equal(migrated.socketPort, 9876);
    assert.equal(migrated.serverAddress, "https://example.test");
    assert.equal(migrated.autoCaffeinate, true);
    assert.equal(migrated.proxyService, "lan-url");
    assert.equal(migrated.notifications.defaultProvider, "webpush");
    assert.equal(migrated.notifications.webpush.enabled, true);
});

test("proxy-service fields accept historical strings and null while ordinary parsing rejects malformed types", () => {
    const accepted = ["", "Zrok", "Dynamic DNS", "lan-url", "cloudflare", "ngrok", null] as const;
    const rejected = [42, true, ["lan-url"], { provider: "lan-url" }] as const;

    for (const value of accepted) {
        const parsed = parseConfig({ proxyService: value });
        assert.equal(parsed.proxyService, value, `${String(value)} round-trips exactly`);
    }
    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ proxyService: value }).success,
            false,
            `${JSON.stringify(value)} is rejected outside persisted migration`
        );
    }

    assert.equal(Object.hasOwn(parseConfig({ proxyService: undefined }), "proxyService"), false, "the tombstone is absence");
    assert.equal(parseConfigSafe({ proxy_service: "lan-url" }).success, false, "the snake_case spelling is an unknown key");
});

test("every setting has one camelCase name with an exact direct-write value policy", () => {
    const booleans = { accepted: [true, false], rejected: ["true", 0, 1, null, [true], { enabled: true }] };
    const ports = {
        accepted: [1, 4321, 65_535],
        rejected: [0, -1, 65_536, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1234", true, null, [1234], { port: 1234 }]
    };
    // Open strings: no trimming, case folding or URL checks at this layer.
    const strings = {
        accepted: ["", "  Mixed.Case.Example.TEST.\n  ", "x".repeat(5_000)],
        rejected: [0, true, null, ["x"], { value: "x" }]
    };
    const wholeNumbersFromOne = {
        accepted: [1, 7, Number.MAX_SAFE_INTEGER],
        rejected: [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", true, null, [5], { minutes: 5 }]
    };
    const policies: Record<string, { accepted: readonly unknown[]; rejected: readonly unknown[] }> = {
        configSchemaVersion: { accepted: [1], rejected: [2, "1", null] },
        setupState: { accepted: ["required", "complete"], rejected: ["pending", "", true, null] },
        tutorialIsDone: booleans,
        socketPort: ports,
        serverAddress: strings,
        password: strings,
        autoCaffeinate: booleans,
        autoStart: booleans,
        // Every other value is repaired to "unset" (see the coercion tests below), never rejected.
        autoStartMethod: { accepted: ["unset", "login-item"], rejected: [] },
        enablePrivateApi: booleans,
        encryptComs: booleans,
        // "cloudflare" is repaired to "none" (see the coercion tests below).
        tunnelProvider: { accepted: ["zrok", "lan", "none"], rejected: ["ngrok", "", "ZROK", true, 1, null, {}] },
        enableZrok: booleans,
        proxyService: { accepted: ["", "Zrok", "Dynamic DNS", "lan-url", null], rejected: [42, true, ["lan-url"], {}] },
        startViaTerminal: booleans,
        useCustomCertificate: booleans,
        hideDockIcon: booleans,
        startMinimized: booleans,
        cloudflareDdnsEnabled: booleans,
        cloudflareDdnsApiToken: strings,
        cloudflareDdnsRecord: strings,
        cloudflareDdnsZone: strings,
        cloudflareDdnsProxied: booleans,
        cloudflareDdnsIntervalSeconds: {
            accepted: [CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS, 300, CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS],
            rejected: [
                CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1,
                CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS + 1,
                1.5,
                Number.NaN,
                Number.POSITIVE_INFINITY,
                "300",
                null
            ]
        },
        tlsEnabled: booleans,
        tlsPort: ports,
        tlsMode: {
            accepted: ["self-signed", "letsencrypt", "custom"],
            rejected: ["Self-Signed", "unknown", "", true, 1, null, { mode: "custom" }]
        },
        tlsCertPath: strings,
        tlsKeyPath: strings,
        tlsDomain: strings,
        acmeEmail: strings,
        acmeStaging: booleans,
        rcsEnabled: booleans,
        rcsPingMinutes: { accepted: [1, 20, 239], rejected: [0, 240, 1.5, "20", true, null] },
        rcsReconcileEnabled: booleans,
        imessageRestoredFeaturesEnabled: booleans,
        rcsDiscoveryMinutes: wholeNumbersFromOne,
        openFindmyOnStartup: booleans,
        messageBackupEnabled: booleans,
        messageBackupDestinationType: { accepted: ["folder", "smb"], rejected: ["ftp", "SMB", "", 0, false, null, ["smb"]] },
        messageBackupFolderPath: strings,
        messageBackupSmbUrl: strings,
        messageBackupSmbUsername: strings,
        messageBackupSmbPassword: strings,
        messageBackupInterval: { accepted: ["hourly", "daily", "weekly"], rejected: ["monthly", "Daily", "", 0, null] },
        messageBackupRetainSnapshots: wholeNumbersFromOne,
        persistLogs: booleans,
        errorLogIngestionEnabled: booleans,
        exposeAppleScreening: booleans
    };
    // notifications is a nested object with tests of its own.
    assert.deepEqual(
        Object.keys(policies).sort(),
        ACCEPTED_CONFIG_PATCH_KEYS.filter(key => key !== "notifications").sort(),
        "every accepted key has a policy row"
    );

    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const [key, { accepted, rejected }] of Object.entries(policies)) {
        for (const value of accepted) {
            const parsed = parseConfig({ ...base, [key]: value }) as Record<string, unknown>;
            assert.deepEqual(parsed[key], value, `${key}:${JSON.stringify(value)} round-trips exactly`);
        }
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ ...base, [key]: value }).success,
                false,
                `${key}:${String(value)} is rejected by direct parsing`
            );
            // A fresh payload's tutorial flag is discarded before parsing (see the version-0 tests above).
            if (key === "tutorialIsDone") continue;
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                `${key}:${String(value)} is rejected as a new payload rather than repaired`
            );
        }
    }

    // The optional settings have no default: absence stays distinct, and undefined clears them.
    const optional = Object.keys(policies).filter(key => !Object.hasOwn(DEFAULT_CONFIG, key)).sort();
    assert.deepEqual(optional, [
        "enableZrok",
        "hideDockIcon",
        "proxyService",
        "startMinimized",
        "startViaTerminal",
        "tutorialIsDone",
        "useCustomCertificate"
    ]);
    for (const key of optional) {
        assert.equal(Object.hasOwn(parseConfig({}), key), false, `${key}: no default is synthesized`);
        assert.equal(
            Object.hasOwn(parseConfig({ ...base, [key]: undefined }), key),
            false,
            `${key}: undefined normalizes to absence`
        );
    }
});

test("every snake_case spelling is an unknown field for direct and fresh callers", () => {
    for (const fixture of CONFIG_ALIAS_FIXTURES) {
        const input = { ...DEFAULT_CONFIG, [fixture.alias]: fixture.aliasValue };
        for (const parse of [
            () => ConfigSchema.parse(input),
            () => parseConfig(input),
            () => migrateConfigPayload(input, "fresh")
        ]) {
            assert.throws(parse, /Unknown configuration fields are not allowed/, fixture.alias);
        }
    }
});

test("persisted start-via-terminal repair is leaf-local and drops the snake_case alias", () => {
    const canary = "PERSISTED_START_VIA_TERMINAL_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { startViaTerminal: true },
            expected: { startViaTerminal: true }
        },
        {
            name: "legacy-only value",
            patch: { start_via_terminal: false },
            expected: {}
        },
        {
            name: "same-value duplicate",
            patch: { startViaTerminal: true, start_via_terminal: true },
            expected: { startViaTerminal: true }
        },
        {
            name: "canonical true and legacy false collision",
            patch: { startViaTerminal: true, start_via_terminal: false },
            expected: { startViaTerminal: true }
        },
        {
            name: "canonical false and legacy true collision",
            patch: { startViaTerminal: false, start_via_terminal: true },
            expected: { startViaTerminal: false }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { startViaTerminal: { marker: canary }, start_via_terminal: false },
            expected: {}
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { startViaTerminal: true, start_via_terminal: { marker: canary } },
            expected: { startViaTerminal: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { startViaTerminal: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { start_via_terminal: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: {
                startViaTerminal: { marker: canary },
                start_via_terminal: [canary]
            },
            expected: {}
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, fixture.name);
        assert.equal(migrated.setupState, "complete", fixture.name);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
            assert.equal(
                Object.hasOwn(migrated, key),
                Object.hasOwn(fixture.expected, key),
                `${fixture.name}: ${key} presence`
            );
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key]);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: raw poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("fresh and direct parsing rejects both retired Auto Lock spellings including undefined", () => {
    const privateCanary = "RETIRED_AUTO_LOCK_MAC_VALUE_CANARY";

    for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
        // true and false are the values older builds stored; no value may be stored any more.
        for (const value of [true, false, privateCanary, undefined]) {
            for (const parse of [
                () => ConfigSchema.parse({ ...DEFAULT_CONFIG, [key]: value }),
                () => parseConfig({ [key]: value }),
                () => migrateConfigPayload({ [key]: value }, "fresh")
            ]) {
                assert.throws(parse, error => {
                    assert.equal(error instanceof Error, true, `${key}: direct/fresh rejection is an error`);
                    const issues = (error as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues ?? [];
                    assert.equal(
                        issues.some(issue =>
                            issue.path[0] === key &&
                            issue.message === "Auto Lock Mac is retired and cannot be stored"
                        ),
                        true,
                        `${key}: retirement supplies the fixed issue path and message`
                    );
                    assert.equal(JSON.stringify(error).includes(privateCanary), false, `${key}: value is not reflected`);
                    return true;
                });
            }
        }
    }
});

test("persisted retired Auto Lock spellings are removed whatever their value and never quarantined", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "retiring Auto Lock keeps the payload version, so an older build can still read the row"
    );
    const canary = "PERSISTED_AUTO_LOCK_MAC_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{ name: string; patch: Record<string, unknown> }> = [
        { name: "canonical-only value", patch: { autoLockMac: true } },
        { name: "legacy-only value", patch: { auto_lock_mac: false } },
        { name: "same-value duplicate", patch: { autoLockMac: true, auto_lock_mac: true } },
        { name: "opposing collision", patch: { autoLockMac: true, auto_lock_mac: false } },
        { name: "reverse opposing collision", patch: { autoLockMac: false, auto_lock_mac: true } },
        {
            name: "malformed canonical with legacy sibling",
            patch: { autoLockMac: { marker: canary }, auto_lock_mac: false }
        },
        {
            name: "canonical with malformed legacy sibling",
            patch: { autoLockMac: true, auto_lock_mac: { marker: canary } }
        },
        { name: "malformed canonical-only value", patch: { autoLockMac: { marker: canary } } },
        { name: "malformed legacy-only value", patch: { auto_lock_mac: { marker: canary } } },
        { name: "both malformed spellings", patch: { autoLockMac: { marker: canary }, auto_lock_mac: [canary] } }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayloadWithUnknownFields(input, "persisted");
        const config = migrated.config as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(config.configSchemaVersion, 1, fixture.name);
        assert.equal(config.setupState, "complete", fixture.name);
        assert.equal(config.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
            assert.equal(Object.hasOwn(config, key), false, `${fixture.name}: ${key} is removed`);
            assert.equal(
                Object.hasOwn(migrated.quarantinedUnknownFields, key),
                false,
                `${fixture.name}: ${key} is not moved to the recovery row`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: the value is discarded`);
        assert.deepEqual(
            migrateConfigPayload(config, "persisted"),
            config,
            `${fixture.name}: removal is idempotent`
        );
    }
});

test("fresh and direct parsing rejects every retired FaceTime spelling including undefined", () => {
    const privateCanary = "RETIRED_FACETIME_VALUE_CANARY";

    for (const key of ["enableFtPrivateApi", "enable_ft_private_api", "facetimeCalling", "facetime_calling"] as const) {
        // true and false are the values older builds stored; no value may be stored any more.
        for (const value of [true, false, privateCanary, undefined]) {
            for (const parse of [
                () => ConfigSchema.parse({ ...DEFAULT_CONFIG, [key]: value }),
                () => parseConfig({ [key]: value }),
                () => migrateConfigPayload({ [key]: value }, "fresh")
            ]) {
                assert.throws(parse, error => {
                    assert.equal(error instanceof Error, true, `${key}: direct/fresh rejection is an error`);
                    const issues = (error as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues ?? [];
                    assert.equal(
                        issues.some(
                            issue =>
                                issue.path[0] === key && issue.message === "FaceTime is retired and cannot be stored"
                        ),
                        true,
                        `${key}: retirement supplies the fixed issue path and message`
                    );
                    assert.equal(
                        JSON.stringify(error).includes(privateCanary),
                        false,
                        `${key}: value is not reflected`
                    );
                    return true;
                });
            }
        }
    }
});

test("persisted retired FaceTime spellings are removed whatever their value and never quarantined", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "retiring FaceTime keeps the payload version, so an older build can still read the row"
    );
    const canary = "PERSISTED_FACETIME_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{ name: string; patch: Record<string, unknown> }> = [
        { name: "production's stored switch", patch: { enableFtPrivateApi: false } },
        { name: "an older saved true", patch: { enableFtPrivateApi: true, facetimeCalling: true } },
        { name: "aliases only", patch: { enable_ft_private_api: true, facetime_calling: false } },
        {
            name: "all four spellings",
            patch: {
                enableFtPrivateApi: true,
                enable_ft_private_api: false,
                facetimeCalling: false,
                facetime_calling: true
            }
        },
        { name: "malformed values", patch: { enableFtPrivateApi: { marker: canary }, facetimeCalling: [canary] } }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayloadWithUnknownFields(input, "persisted");
        const config = migrated.config as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(config.configSchemaVersion, 1, fixture.name);
        assert.equal(config.setupState, "complete", fixture.name);
        assert.equal(config.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of [
            "enableFtPrivateApi",
            "enable_ft_private_api",
            "facetimeCalling",
            "facetime_calling"
        ] as const) {
            assert.equal(Object.hasOwn(config, key), false, `${fixture.name}: ${key} is removed`);
            assert.equal(
                Object.hasOwn(migrated.quarantinedUnknownFields, key),
                false,
                `${fixture.name}: ${key} is not moved to the recovery row`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: the value is discarded`);
        assert.deepEqual(migrateConfigPayload(config, "persisted"), config, `${fixture.name}: removal is idempotent`);
    }
});

test("persisted custom-certificate repair is leaf-local and drops the snake_case alias", () => {
    const canary = "PERSISTED_USE_CUSTOM_CERTIFICATE_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { useCustomCertificate: true },
            expected: { useCustomCertificate: true }
        },
        {
            name: "legacy-only value",
            patch: { use_custom_certificate: false },
            expected: {}
        },
        {
            name: "same-value duplicate",
            patch: { useCustomCertificate: true, use_custom_certificate: true },
            expected: { useCustomCertificate: true }
        },
        {
            name: "opposing healthy collision",
            patch: { useCustomCertificate: true, use_custom_certificate: false },
            expected: { useCustomCertificate: true }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { useCustomCertificate: false, use_custom_certificate: true },
            expected: { useCustomCertificate: false }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: false },
            expected: {}
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { useCustomCertificate: true, use_custom_certificate: { marker: canary } },
            expected: { useCustomCertificate: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { useCustomCertificate: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { use_custom_certificate: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: [canary] },
            expected: {}
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, fixture.name);
        assert.equal(migrated.setupState, "complete", fixture.name);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
            assert.equal(
                Object.hasOwn(migrated, key),
                Object.hasOwn(fixture.expected, key),
                `${fixture.name}: ${key} presence`
            );
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key]);
        }
        assert.equal(
            JSON.stringify(migrated).includes(canary),
            false,
            `${fixture.name}: raw poison is discarded`
        );
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("persisted Hide Dock repair is leaf-local and drops the snake_case alias", () => {
    const canary = "PERSISTED_HIDE_DOCK_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { hideDockIcon: true },
            expected: { hideDockIcon: true }
        },
        {
            name: "legacy-only value",
            patch: { hide_dock_icon: false },
            expected: {}
        },
        {
            name: "same-value duplicate",
            patch: { hideDockIcon: true, hide_dock_icon: true },
            expected: { hideDockIcon: true }
        },
        {
            name: "opposing healthy collision",
            patch: { hideDockIcon: true, hide_dock_icon: false },
            expected: { hideDockIcon: true }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { hideDockIcon: false, hide_dock_icon: true },
            expected: { hideDockIcon: false }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { hideDockIcon: { marker: canary }, hide_dock_icon: false },
            expected: {}
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { hideDockIcon: true, hide_dock_icon: { marker: canary } },
            expected: { hideDockIcon: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { hideDockIcon: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { hide_dock_icon: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: { hideDockIcon: { marker: canary }, hide_dock_icon: [canary] },
            expected: {}
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, fixture.name);
        assert.equal(migrated.setupState, "complete", fixture.name);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of ["hideDockIcon", "hide_dock_icon"] as const) {
            assert.equal(
                Object.hasOwn(migrated, key),
                Object.hasOwn(fixture.expected, key),
                `${fixture.name}: ${key} presence`
            );
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key]);
        }
        assert.equal(
            JSON.stringify(migrated).includes(canary),
            false,
            `${fixture.name}: raw poison is discarded`
        );
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("persisted start-minimized repair is leaf-local and drops the snake_case alias", () => {
    const canary = "PERSISTED_START_MINIMIZED_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { startMinimized: true },
            expected: { startMinimized: true }
        },
        {
            name: "legacy-only value",
            patch: { start_minimized: false },
            expected: {}
        },
        {
            name: "same-value duplicate",
            patch: { startMinimized: true, start_minimized: true },
            expected: { startMinimized: true }
        },
        {
            name: "opposing healthy collision",
            patch: { startMinimized: true, start_minimized: false },
            expected: { startMinimized: true }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { startMinimized: false, start_minimized: true },
            expected: { startMinimized: false }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { startMinimized: { marker: canary }, start_minimized: false },
            expected: {}
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { startMinimized: true, start_minimized: { marker: canary } },
            expected: { startMinimized: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { startMinimized: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { start_minimized: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: { startMinimized: { marker: canary }, start_minimized: [canary] },
            expected: {}
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, fixture.name);
        assert.equal(migrated.setupState, "complete", fixture.name);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        for (const key of ["startMinimized", "start_minimized"] as const) {
            assert.equal(
                Object.hasOwn(migrated, key),
                Object.hasOwn(fixture.expected, key),
                `${fixture.name}: ${key} presence`
            );
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key]);
        }
        assert.equal(
            JSON.stringify(migrated).includes(canary),
            false,
            `${fixture.name}: raw poison is discarded`
        );
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("persisted proxy corruption is discarded fail-closed and an alias-only value moves to proxyService", () => {
    const canary = "PERSISTED_PROXY_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, unknown>;
    }> = [
        {
            name: "canonical LAN-shaped array",
            patch: { proxyService: ["lan-url"] },
            expected: {}
        },
        {
            name: "legacy LAN-shaped array",
            patch: { proxy_service: ["lan-url"] },
            expected: {}
        },
        {
            name: "malformed canonical with valid LAN alias",
            patch: { proxyService: { marker: canary }, proxy_service: "lan-url" },
            expected: {}
        },
        {
            name: "valid canonical with malformed alias",
            patch: { proxyService: "Zrok", proxy_service: { marker: canary } },
            expected: { proxyService: "Zrok" }
        },
        {
            name: "valid legacy-only value",
            patch: { proxy_service: "Dynamic DNS" },
            expected: { proxyService: "Dynamic DNS" }
        },
        {
            name: "healthy collision including explicit null",
            patch: { proxyService: null, proxy_service: "lan-url" },
            expected: { proxyService: null }
        },
        {
            name: "canonical non-LAN string shadows a LAN alias",
            patch: { proxyService: "Zrok", proxy_service: "lan-url" },
            expected: { proxyService: "Zrok" }
        },
        {
            name: "canonical LAN string shadows a non-LAN alias",
            patch: { proxyService: "lan-url", proxy_service: "Zrok" },
            expected: { proxyService: "lan-url" }
        },
        {
            name: "same-value duplicate is canonicalized",
            patch: { proxyService: "Dynamic DNS", proxy_service: "Dynamic DNS" },
            expected: { proxyService: "Dynamic DNS" }
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: input remains untouched`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated values survive`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        for (const key of ["proxyService", "proxy_service"] as const) {
            assert.equal(
                Object.hasOwn(migrated, key),
                Object.hasOwn(fixture.expected, key),
                `${fixture.name}: ${key} presence`
            );
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key]);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: raw poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: cleanup is idempotent`
        );
    }

    assert.throws(
        () => migrateConfigPayload({ ...base, proxyService: ["lan-url"] }, "fresh"),
        /proxyService/,
        "fresh payloads never receive persisted-row repair"
    );
});

test("current setupState wins over stale aliases and cleaned payloads are idempotent", () => {
    const required = migrateConfigPayload({ socketPort: 2468, tutorialIsDone: false }, "persisted");
    const complete = migrateConfigPayload({ socketPort: 8642, tutorial_is_done: true }, "persisted");
    assert.deepEqual(migrateConfigPayload(required, "persisted"), required);
    assert.deepEqual(migrateConfigPayload(complete, "persisted"), complete);

    const requiredWithStaleCamel = { ...required, tutorialIsDone: true };
    const cleanedRequired = migrateConfigPayload(requiredWithStaleCamel, "persisted");
    assert.equal(cleanedRequired.setupState, "required");
    assert.equal("tutorialIsDone" in cleanedRequired, false);

    const completeWithStaleSnake = { ...complete, tutorial_is_done: false };
    const cleanedComplete = migrateConfigPayload(completeWithStaleSnake, "persisted");
    assert.equal(cleanedComplete.setupState, "complete");
    assert.equal("tutorial_is_done" in cleanedComplete, false);
    assert.deepEqual(migrateConfigPayload(cleanedRequired, "persisted"), cleanedRequired);
    assert.deepEqual(migrateConfigPayload(cleanedComplete, "persisted"), cleanedComplete);
});

test("malformed current setup state and unknown future schema versions are rejected without mutation", () => {
    assert.throws(
        () => migrateConfigPayload({ configSchemaVersion: 1 }, "persisted"),
        /setupState/
    );
    assert.throws(
        () => migrateConfigPayload({ configSchemaVersion: 1, setupState: "done" }, "persisted"),
        /setupState/
    );

    const future = { configSchemaVersion: 2, setupState: "complete", socketPort: 9999 };
    const before = structuredClone(future);
    assert.throws(() => migrateConfigPayload(future, "persisted"), /Unsupported config schema version 2/);
    assert.deepEqual(future, before);
});

test("payload migration retains the existing removed-value coercions", () => {
    const migrated = migrateConfigPayload(
        {
            tutorial_is_done: true,
            tunnelProvider: "cloudflare",
            autoStartMethod: "launch-agent",
            notifications: { defaultProvider: "unifiedpush", unifiedpush: { enabled: true } }
        },
        "persisted"
    );

    assert.equal(migrated.setupState, "complete");
    assert.equal(migrated.tunnelProvider, "none");
    assert.equal(migrated.autoStartMethod, "login-item");
    assert.equal(migrated.notifications.defaultProvider, "fcm");
    assert.equal("unifiedpush" in migrated.notifications, false);
});

test("invalid values are rejected", () => {
    assert.equal(parseConfigSafe({ socketPort: 70000 }).success, false);
    assert.equal(parseConfigSafe({ notifications: { defaultProvider: "telegram" } }).success, false);
    assert.equal(parseConfigSafe({ tunnelProvider: "wireguard" }).success, false);
});

test("Cloudflare DDNS intervals are finite integers inside the safe timer range", () => {
    assert.equal(DEFAULT_CONFIG.cloudflareDdnsIntervalSeconds, CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS);
    assert.equal(
        parseConfig({ cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS })
            .cloudflareDdnsIntervalSeconds,
        CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
    );
    assert.equal(
        parseConfig({ cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS })
            .cloudflareDdnsIntervalSeconds,
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
    );
    for (const invalid of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        59,
        60.5,
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS + 1,
        Number.MAX_VALUE
    ]) {
        assert.equal(parseConfigSafe({ cloudflareDdnsIntervalSeconds: invalid }).success, false, String(invalid));
    }
});

test("valid overrides apply; unspecified sub-keys keep their defaults", () => {
    const c = parseConfig({
        socketPort: 8080,
        notifications: { defaultProvider: "webpush", webpush: { enabled: true } }
    });
    assert.equal(c.socketPort, 8080);
    assert.equal(c.notifications.defaultProvider, "webpush");
    assert.equal(c.notifications.webpush.enabled, true);
    assert.equal(c.notifications.fcm.enabled, true);
});

test("legacy config persisted with the removed UnifiedPush provider loads instead of crashing", () => {
    // An earlier build stored defaultProvider "unifiedpush" + a unifiedpush sub-object;
    // the preprocess remaps it to FCM and drops the dead key rather than failing the enum.
    const c = parseConfig({ notifications: { defaultProvider: "unifiedpush", unifiedpush: { enabled: true } } });
    assert.equal(c.notifications.defaultProvider, "fcm");
    assert.equal("unifiedpush" in c.notifications, false);
});

test("a legacy tunnelProvider of 'cloudflare' (removed option) coerces to 'none' instead of crashing", () => {
    const c = parseConfig({ tunnelProvider: "cloudflare" });
    assert.equal(c.tunnelProvider, "none");
    assert.equal(parseConfigSafe({ tunnelProvider: "cloudflare" }).success, true);
});

test("legacy autoStartMethod 'launch-agent' (removed) folds forward to 'login-item'", () => {
    // The crash-persistent launch-agent option was removed; a user who had it should keep
    // auto-starting at login rather than losing the setting.
    const c = parseConfig({ autoStartMethod: "launch-agent" });
    assert.equal((c as Record<string, unknown>).autoStartMethod, "login-item");
});

test("an unknown autoStartMethod coerces to 'unset' and can't fail the enum on boot", () => {
    const c = parseConfig({ autoStartMethod: "garbage" });
    assert.equal((c as Record<string, unknown>).autoStartMethod, "unset");
    // The boot guard's whole point: a stale value must parse successfully, not crash.
    assert.equal(parseConfigSafe({ autoStartMethod: "garbage" }).success, true);
});

test("the old boolean autoStart:true carries forward to autoStartMethod 'login-item'", () => {
    const c = parseConfig({ autoStart: true });
    assert.equal((c as Record<string, unknown>).autoStartMethod, "login-item");
});

test("the FCM service account round-trips through the schema", () => {
    const account = { project_id: "p", client_email: "a@b.iam", private_key: "KEY" };
    const c = parseConfig({ notifications: { fcm: { enabled: true, serviceAccount: account } } });
    assert.deepEqual(c.notifications.fcm.serviceAccount, account);
});

test("persisted runtime identity leaves are removed clone-first", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "retiring derived identity does not bump the payload schema");
    const identityKeys = ["computerId", "computer_id", "detectedImessage", "detected_imessage"] as const;

    for (const fixture of [
        {
            name: "unversioned persisted row",
            payload: {
                socketPort: 4321,
                tutorial_is_done: true,
                computerId: { stale: "canonical-computer" },
                computer_id: "legacy-computer",
                detectedImessage: false,
                detected_imessage: "legacy@example.test",
                unrelated_passthrough: { remains: "exact" }
            }
        },
        {
            name: "current persisted row",
            payload: {
                ...DEFAULT_CONFIG,
                setupState: "complete" as const,
                socketPort: 4321,
                computerId: "canonical-computer",
                computer_id: 42,
                detectedImessage: "canonical@example.test",
                detected_imessage: { stale: "legacy-address" },
                unrelated_passthrough: { remains: "exact" }
            }
        }
    ]) {
        const before = structuredClone(fixture.payload);
        const migrated = migrateConfigPayload(fixture.payload, "persisted") as Record<string, unknown>;

        assert.deepEqual(fixture.payload, before, `${fixture.name}: caller input is unchanged`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema remains version 1`);
        for (const key of identityKeys) {
            assert.equal(Object.hasOwn(migrated, key), false, `${fixture.name}: ${key} is absent`);
        }
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: cleanup is idempotent`
        );
    }
});

test("persisted retired Zrok fields erase safe public intent without disabling Zrok eligibility", () => {
    const retiredKeys = [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const;
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        tunnelProvider: "zrok" as const,
        enableZrok: true,
        proxyService: "Zrok",
        unrelated_passthrough: { remains: "exact" }
    };
    const fixtures = [
        {
            name: "canonical false overrides a stale true alias",
            patch: {
                zrokReserveTunnel: false,
                zrok_reserve_tunnel: true
            }
        },
        {
            name: "alias-only false",
            patch: {
                zrok_reserve_tunnel: false
            }
        },
        {
            name: "exact false with historically inactive empty names",
            patch: {
                zrokReserveTunnel: false,
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        }
    ];

    for (const fixture of fixtures) {
        const source = { ...base, ...fixture.patch };
        const before = structuredClone(source);
        const migrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;

        assert.deepEqual(source, before, `${fixture.name}: migration is clone-first`);
        for (const key of retiredKeys) {
            assert.equal(Object.hasOwn(migrated, key), false, `${fixture.name}: ${key} is erased`);
        }
        assert.equal(migrated.tunnelProvider, "zrok", `${fixture.name}: public provider remains eligible`);
        assert.equal(migrated.enableZrok, true, `${fixture.name}: public admission remains enabled`);
        assert.equal(migrated.proxyService, "Zrok", `${fixture.name}: public dashboard selection remains intact`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: cleanup is idempotent`
        );
    }
});

test("persisted reserved-name, true, or malformed Zrok intent fails closed with canonical-presence authority", () => {
    const retiredKeys = [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const;
    const fixtures: Array<{ name: string; patch: Record<string, unknown> }> = [
        {
            name: "name-only historical state",
            patch: {}
        },
        {
            name: "canonical false cannot override a stored reserved name",
            patch: { zrokReserveTunnel: false, zrok_reserve_tunnel: false }
        },
        {
            name: "alias-only false cannot override a stored reserved name",
            patch: { zrok_reserve_tunnel: false }
        },
        {
            name: "malformed canonical reserved name remains ambiguous",
            patch: { zrokReservedName: null, zrok_reserved_name: "" }
        },
        {
            name: "malformed alias reserved name remains ambiguous",
            patch: { zrokReservedName: "", zrok_reserved_name: 0 }
        },
        {
            name: "canonical true overrides alias false",
            patch: {
                zrokReserveTunnel: true,
                zrok_reserve_tunnel: false,
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        },
        {
            name: "alias-only true",
            patch: {
                zrok_reserve_tunnel: true,
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        },
        {
            name: "alias-only malformed intent",
            patch: {
                zrok_reserve_tunnel: "false",
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        }
    ];
    for (const malformed of [null, "false", 0, {}, undefined]) {
        fixtures.push({
            name: `present malformed canonical ${String(malformed)}`,
            patch: {
                zrokReserveTunnel: malformed,
                zrok_reserve_tunnel: false,
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        });
    }

    for (const fixture of fixtures) {
        const source = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            tunnelProvider: "zrok" as const,
            tunnel_provider: "zrok",
            enableZrok: true,
            enable_zrok: true,
            proxyService: "Zrok",
            proxy_service: "Zrok",
            zrokReservedName: "Canonical Reserved Name",
            zrok_reserved_name: "legacy-reserved-name",
            unrelated_passthrough: { remains: "exact" },
            ...fixture.patch
        };
        const before = structuredClone(source);
        const migrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;

        assert.deepEqual(source, before, `${fixture.name}: migration is clone-first`);
        for (const key of retiredKeys) {
            assert.equal(Object.hasOwn(migrated, key), false, `${fixture.name}: ${key} is erased`);
        }
        assert.equal(migrated.tunnelProvider, "none", `${fixture.name}: Zrok provider is disabled`);
        assert.equal(migrated.enableZrok, false, `${fixture.name}: canonical admission is disabled`);
        assert.equal(migrated.proxyService, null, `${fixture.name}: Zrok dashboard selection is cleared`);
        for (const alias of ["tunnel_provider", "enable_zrok", "proxy_service"] as const) {
            assert.equal(Object.hasOwn(migrated, alias), false, `${fixture.name}: ${alias} is removed, not rewritten`);
        }
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: fail-closed repair is idempotent`
        );
    }
});

test("blocked retired Zrok intent preserves explicit canonical LAN and non-Zrok authority", () => {
    const source = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        tunnelProvider: "lan" as const,
        tunnel_provider: "zrok",
        enableZrok: true,
        enable_zrok: true,
        proxyService: "lan-url",
        proxy_service: "Zrok",
        zrokReserveTunnel: true,
        zrok_reserved_name: "legacy-reserved-name"
    };
    const migrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;

    assert.equal(migrated.tunnelProvider, "lan", "explicit canonical LAN provider remains authoritative");
    assert.equal(Object.hasOwn(migrated, "tunnel_provider"), false, "the stale Zrok provider alias is removed");
    assert.equal(migrated.proxyService, "lan-url", "explicit canonical LAN proxy selection remains authoritative");
    assert.equal(Object.hasOwn(migrated, "proxy_service"), false, "the stale Zrok proxy alias is removed");
    assert.equal(migrated.enableZrok, false, "canonical Zrok admission is disabled");
    assert.equal(Object.hasOwn(migrated, "enable_zrok"), false, "the Zrok admission alias is removed");
    for (const key of [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const) {
        assert.equal(Object.hasOwn(migrated, key), false, `${key} is erased`);
    }
});

test("fresh and direct parsing rejects every own retired runtime identity key including undefined", () => {
    const identityKeys = ["computerId", "computer_id", "detectedImessage", "detected_imessage"] as const;
    const privateCanary = "RETIRED_RUNTIME_IDENTITY_VALUE_CANARY";

    for (const key of identityKeys) {
        for (const value of [privateCanary, undefined]) {
            for (const parse of [
                () => ConfigSchema.parse({ ...DEFAULT_CONFIG, [key]: value }),
                () => parseConfig({ [key]: value }),
                () => migrateConfigPayload({ [key]: value }, "fresh")
            ]) {
                assert.throws(parse, error => {
                    assert.equal(error instanceof Error, true, `${key}: direct/fresh rejection is an error`);
                    assert.equal(JSON.stringify(error).includes(privateCanary), false, `${key}: value is not reflected`);
                    return true;
                });
            }
        }
    }
});

test("fresh and direct parsing rejects every own retired Zrok key including undefined", () => {
    const retiredKeys = [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const;
    const privateCanary = "RETIRED_ZROK_VALUE_CANARY";

    for (const key of retiredKeys) {
        const validHistoricalValue = key === "zrokReserveTunnel" || key === "zrok_reserve_tunnel"
            ? true
            : privateCanary;
        for (const value of [validHistoricalValue, undefined]) {
            for (const parse of [
                () => ConfigSchema.parse({ ...DEFAULT_CONFIG, [key]: value }),
                () => parseConfig({ [key]: value }),
                () => migrateConfigPayload({ [key]: value }, "fresh")
            ]) {
                assert.throws(parse, error => {
                    assert.equal(error instanceof Error, true, `${key}: direct/fresh rejection is an error`);
                    const issues = (error as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues ?? [];
                    assert.equal(
                        issues.some(issue =>
                            issue.path[0] === key &&
                            issue.message === "Reserved Zrok configuration is retired and cannot be stored"
                        ),
                        true,
                        `${key}: retirement supplies the fixed issue path and message`
                    );
                    const serialized = JSON.stringify(error);
                    assert.equal(serialized.includes(privateCanary), false, `${key}: retired value is not reflected`);
                    return true;
                });
            }
        }
    }
});

test("fresh and direct parsing rejects both retired Zrok token spellings including undefined", () => {
    const privateCanary = "RETIRED_ZROK_TOKEN_VALUE_CANARY";

    for (const key of ["zrokToken", "zrok_token"] as const) {
        for (const value of [privateCanary, undefined]) {
            for (const parse of [
                () => ConfigSchema.parse({ ...DEFAULT_CONFIG, [key]: value }),
                () => parseConfig({ [key]: value }),
                () => migrateConfigPayload({ [key]: value }, "fresh")
            ]) {
                assert.throws(parse, error => {
                    assert.equal(error instanceof Error, true, `${key}: direct/fresh rejection is an error`);
                    const issues = (error as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues ?? [];
                    assert.equal(
                        issues.some(issue =>
                            issue.path[0] === key &&
                            issue.message === "Zrok enrollment credentials are retired and cannot be stored"
                        ),
                        true,
                        `${key}: retirement supplies the fixed issue path and message`
                    );
                    assert.equal(JSON.stringify(error).includes(privateCanary), false, `${key}: value is not reflected`);
                    return true;
                });
            }
        }
    }
});

test("RCS ping cadence admits exactly 1..239 and caps only persisted canonical overflow", () => {
    for (const value of [1, 239]) {
        assert.equal(parseConfig({ rcsPingMinutes: value }).rcsPingMinutes, value, `${value}: canonical boundary`);
    }

    assert.equal(parseConfigSafe({ rcsPingMinutes: 240 }).success, false, "direct 240 is rejected");
    assert.throws(
        () => migrateConfigPayload({ ...DEFAULT_CONFIG, rcsPingMinutes: 240 }, "fresh"),
        /rcsPingMinutes/,
        "fresh 240 is rejected rather than repaired"
    );

    const persistedOverflow = {
        ...DEFAULT_CONFIG,
        rcsPingMinutes: 240,
        unrelated_passthrough: { remains: "exact" }
    };
    const before = structuredClone(persistedOverflow);
    const repaired = migrateConfigPayload(persistedOverflow, "persisted") as Record<string, unknown>;
    assert.deepEqual(persistedOverflow, before, "persisted canonical repair is clone-first");
    assert.equal(repaired.rcsPingMinutes, 239, "persisted canonical overflow caps to the nearest valid cadence");
    assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, "unknown is isolated");
    assert.deepEqual(migrateConfigPayload(repaired, "persisted"), repaired, "canonical repair is idempotent");
});

test("a persisted load drops any malformed optional field, except enableZrok", () => {
    // Optional fields are the accepted config keys that the fully defaulted config leaves unset.
    const optionalKeys = ACCEPTED_CONFIG_PATCH_KEYS.filter(key => !Object.hasOwn(DEFAULT_CONFIG, key));
    assert.equal(optionalKeys.length, 7, "the schema's optional fields; update this count when adding one");

    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const expected = migrateConfigPayload(base, "persisted");
    for (const key of optionalKeys) {
        const input = { ...base, [key]: { malformed: true } };
        if (key === "enableZrok") {
            // composeZrok's on/off decision reads this value, so a bad stored value stops the load instead
            // of being dropped. A malformed enable_zrok alias is dropped like every other alias.
            assert.throws(() => migrateConfigPayload(input, "persisted"), new RegExp(key), `${key}: load fails`);
        } else {
            assert.deepEqual(
                migrateConfigPayload(input, "persisted"),
                expected,
                `${key}: only the malformed field is dropped`
            );
        }
    }
});

// A persisted load leaves one spelling for every setting (round 7 step B). The fixtures in
// fixtures/configSpellings.ts list every alias and the camelCase-only shape production stores.

test("a persisted load leaves one spelling for every setting that has a snake_case alias", () => {
    const canary = "PERSISTED_SNAKE_CASE_ALIAS_CANARY";
    const base: Record<string, unknown> = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 2345 };
    for (const fixture of CONFIG_ALIAS_FIXTURES) {
        const withoutCanonical = { ...base };
        // A version-1 row must hold setupState, so that alias is only tested next to it.
        if (fixture.canonical !== "setupState") delete withoutCanonical[fixture.canonical];
        const withCanonical = { ...base, [fixture.canonical]: fixture.canonicalValue };
        const cases: Array<{ name: string; row: Record<string, unknown>; loadsLike: Record<string, unknown> }> = [
            {
                name: "alias only",
                row: { ...withoutCanonical, [fixture.alias]: fixture.aliasValue },
                loadsLike:
                    fixture.rule === "copy"
                        ? { ...withoutCanonical, [fixture.canonical]: fixture.aliasValue }
                        : withoutCanonical
            },
            {
                name: "both spellings",
                row: { ...withCanonical, [fixture.alias]: fixture.aliasValue },
                loadsLike: withCanonical
            },
            {
                name: "malformed alias only",
                row: { ...withoutCanonical, [fixture.alias]: { marker: canary } },
                loadsLike: withoutCanonical
            },
            {
                name: "malformed alias next to the camelCase value",
                row: { ...withCanonical, [fixture.alias]: [canary] },
                loadsLike: withCanonical
            }
        ];

        for (const { name, row, loadsLike } of cases) {
            const label = `${fixture.alias} (${name})`;
            const before = structuredClone(row);
            const migrated = migrateConfigPayload(row, "persisted") as Record<string, unknown>;

            assert.deepEqual(row, before, `${label}: the load does not change its input`);
            assert.deepEqual(migrated, migrateConfigPayload(loadsLike, "persisted"), `${label}: one spelling is left`);
            assert.deepEqual(Object.keys(migrated).filter(key => key.includes("_")), [], `${label}: no alias is left`);
            assert.equal(JSON.stringify(migrated).includes(canary), false, `${label}: the malformed value is gone`);
            assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${label}: second load`);
        }
    }
});

test("a production-shaped persisted row of 44 camelCase keys loads byte-identical", () => {
    const row = productionShapedConfigRow();
    assert.deepEqual(Object.keys(row).sort(), [...PRODUCTION_CONFIG_ROW_KEYS].sort(), "the 44 stored key names");
    assert.equal(Object.keys(row).length, 44);

    const raw = JSON.stringify(row);
    const migrated = migrateConfigPayloadWithUnknownFields(JSON.parse(raw), "persisted");
    assert.equal(JSON.stringify(migrated.config), raw, "the load changes no key, value or key order");
    assert.deepEqual(migrated.quarantinedUnknownFields, {}, "nothing goes to the quarantine");
});

test("a fresh install and the default config hold no snake_case key", () => {
    const fresh = migrateConfigPayloadWithUnknownFields(undefined, "fresh");
    for (const config of [fresh.config, DEFAULT_CONFIG, parseConfig({})] as Array<Record<string, unknown>>) {
        assert.deepEqual(Object.keys(config).filter(key => key.includes("_")), []);
    }
    assert.equal(fresh.config.setupState, "required", "a fresh install still asks for setup");
});

test("a version-0 row keeps tutorial_is_done as setup input, where the snake_case value still wins", () => {
    const fixtures = [
        ["snake false beats camel true", { tutorialIsDone: true, tutorial_is_done: false }, "required"],
        ["snake true beats camel false", { tutorialIsDone: false, tutorial_is_done: true }, "complete"],
        ["snake only", { tutorial_is_done: false }, "required"],
        ["camel only", { tutorialIsDone: false }, "required"],
        ["malformed snake falls back to camel", { tutorialIsDone: false, tutorial_is_done: "no" }, "required"],
        ["no flag means an established install", {}, "complete"]
    ] as const;
    for (const [name, tutorial, setupState] of fixtures) {
        const row: Record<string, unknown> = { socketPort: 2345, ...tutorial };
        const migrated = migrateConfigPayload(row, "persisted") as Record<string, unknown>;
        assert.equal(migrated.configSchemaVersion, 1, `${name}: the row becomes version 1`);
        assert.equal(migrated.setupState, setupState, `${name}: setup decision`);
        assert.equal(migrated.socketPort, 2345, `${name}: other settings survive`);
        assert.equal(Object.hasOwn(migrated, "tutorial_is_done"), false, `${name}: snake flag removed`);
        assert.equal(Object.hasOwn(migrated, "tutorialIsDone"), false, `${name}: camel flag removed`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${name}: second load`);
    }

    const current = migrateConfigPayload(
        { ...DEFAULT_CONFIG, setupState: "complete", tutorial_is_done: false },
        "persisted"
    ) as Record<string, unknown>;
    assert.equal(current.setupState, "complete", "in a version-1 row the flag cannot reverse setupState");
    assert.equal(Object.hasOwn(current, "tutorial_is_done"), false, "and it is deleted");
});

test("proxy_service and enable_zrok move to their missing camelCase key, and never next to an existing one", () => {
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const fixtures: Array<{ name: string; patch: Record<string, unknown>; expected: Record<string, unknown> }> = [
        { name: "alias-only LAN proxy", patch: { proxy_service: "lan-url" }, expected: { proxyService: "lan-url" } },
        { name: "alias-only null proxy", patch: { proxy_service: null }, expected: { proxyService: null } },
        { name: "alias-only malformed proxy", patch: { proxy_service: ["lan-url"] }, expected: {} },
        {
            name: "camelCase proxy wins",
            patch: { proxyService: "Synthetic Proxy Label", proxy_service: "lan-url" },
            expected: { proxyService: "Synthetic Proxy Label" }
        },
        {
            name: "camelCase null still wins",
            patch: { proxyService: null, proxy_service: "lan-url" },
            expected: { proxyService: null }
        },
        {
            name: "a malformed camelCase proxy is removed without exposing the LAN alias",
            patch: { proxyService: { marker: "x" }, proxy_service: "lan-url" },
            expected: {}
        },
        { name: "alias-only Zrok on", patch: { enable_zrok: true }, expected: { enableZrok: true } },
        { name: "alias-only Zrok off", patch: { enable_zrok: false }, expected: { enableZrok: false } },
        {
            name: "camelCase Zrok wins",
            patch: { enableZrok: false, enable_zrok: true },
            expected: { enableZrok: false }
        }
    ];
    for (const fixture of fixtures) {
        const migrated = migrateConfigPayload({ ...base, ...fixture.patch }, "persisted") as Record<string, unknown>;
        for (const key of ["proxyService", "proxy_service", "enableZrok", "enable_zrok"]) {
            assert.equal(Object.hasOwn(migrated, key), Object.hasOwn(fixture.expected, key), `${fixture.name}: ${key}`);
            if (Object.hasOwn(fixture.expected, key)) assert.equal(migrated[key], fixture.expected[key], fixture.name);
        }
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: second load`);
    }

    for (const value of ["true", 1, null, { on: true }]) {
        const migrated = migrateConfigPayload({ ...base, enable_zrok: value }, "persisted") as Record<string, unknown>;
        assert.equal(Object.hasOwn(migrated, "enableZrok"), false, `${String(value)}: a malformed alias is dropped`);
        assert.equal(Object.hasOwn(migrated, "enable_zrok"), false, `${String(value)}: and does not stop the load`);
    }
    assert.throws(
        () => migrateConfigPayload({ ...base, enableZrok: "true", enable_zrok: true }, "persisted"),
        /enableZrok/,
        "a malformed camelCase enableZrok still stops the load; the alias is no fallback"
    );
});

test("alias-only rows: proxy and Zrok values are kept, display-only values are dropped", () => {
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const proxy = migrateConfigPayload({ ...base, proxy_service: "lan-url" }, "persisted");
    assert.equal(proxy.proxyService, "lan-url", "the LAN listener choice survives");
    const zrok = migrateConfigPayload({ ...base, enable_zrok: true }, "persisted");
    assert.equal(zrok.enableZrok, true, "the Zrok share choice survives");

    const dock = migrateConfigPayload({ ...base, hide_dock_icon: true }, "persisted");
    assert.equal(Object.hasOwn(dock, "hideDockIcon"), false, "the Dock icon setting stays unset, as the shell saw it");
    assert.equal(Object.hasOwn(dock, "hide_dock_icon"), false);
    const reconcile = migrateConfigPayload({ ...base, rcs_reconcile_enabled: false }, "persisted");
    assert.equal(reconcile.rcsReconcileEnabled, true, "the reconciler keeps its default, as it already ran");
    assert.equal(Object.hasOwn(reconcile, "rcs_reconcile_enabled"), false);
});

test("the two secret aliases are deleted and never reach the camelCase value", () => {
    const fixtures = [
        ["cloudflare_ddns_api_token", "cloudflareDdnsApiToken", "SYNTHETIC_ALIAS_DDNS_TOKEN_CANARY"],
        ["message_backup_smb_password", "messageBackupSmbPassword", "SYNTHETIC_ALIAS_SMB_PASSWORD_CANARY"]
    ] as const;
    for (const [alias, canonical, canary] of fixtures) {
        const aliasOnly = migrateConfigPayload(
            { ...DEFAULT_CONFIG, setupState: "complete", [alias]: canary },
            "persisted"
        ) as Record<string, unknown>;
        assert.equal(aliasOnly[canonical], "", `${alias}: the camelCase value keeps its empty default`);
        assert.equal(Object.hasOwn(aliasOnly, alias), false, `${alias}: the alias is deleted`);
        assert.equal(JSON.stringify(aliasOnly).includes(canary), false, `${alias}: the secret is gone`);

        const both = migrateConfigPayload(
            { ...DEFAULT_CONFIG, setupState: "complete", [canonical]: "SYNTHETIC_CAMEL_SECRET", [alias]: canary },
            "persisted"
        ) as Record<string, unknown>;
        assert.equal(both[canonical], "SYNTHETIC_CAMEL_SECRET", `${alias}: the camelCase value is untouched`);
        assert.equal(JSON.stringify(both).includes(canary), false, `${alias}: the alias secret is gone`);
    }
});

test("the retired-Zrok cleanup writes camelCase only, so a load never writes an alias back", () => {
    const fixtures: Array<{ name: string; row: Record<string, unknown> }> = [
        {
            name: "aliases only",
            row: { tunnel_provider: "zrok", enable_zrok: true, proxy_service: "Zrok", zrok_reserve_tunnel: true }
        },
        {
            name: "camelCase only",
            row: { tunnelProvider: "zrok", enableZrok: true, proxyService: "Zrok", zrokReservedName: "name" }
        },
        {
            name: "both spellings",
            row: {
                tunnelProvider: "zrok",
                tunnel_provider: "zrok",
                enableZrok: true,
                enable_zrok: true,
                proxyService: "Zrok",
                proxy_service: "Zrok",
                zrok_reserved_name: "name"
            }
        }
    ];
    for (const fixture of fixtures) {
        const migrated = migrateConfigPayload(
            { ...DEFAULT_CONFIG, setupState: "complete", ...fixture.row },
            "persisted"
        ) as Record<string, unknown>;
        assert.equal(migrated.tunnelProvider, "none", `${fixture.name}: Zrok is no longer the tunnel`);
        assert.equal(migrated.enableZrok, false, `${fixture.name}: Zrok admission is off`);
        assert.equal(migrated.proxyService, null, `${fixture.name}: the Zrok label is cleared`);
        assert.deepEqual(Object.keys(migrated).filter(key => key.includes("_")), [], `${fixture.name}: no alias`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: second load`);
    }
});

test("a malformed stored camelCase value still stops the load, even next to a valid alias", () => {
    const base: Record<string, unknown> = { ...DEFAULT_CONFIG, setupState: "complete" };
    const aliasByCanonical = new Map(CONFIG_ALIAS_FIXTURES.map(fixture => [fixture.canonical, fixture]));
    // notifications ignores unknown inner keys and coerceLegacy resets an unknown autoStartMethod to "unset".
    const keys = Object.keys(DEFAULT_CONFIG).filter(key => key !== "notifications" && key !== "autoStartMethod");
    assert.equal(keys.length, 41);
    for (const key of keys) {
        const alias = aliasByCanonical.get(key);
        const row = { ...base, [key]: { malformed: true }, ...(alias ? { [alias.alias]: alias.aliasValue } : {}) };
        const before = structuredClone(row);
        assert.throws(
            () => migrateConfigPayload(row, "persisted"),
            key === "configSchemaVersion" ? Error : new RegExp(key),
            `${key}: a malformed value stops the load`
        );
        assert.deepEqual(row, before, `${key}: the failed load leaves its input unchanged`);
    }
});

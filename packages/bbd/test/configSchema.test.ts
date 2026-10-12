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

test("socket-port alias is optional, strictly typed, and tombstones normalize to absence", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the socket-port alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "negative", value: -1 },
        { name: "one above the maximum", value: 65_536 },
        { name: "retired UI typo maximum", value: 65_635 },
        { name: "fraction", value: 1.5 },
        { name: "NaN", value: Number.NaN },
        { name: "positive infinity", value: Number.POSITIVE_INFINITY },
        { name: "negative infinity", value: Number.NEGATIVE_INFINITY },
        { name: "numeric string", value: "1234" },
        { name: "true", value: true },
        { name: "false", value: false },
        { name: "null", value: null },
        { name: "array", value: [1234] },
        { name: "object", value: { port: 1234 } }
    ];

    assert.equal(absent.socketPort, 1234, "the canonical port default stays 1234");
    assert.equal(Object.hasOwn(absent, "socket_port"), false, "no alias default is synthesized");
    for (const value of [1, 4321, 65_535] as const) {
        const parsed = parseConfig({ socket_port: value }) as Record<string, unknown>;
        assert.equal(parsed.socket_port, value, `${value}: alias round-trips unchanged`);
        assert.equal(parsed.socketPort, 1234, `${value}: alias-only input does not change the listener port`);
    }

    const collisions = [
        {
            name: "canonical first",
            input: { socketPort: 4321, socket_port: 5678 },
            canonical: 4321,
            alias: 5678
        },
        {
            name: "alias first",
            input: { socket_port: 5678, socketPort: 4321 },
            canonical: 4321,
            alias: 5678
        },
        {
            name: "reverse values canonical first",
            input: { socketPort: 5678, socket_port: 4321 },
            canonical: 5678,
            alias: 4321
        },
        {
            name: "reverse values alias first",
            input: { socket_port: 4321, socketPort: 5678 },
            canonical: 5678,
            alias: 4321
        }
    ] as const;
    for (const fixture of collisions) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.socketPort, fixture.canonical, `${fixture.name}: canonical port survives`);
        assert.equal(parsed.socket_port, fixture.alias, `${fixture.name}: healthy alias collision survives`);
    }

    const tombstone = parseConfig({ socketPort: 4321, socket_port: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.socketPort, 4321, "alias deletion preserves the canonical port");
    assert.equal(Object.hasOwn(tombstone, "socket_port"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        assert.equal(
            parseConfigSafe({ socket_port: fixture.value }).success,
            false,
            `${fixture.name}: malformed alias is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, socket_port: fixture.value }, "fresh"),
            /socket_port/,
            `${fixture.name}: malformed alias is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, socketPort: "4321", socket_port: 4321 },
                "persisted"
            ),
        /socketPort/,
        "a malformed canonical port remains a boot error even beside a valid alias"
    );
});

test("persisted socket-port repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_SOCKET_PORT_SCHEMA_CANARY";
    const base = {
        configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        setupState: "complete" as const,
        serverAddress: "https://unchanged.example.test"
    };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: number;
        expectedAlias?: number;
    }> = [
        {
            name: "healthy alias-only lower boundary",
            patch: { socket_port: 1 },
            expectedCanonical: 1234,
            expectedAlias: 1
        },
        {
            name: "healthy alias-only ordinary port",
            patch: { socket_port: 4321 },
            expectedCanonical: 1234,
            expectedAlias: 4321
        },
        {
            name: "healthy alias-only upper boundary",
            patch: { socket_port: 65_535 },
            expectedCanonical: 1234,
            expectedAlias: 65_535
        },
        {
            name: "healthy canonical-first collision",
            patch: { socketPort: 4321, socket_port: 5678 },
            expectedCanonical: 4321,
            expectedAlias: 5678
        },
        {
            name: "healthy reverse alias-first collision",
            patch: { socket_port: 4321, socketPort: 5678 },
            expectedCanonical: 5678,
            expectedAlias: 4321
        },
        {
            name: "malformed alias-only value",
            patch: { socket_port: { marker: canary } },
            expectedCanonical: 1234
        },
        {
            name: "malformed alias-only numeric string",
            patch: { socket_port: "4321" },
            expectedCanonical: 1234
        },
        {
            name: "malformed alias-only retired UI typo maximum",
            patch: { socket_port: 65_635 },
            expectedCanonical: 1234
        },
        {
            name: "healthy canonical survives malformed fractional alias",
            patch: { socketPort: 4321, socket_port: 5678.5 },
            expectedCanonical: 4321
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.serverAddress, base.serverAddress, `${fixture.name}: unrelated typed state survives`);
        assert.equal(migrated.socketPort, fixture.expectedCanonical, `${fixture.name}: canonical port`);
        assert.equal(
            Object.hasOwn(migrated, "socket_port"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.socket_port, fixture.expectedAlias, `${fixture.name}: alias port`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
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
        [{ tutorialIsDone: false }, "tutorialIsDone", false, "required"],
        [{ tutorial_is_done: true }, "tutorial_is_done", true, "complete"],
        [{ tutorial_is_done: false }, "tutorial_is_done", false, "required"]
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
    assert.equal(parseConfigSafe({ tutorial_is_done: null }).success, false);
});

test("temporary parseConfig aliases cannot override current-version setupState", () => {
    const required = parseConfig({ ...DEFAULT_CONFIG, setupState: "required", tutorialIsDone: true });
    const complete = parseConfig({ ...DEFAULT_CONFIG, setupState: "complete", tutorial_is_done: false });

    assert.equal(required.setupState, "required");
    assert.equal(required.tutorialIsDone, true, "the alias is retained only for the old consumer");
    assert.equal(complete.setupState, "complete");
    assert.equal(complete.tutorial_is_done, false, "the alias is retained only for the old consumer");
});

test("the final eight accepted config spellings are explicit, strict, optional schemas", () => {
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const fixtures: ReadonlyArray<readonly [string, unknown, unknown]> = [
        ["config_schema_version", 1, 2],
        ["setup_state", "required", "pending"],
        ["tutorialIsDone", true, "true"],
        ["tutorial_is_done", false, 0],
        ["cloudflare_ddns_api_token", "", 123],
        ["message_backup_smb_password", "smb-secret", { secret: "smb-secret" }],
        ["enableZrok", true, "true"],
        ["enable_zrok", false, 0]
    ];

    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the final keys does not bump the payload version");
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

test("persisted final compatibility cleanup preserves metadata and Zrok enablement but discards retired credentials", () => {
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
    assert.equal(migrated.config_schema_version, 1, "healthy version metadata remains projection-only");
    assert.equal(migrated.setup_state, "required", "healthy setup metadata remains projection-only");
    assert.equal(migrated.setupState, "complete", "the canonical setup decision remains authoritative");
    assert.equal(Object.hasOwn(migrated, "cloudflare_ddns_api_token"), false);
    assert.equal(Object.hasOwn(migrated, "message_backup_smb_password"), false);
    assert.equal(migrated.enableZrok, true, "canonical Zrok enablement remains exact");
    assert.equal(migrated.enable_zrok, false, "legacy Zrok enablement remains exact");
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

test("malformed persisted active Zrok enablement fails without mutating the recovery payload", () => {
    const fixtures: ReadonlyArray<readonly [string, unknown]> = [
        ["enableZrok", "true"],
        ["enable_zrok", 1]
    ];

    for (const [key, value] of fixtures) {
        const input = { ...DEFAULT_CONFIG, setupState: "complete" as const, [key]: value };
        const before = structuredClone(input);
        assert.throws(
            () => migrateConfigPayload(input, "persisted"),
            new RegExp(key),
            `${key}: active malformed state remains a recoverable boot error`
        );
        assert.deepEqual(input, before, `${key}: failed migration leaves the source byte-shape unchanged`);
    }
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

    for (const key of ["proxyService", "proxy_service"] as const) {
        for (const value of accepted) {
            const parsed = parseConfig({ [key]: value });
            assert.equal(parsed[key], value, `${key}:${String(value)} round-trips exactly`);
        }
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected outside persisted migration`
            );
        }
    }

    const deletedCanonical = parseConfig({
        proxyService: undefined,
        proxy_service: "lan-url"
    });
    assert.equal(Object.hasOwn(deletedCanonical, "proxyService"), false);
    assert.equal(
        deletedCanonical.proxy_service,
        "lan-url",
        "the internal canonical tombstone is absence, so a healthy alias remains the fallback"
    );
});

test("start-via-terminal spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing an existing preference does not bump the payload version");

    const absent = parseConfig({});
    for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            const parsed = parseConfig({ [key]: value });
            assert.equal(parsed[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({
        startViaTerminal: undefined,
        start_via_terminal: undefined
    });
    assert.equal(Object.hasOwn(tombstones, "startViaTerminal"), false);
    assert.equal(Object.hasOwn(tombstones, "start_via_terminal"), false);

    const canonicalTombstone = parseConfig({
        startViaTerminal: undefined,
        start_via_terminal: false
    });
    assert.equal(Object.hasOwn(canonicalTombstone, "startViaTerminal"), false);
    assert.equal(canonicalTombstone.start_via_terminal, false, "a tombstone does not erase its healthy sibling");

    const aliasTombstone = parseConfig({
        startViaTerminal: true,
        start_via_terminal: undefined
    });
    assert.equal(aliasTombstone.startViaTerminal, true, "a healthy canonical value survives an alias tombstone");
    assert.equal(Object.hasOwn(aliasTombstone, "start_via_terminal"), false);

    const rejected = [null, 0, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted start-via-terminal repair is leaf-local and preserves healthy collisions", () => {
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
            expected: { start_via_terminal: false }
        },
        {
            name: "same-value duplicate",
            patch: { startViaTerminal: true, start_via_terminal: true },
            expected: { startViaTerminal: true, start_via_terminal: true }
        },
        {
            name: "canonical true and legacy false collision",
            patch: { startViaTerminal: true, start_via_terminal: false },
            expected: { startViaTerminal: true, start_via_terminal: false }
        },
        {
            name: "canonical false and legacy true collision",
            patch: { startViaTerminal: false, start_via_terminal: true },
            expected: { startViaTerminal: false, start_via_terminal: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { startViaTerminal: { marker: canary }, start_via_terminal: false },
            expected: { start_via_terminal: false }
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

test("Auto Lock spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the boot-only shell preference does not bump the payload version"
    );

    const absent = parseConfig({});
    for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            assert.equal(parseConfig({ [key]: value })[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({ autoLockMac: undefined, auto_lock_mac: undefined });
    assert.equal(Object.hasOwn(tombstones, "autoLockMac"), false);
    assert.equal(Object.hasOwn(tombstones, "auto_lock_mac"), false);

    const canonicalTombstone = parseConfig({ autoLockMac: undefined, auto_lock_mac: false });
    assert.equal(Object.hasOwn(canonicalTombstone, "autoLockMac"), false);
    assert.equal(canonicalTombstone.auto_lock_mac, false, "a tombstone does not erase its healthy sibling");

    const aliasTombstone = parseConfig({ autoLockMac: true, auto_lock_mac: undefined });
    assert.equal(aliasTombstone.autoLockMac, true, "a healthy canonical value survives an alias tombstone");
    assert.equal(Object.hasOwn(aliasTombstone, "auto_lock_mac"), false);

    const rejected = [null, 0, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted Auto Lock repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_AUTO_LOCK_MAC_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { autoLockMac: true },
            expected: { autoLockMac: true }
        },
        {
            name: "legacy-only value",
            patch: { auto_lock_mac: false },
            expected: { auto_lock_mac: false }
        },
        {
            name: "same-value duplicate",
            patch: { autoLockMac: true, auto_lock_mac: true },
            expected: { autoLockMac: true, auto_lock_mac: true }
        },
        {
            name: "opposing healthy collision",
            patch: { autoLockMac: true, auto_lock_mac: false },
            expected: { autoLockMac: true, auto_lock_mac: false }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { autoLockMac: false, auto_lock_mac: true },
            expected: { autoLockMac: false, auto_lock_mac: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { autoLockMac: { marker: canary }, auto_lock_mac: false },
            expected: { auto_lock_mac: false }
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { autoLockMac: true, auto_lock_mac: { marker: canary } },
            expected: { autoLockMac: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { autoLockMac: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { auto_lock_mac: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: { autoLockMac: { marker: canary }, auto_lock_mac: [canary] },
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
        for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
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

test("custom-certificate spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the retired compatibility flag does not bump the payload version"
    );

    const absent = parseConfig({});
    for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            assert.equal(parseConfig({ [key]: value })[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({
        useCustomCertificate: undefined,
        use_custom_certificate: undefined
    });
    assert.equal(Object.hasOwn(tombstones, "useCustomCertificate"), false);
    assert.equal(Object.hasOwn(tombstones, "use_custom_certificate"), false);

    const canonicalTombstone = parseConfig({
        useCustomCertificate: undefined,
        use_custom_certificate: false
    });
    assert.equal(Object.hasOwn(canonicalTombstone, "useCustomCertificate"), false);
    assert.equal(
        canonicalTombstone.use_custom_certificate,
        false,
        "a tombstone does not erase its healthy sibling"
    );

    const aliasTombstone = parseConfig({
        useCustomCertificate: true,
        use_custom_certificate: undefined
    });
    assert.equal(
        aliasTombstone.useCustomCertificate,
        true,
        "a healthy canonical value survives an alias tombstone"
    );
    assert.equal(Object.hasOwn(aliasTombstone, "use_custom_certificate"), false);

    const rejected = [null, 0, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted custom-certificate repair is leaf-local and preserves healthy collisions", () => {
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
            expected: { use_custom_certificate: false }
        },
        {
            name: "same-value duplicate",
            patch: { useCustomCertificate: true, use_custom_certificate: true },
            expected: { useCustomCertificate: true, use_custom_certificate: true }
        },
        {
            name: "opposing healthy collision",
            patch: { useCustomCertificate: true, use_custom_certificate: false },
            expected: { useCustomCertificate: true, use_custom_certificate: false }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { useCustomCertificate: false, use_custom_certificate: true },
            expected: { useCustomCertificate: false, use_custom_certificate: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: false },
            expected: { use_custom_certificate: false }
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

test("Hide Dock spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the shipped shell preference does not bump the payload version"
    );

    const absent = parseConfig({});
    for (const key of ["hideDockIcon", "hide_dock_icon"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            assert.equal(parseConfig({ [key]: value })[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({ hideDockIcon: undefined, hide_dock_icon: undefined });
    assert.equal(Object.hasOwn(tombstones, "hideDockIcon"), false);
    assert.equal(Object.hasOwn(tombstones, "hide_dock_icon"), false);

    const canonicalTombstone = parseConfig({ hideDockIcon: undefined, hide_dock_icon: false });
    assert.equal(Object.hasOwn(canonicalTombstone, "hideDockIcon"), false);
    assert.equal(canonicalTombstone.hide_dock_icon, false, "a tombstone does not erase its healthy sibling");

    const aliasTombstone = parseConfig({ hideDockIcon: true, hide_dock_icon: undefined });
    assert.equal(aliasTombstone.hideDockIcon, true, "a healthy canonical value survives an alias tombstone");
    assert.equal(Object.hasOwn(aliasTombstone, "hide_dock_icon"), false);

    const rejected = [null, 0, 1, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["hideDockIcon", "hide_dock_icon"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted Hide Dock repair is leaf-local and preserves healthy collisions", () => {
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
            expected: { hide_dock_icon: false }
        },
        {
            name: "same-value duplicate",
            patch: { hideDockIcon: true, hide_dock_icon: true },
            expected: { hideDockIcon: true, hide_dock_icon: true }
        },
        {
            name: "opposing healthy collision",
            patch: { hideDockIcon: true, hide_dock_icon: false },
            expected: { hideDockIcon: true, hide_dock_icon: false }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { hideDockIcon: false, hide_dock_icon: true },
            expected: { hideDockIcon: false, hide_dock_icon: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { hideDockIcon: { marker: canary }, hide_dock_icon: false },
            expected: { hide_dock_icon: false }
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

test("start-minimized spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the shipped shell preference does not bump the payload version"
    );

    const absent = parseConfig({});
    for (const key of ["startMinimized", "start_minimized"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            assert.equal(parseConfig({ [key]: value })[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({ startMinimized: undefined, start_minimized: undefined });
    assert.equal(Object.hasOwn(tombstones, "startMinimized"), false);
    assert.equal(Object.hasOwn(tombstones, "start_minimized"), false);

    const canonicalTombstone = parseConfig({ startMinimized: undefined, start_minimized: false });
    assert.equal(Object.hasOwn(canonicalTombstone, "startMinimized"), false);
    assert.equal(canonicalTombstone.start_minimized, false, "a tombstone does not erase its healthy sibling");

    const aliasTombstone = parseConfig({ startMinimized: true, start_minimized: undefined });
    assert.equal(aliasTombstone.startMinimized, true, "a healthy canonical value survives an alias tombstone");
    assert.equal(Object.hasOwn(aliasTombstone, "start_minimized"), false);

    const rejected = [null, 0, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["startMinimized", "start_minimized"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted start-minimized repair is leaf-local and preserves healthy collisions", () => {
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
            expected: { start_minimized: false }
        },
        {
            name: "same-value duplicate",
            patch: { startMinimized: true, start_minimized: true },
            expected: { startMinimized: true, start_minimized: true }
        },
        {
            name: "opposing healthy collision",
            patch: { startMinimized: true, start_minimized: false },
            expected: { startMinimized: true, start_minimized: false }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { startMinimized: false, start_minimized: true },
            expected: { startMinimized: false, start_minimized: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { startMinimized: { marker: canary }, start_minimized: false },
            expected: { start_minimized: false }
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

test("FaceTime-calling spellings are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the shipped flag does not bump the payload version"
    );

    const absent = parseConfig({});
    for (const key of ["facetimeCalling", "facetime_calling"] as const) {
        assert.equal(Object.hasOwn(absent, key), false, `${key}: absence remains distinct from false`);
        for (const value of [false, true] as const) {
            assert.equal(parseConfig({ [key]: value })[key], value, `${key}:${value} round-trips exactly`);
        }
    }

    const tombstones = parseConfig({ facetimeCalling: undefined, facetime_calling: undefined });
    assert.equal(Object.hasOwn(tombstones, "facetimeCalling"), false);
    assert.equal(Object.hasOwn(tombstones, "facetime_calling"), false);

    const canonicalTombstone = parseConfig({ facetimeCalling: undefined, facetime_calling: false });
    assert.equal(Object.hasOwn(canonicalTombstone, "facetimeCalling"), false);
    assert.equal(
        canonicalTombstone.facetime_calling,
        false,
        "a tombstone does not erase its healthy sibling"
    );

    const aliasTombstone = parseConfig({ facetimeCalling: true, facetime_calling: undefined });
    assert.equal(
        aliasTombstone.facetimeCalling,
        true,
        "a healthy canonical value survives an alias tombstone"
    );
    assert.equal(Object.hasOwn(aliasTombstone, "facetime_calling"), false);

    const rejected = [null, 0, "true", [true], { enabled: true }] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    for (const key of ["facetimeCalling", "facetime_calling"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }
});

test("persisted FaceTime-calling repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_FACETIME_CALLING_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expected: Record<string, boolean>;
    }> = [
        {
            name: "canonical-only value",
            patch: { facetimeCalling: true },
            expected: { facetimeCalling: true }
        },
        {
            name: "legacy-only value",
            patch: { facetime_calling: false },
            expected: { facetime_calling: false }
        },
        {
            name: "same-value duplicate",
            patch: { facetimeCalling: true, facetime_calling: true },
            expected: { facetimeCalling: true, facetime_calling: true }
        },
        {
            name: "opposing healthy collision",
            patch: { facetimeCalling: true, facetime_calling: false },
            expected: { facetimeCalling: true, facetime_calling: false }
        },
        {
            name: "reverse opposing healthy collision",
            patch: { facetimeCalling: false, facetime_calling: true },
            expected: { facetimeCalling: false, facetime_calling: true }
        },
        {
            name: "malformed canonical with healthy legacy sibling",
            patch: { facetimeCalling: { marker: canary }, facetime_calling: false },
            expected: { facetime_calling: false }
        },
        {
            name: "healthy canonical with malformed legacy sibling",
            patch: { facetimeCalling: true, facetime_calling: { marker: canary } },
            expected: { facetimeCalling: true }
        },
        {
            name: "malformed canonical-only value",
            patch: { facetimeCalling: { marker: canary } },
            expected: {}
        },
        {
            name: "malformed legacy-only value",
            patch: { facetime_calling: { marker: canary } },
            expected: {}
        },
        {
            name: "both malformed spellings",
            patch: { facetimeCalling: { marker: canary }, facetime_calling: [canary] },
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
        for (const key of ["facetimeCalling", "facetime_calling"] as const) {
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

test("logging snake aliases are optional booleans and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing legacy logging aliases does not bump the payload version"
    );
    const specs = [
        { label: "persist logs", canonical: "persistLogs", alias: "persist_logs" },
        {
            label: "error-log ingestion",
            canonical: "errorLogIngestionEnabled",
            alias: "error_log_ingestion_enabled"
        }
    ] as const;
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, "true", [true], { enabled: true }] as const;

    for (const spec of specs) {
        assert.equal(absent[spec.canonical], false, `${spec.label}: canonical default stays false`);
        assert.equal(
            Object.hasOwn(absent, spec.alias),
            false,
            `${spec.label}: no synthetic alias default is introduced`
        );
        for (const value of [false, true] as const) {
            const parsed = parseConfig({ [spec.alias]: value }) as Record<string, unknown>;
            assert.equal(parsed[spec.alias], value, `${spec.label}:${value} alias round-trips`);
            assert.equal(
                parsed[spec.canonical],
                false,
                `${spec.label}: an alias-only saved value does not activate the canonical runtime setting`
            );
        }

        const collision = parseConfig({
            [spec.canonical]: true,
            [spec.alias]: false
        }) as Record<string, unknown>;
        assert.equal(collision[spec.canonical], true, `${spec.label}: healthy canonical value survives`);
        assert.equal(collision[spec.alias], false, `${spec.label}: healthy alias collision survives`);

        const tombstone = parseConfig({
            [spec.canonical]: true,
            [spec.alias]: undefined
        }) as Record<string, unknown>;
        assert.equal(tombstone[spec.canonical], true, `${spec.label}: alias deletion preserves canonical`);
        assert.equal(Object.hasOwn(tombstone, spec.alias), false, `${spec.label}: tombstone becomes absence`);

        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [spec.alias]: value }).success,
                false,
                `${spec.alias}:${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [spec.alias]: value }, "fresh"),
                new RegExp(spec.alias),
                `${spec.alias}:${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }

        assert.throws(
            () => migrateConfigPayload(
                { ...base, [spec.canonical]: "malformed", [spec.alias]: true },
                "persisted"
            ),
            new RegExp(spec.canonical),
            `${spec.label}: malformed canonical runtime authority remains a boot error`
        );
    }
});

test("persisted logging alias repair is leaf-local and preserves healthy collisions", () => {
    const specs = [
        { label: "persist logs", canonical: "persistLogs", alias: "persist_logs" },
        {
            label: "error-log ingestion",
            canonical: "errorLogIngestionEnabled",
            alias: "error_log_ingestion_enabled"
        }
    ] as const;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };

    for (const spec of specs) {
        const canary = `PERSISTED_${spec.alias.toUpperCase()}_SCHEMA_CANARY`;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { [spec.alias]: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy opposing collision",
                patch: { [spec.canonical]: true, [spec.alias]: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { [spec.canonical]: false, [spec.alias]: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { [spec.alias]: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { [spec.canonical]: true, [spec.alias]: [canary] },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const input = { ...base, ...fixture.patch };
            const before = structuredClone(input);
            const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;
            const context = `${spec.label}/${fixture.name}`;

            assert.deepEqual(input, before, `${context}: migration does not mutate its input`);
            assert.equal(migrated.configSchemaVersion, 1, `${context}: schema version stays at 1`);
            assert.equal(migrated.setupState, "complete", `${context}: setup state survives`);
            assert.equal(migrated.socketPort, 4321, `${context}: unrelated state survives`);
            assert.equal(migrated[spec.canonical], fixture.expectedCanonical, `${context}: canonical value`);
            assert.equal(
                Object.hasOwn(migrated, spec.alias),
                fixture.expectedAlias !== undefined,
                `${context}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(migrated[spec.alias], fixture.expectedAlias, `${context}: alias value`);
            }
            assert.equal(JSON.stringify(migrated).includes(canary), false, `${context}: poison is discarded`);
            assert.deepEqual(
                migrateConfigPayload(migrated, "persisted"),
                migrated,
                `${context}: repair is idempotent`
            );
        }
    }
});

test("auto-caffeinate alias is an optional boolean and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Keep Awake alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, "true", [true], { enabled: true }] as const;

    assert.equal(absent.autoCaffeinate, false, "the canonical runtime default stays false");
    assert.equal(Object.hasOwn(absent, "auto_caffeinate"), false, "no alias default is synthesized");
    for (const value of [false, true] as const) {
        const parsed = parseConfig({ auto_caffeinate: value }) as Record<string, unknown>;
        assert.equal(parsed.auto_caffeinate, value, `${value}: alias round-trips`);
        assert.equal(
            parsed.autoCaffeinate,
            false,
            `${value}: an alias-only value does not activate the canonical runtime setting`
        );
    }

    const collision = parseConfig({ autoCaffeinate: true, auto_caffeinate: false }) as Record<
        string,
        unknown
    >;
    assert.equal(collision.autoCaffeinate, true, "healthy canonical value survives");
    assert.equal(collision.auto_caffeinate, false, "healthy alias collision survives");

    const tombstone = parseConfig({ autoCaffeinate: true, auto_caffeinate: undefined }) as Record<
        string,
        unknown
    >;
    assert.equal(tombstone.autoCaffeinate, true, "alias deletion preserves canonical runtime intent");
    assert.equal(Object.hasOwn(tombstone, "auto_caffeinate"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ auto_caffeinate: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, auto_caffeinate: value }, "fresh"),
            /auto_caffeinate/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, autoCaffeinate: "malformed", auto_caffeinate: true },
                "persisted"
            ),
        /autoCaffeinate/,
        "malformed canonical runtime authority remains a boot error"
    );
});

test("persisted auto-caffeinate alias repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_AUTO_CAFFEINATE_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { auto_caffeinate: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy opposing collision",
            patch: { autoCaffeinate: true, auto_caffeinate: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse collision",
            patch: { autoCaffeinate: false, auto_caffeinate: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only value",
            patch: { auto_caffeinate: { marker: canary } },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { autoCaffeinate: true, auto_caffeinate: [canary] },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.autoCaffeinate, fixture.expectedCanonical, `${fixture.name}: canonical value`);
        assert.equal(
            Object.hasOwn(migrated, "auto_caffeinate"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.auto_caffeinate, fixture.expectedAlias, `${fixture.name}: alias value`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("message-backup enabled spellings share the exact boolean policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup enabled alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: readonly unknown[] = [
        null,
        0,
        1,
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        "",
        "true",
        "false",
        [],
        [true],
        {},
        { enabled: true }
    ];

    assert.equal(absent.messageBackupEnabled, false, "the canonical automatic-backup default stays false");
    assert.equal(
        Object.hasOwn(absent, "message_backup_enabled"),
        false,
        "no alias default is synthesized"
    );

    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ messageBackupEnabled: value }) as Record<string, unknown>;
        assert.equal(canonicalOnly.messageBackupEnabled, value, `${value}: canonical value round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "message_backup_enabled"),
            false,
            `${value}: canonical input does not synthesize an alias`
        );

        const aliasOnly = parseConfig({ message_backup_enabled: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.message_backup_enabled, value, `${value}: alias value round-trips exactly`);
        assert.equal(
            aliasOnly.messageBackupEnabled,
            false,
            `${value}: alias-only input does not enable automatic backups`
        );
    }

    for (const fixture of [
        {
            input: { messageBackupEnabled: true, message_backup_enabled: false },
            canonical: true,
            alias: false
        },
        {
            input: { message_backup_enabled: false, messageBackupEnabled: true },
            canonical: true,
            alias: false
        },
        {
            input: { messageBackupEnabled: false, message_backup_enabled: true },
            canonical: false,
            alias: true
        },
        {
            input: { message_backup_enabled: true, messageBackupEnabled: false },
            canonical: false,
            alias: true
        }
    ] as const) {
        const collision = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(collision.messageBackupEnabled, fixture.canonical, "canonical collision survives independently");
        assert.equal(collision.message_backup_enabled, fixture.alias, "alias collision survives independently");
    }

    const tombstone = parseConfig({
        messageBackupEnabled: true,
        message_backup_enabled: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupEnabled, true, "alias deletion preserves canonical enablement");
    assert.equal(Object.hasOwn(tombstone, "message_backup_enabled"), false, "tombstone becomes absence");

    for (const key of ["messageBackupEnabled", "message_backup_enabled"] as const) {
        for (const value of rejected) {
            const label = typeof value === "number" && !Number.isFinite(value)
                ? String(value)
                : JSON.stringify(value);
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}=${label} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}=${label} is rejected as a fresh payload`
            );
        }
    }
});

test("persisted message-backup enabled repair is leaf-local, immutable, and idempotent", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_ENABLED_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.messageBackupEnabled;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { message_backup_enabled: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only false",
            patch: { message_backup_enabled: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy opposing collision",
            patch: { messageBackupEnabled: true, message_backup_enabled: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse-order collision",
            patch: { message_backup_enabled: true, messageBackupEnabled: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { message_backup_enabled: canary },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only number",
            patch: { message_backup_enabled: 1 },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only null",
            patch: { message_backup_enabled: null },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only array",
            patch: { message_backup_enabled: [canary] },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: {
                messageBackupEnabled: true,
                message_backup_enabled: { marker: canary }
            },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupEnabled,
            fixture.expectedCanonical,
            `${fixture.name}: canonical enablement`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_enabled"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_enabled,
                fixture.expectedAlias,
                `${fixture.name}: alias enablement`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        messageBackupEnabled: "true",
        message_backup_enabled: true
    };
    const beforeMalformedCanonical = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /messageBackupEnabled/,
        "a malformed canonical value remains a boot error even beside a healthy alias"
    );
    assert.deepEqual(
        malformedCanonical,
        beforeMalformedCanonical,
        "strict canonical rejection does not mutate its input"
    );
});

test("message-backup destination-type alias is optional, exact, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup destination-type alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, false, "ftp", "", ["folder"], { destination: "smb" }] as const;

    assert.equal(absent.messageBackupDestinationType, "folder", "the canonical runtime default stays folder");
    assert.equal(
        Object.hasOwn(absent, "message_backup_destination_type"),
        false,
        "no alias default is synthesized"
    );
    for (const value of ["folder", "smb"] as const) {
        const canonical = parseConfig({ messageBackupDestinationType: value }) as Record<string, unknown>;
        assert.equal(canonical.messageBackupDestinationType, value, `${value}: canonical value round-trips`);
        assert.equal(
            Object.hasOwn(canonical, "message_backup_destination_type"),
            false,
            `${value}: canonical input does not synthesize an alias`
        );

        const aliasOnly = parseConfig({ message_backup_destination_type: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.message_backup_destination_type, value, `${value}: alias round-trips`);
        assert.equal(
            aliasOnly.messageBackupDestinationType,
            "folder",
            `${value}: alias-only input does not change the canonical runtime destination`
        );
    }

    const collision = parseConfig({
        messageBackupDestinationType: "smb",
        message_backup_destination_type: "folder"
    }) as Record<string, unknown>;
    assert.equal(collision.messageBackupDestinationType, "smb", "healthy canonical destination survives");
    assert.equal(
        collision.message_backup_destination_type,
        "folder",
        "healthy alias collision survives independently"
    );

    const reverseCollision = parseConfig({
        messageBackupDestinationType: "folder",
        message_backup_destination_type: "smb"
    }) as Record<string, unknown>;
    assert.equal(reverseCollision.messageBackupDestinationType, "folder", "reverse canonical collision survives");
    assert.equal(reverseCollision.message_backup_destination_type, "smb", "reverse alias collision survives");

    const tombstone = parseConfig({
        messageBackupDestinationType: "smb",
        message_backup_destination_type: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupDestinationType, "smb", "alias deletion preserves canonical destination");
    assert.equal(
        Object.hasOwn(tombstone, "message_backup_destination_type"),
        false,
        "tombstone becomes absence"
    );

    for (const key of ["messageBackupDestinationType", "message_backup_destination_type"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}=${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}=${JSON.stringify(value)} is rejected as a new payload rather than repaired`
            );
        }
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    messageBackupDestinationType: "ftp",
                    message_backup_destination_type: "smb"
                },
                "persisted"
            ),
        /messageBackupDestinationType/,
        "malformed canonical runtime destination remains a boot error"
    );
});

test("persisted message-backup destination-type repair is leaf-local, immutable, and idempotent", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_DESTINATION_TYPE_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.messageBackupDestinationType;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: "folder" | "smb";
        expectedAlias?: "folder" | "smb";
    }> = [
        {
            name: "healthy alias-only folder",
            patch: { message_backup_destination_type: "folder" },
            expectedCanonical: "folder",
            expectedAlias: "folder"
        },
        {
            name: "healthy alias-only smb",
            patch: { message_backup_destination_type: "smb" },
            expectedCanonical: "folder",
            expectedAlias: "smb"
        },
        {
            name: "healthy opposing collision",
            patch: { messageBackupDestinationType: "smb", message_backup_destination_type: "folder" },
            expectedCanonical: "smb",
            expectedAlias: "folder"
        },
        {
            name: "healthy reverse collision",
            patch: { messageBackupDestinationType: "folder", message_backup_destination_type: "smb" },
            expectedCanonical: "folder",
            expectedAlias: "smb"
        },
        {
            name: "malformed alias-only value",
            patch: { message_backup_destination_type: canary },
            expectedCanonical: "folder"
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { messageBackupDestinationType: "smb", message_backup_destination_type: { marker: canary } },
            expectedCanonical: "smb"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupDestinationType,
            fixture.expectedCanonical,
            `${fixture.name}: canonical destination`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_destination_type"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_destination_type,
                fixture.expectedAlias,
                `${fixture.name}: alias destination`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("message-backup folder-path spellings share an exact unbounded string policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup folder-path alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const longPath = `/${"segment/".repeat(1024)}final`;
    const exactValues = [
        "",
        " \t ",
        "relative/../backup",
        "~/Library/Application Support/Backups",
        `/Volumes/'quoted' "backup"`,
        "/Volumes/蓝色气泡/📦",
        "nul\u0000byte",
        "line one\nline two",
        longPath
    ] as const;
    const rejected = [null, 0, 1, false, true, ["/Volumes/Backups"], { path: "/Volumes/Backups" }] as const;

    assert.equal(absent.messageBackupFolderPath, "", "the canonical runtime default stays empty");
    assert.equal(
        Object.hasOwn(absent, "message_backup_folder_path"),
        false,
        "no alias default is synthesized"
    );

    for (const value of exactValues) {
        const label = JSON.stringify(value);
        const canonical = parseConfig({ messageBackupFolderPath: value }) as Record<string, unknown>;
        assert.equal(canonical.messageBackupFolderPath, value, `${label}: canonical value round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonical, "message_backup_folder_path"),
            false,
            `${label}: canonical input does not synthesize an alias`
        );

        const aliasOnly = parseConfig({ message_backup_folder_path: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.message_backup_folder_path, value, `${label}: alias value round-trips exactly`);
        assert.equal(
            aliasOnly.messageBackupFolderPath,
            "",
            `${label}: alias-only input does not change canonical runtime state`
        );
    }

    for (const fixture of [
        {
            input: {
                messageBackupFolderPath: "/canonical/first",
                message_backup_folder_path: "../legacy/first"
            },
            canonical: "/canonical/first",
            alias: "../legacy/first"
        },
        {
            input: {
                message_backup_folder_path: "~/legacy/second",
                messageBackupFolderPath: "/canonical/second"
            },
            canonical: "/canonical/second",
            alias: "~/legacy/second"
        }
    ]) {
        const collision = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(collision.messageBackupFolderPath, fixture.canonical, "canonical collision survives exactly");
        assert.equal(collision.message_backup_folder_path, fixture.alias, "alias collision survives exactly");
    }

    const tombstone = parseConfig({
        messageBackupFolderPath: "/canonical/path",
        message_backup_folder_path: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupFolderPath, "/canonical/path", "alias deletion preserves canonical input");
    assert.equal(Object.hasOwn(tombstone, "message_backup_folder_path"), false, "tombstone becomes absence");

    for (const key of ["messageBackupFolderPath", "message_backup_folder_path"] as const) {
        for (const value of rejected) {
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                `${key}=${JSON.stringify(value)} is rejected by direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                `${key}=${JSON.stringify(value)} is rejected as a fresh payload`
            );
        }
    }

    const malformedCanonical = {
        ...base,
        messageBackupFolderPath: { path: "malformed" },
        message_backup_folder_path: "/healthy/legacy/path"
    };
    const before = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /messageBackupFolderPath/,
        "a malformed canonical path remains a boot error even beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, before, "strict canonical rejection does not mutate its input");
});

test("persisted message-backup folder-path repair is leaf-local, immutable, and idempotent", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_FOLDER_PATH_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.messageBackupFolderPath;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy empty alias-only path",
            patch: { message_backup_folder_path: "" },
            expectedCanonical: "",
            expectedAlias: ""
        },
        {
            name: "healthy unusual alias-only path",
            patch: { message_backup_folder_path: "  ../蓝色气泡/backup  " },
            expectedCanonical: "",
            expectedAlias: "  ../蓝色气泡/backup  "
        },
        {
            name: "healthy opposing collision",
            patch: {
                messageBackupFolderPath: "/canonical/backup",
                message_backup_folder_path: "~/legacy/backup"
            },
            expectedCanonical: "/canonical/backup",
            expectedAlias: "~/legacy/backup"
        },
        {
            name: "healthy reverse-order collision",
            patch: {
                message_backup_folder_path: "../legacy/reverse",
                messageBackupFolderPath: "/canonical/reverse"
            },
            expectedCanonical: "/canonical/reverse",
            expectedAlias: "../legacy/reverse"
        },
        {
            name: "malformed alias-only object",
            patch: { message_backup_folder_path: { marker: canary } },
            expectedCanonical: ""
        },
        {
            name: "malformed alias-only array",
            patch: { message_backup_folder_path: [canary] },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                messageBackupFolderPath: "/canonical/survives",
                message_backup_folder_path: { marker: canary }
            },
            expectedCanonical: "/canonical/survives"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupFolderPath,
            fixture.expectedCanonical,
            `${fixture.name}: canonical path`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_folder_path"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_folder_path,
                fixture.expectedAlias,
                `${fixture.name}: alias path`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("message-backup SMB URL spellings share the exact unbounded string storage policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup SMB URL alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const longUrl = "smb://nas/" + "segment/".repeat(2048) + "蓝色气泡";
    const exactValues = [
        "",
        " \t ",
        "smb://NAS/Backups",
        "SMB://nas:445/Backup Folder/Nightly/",
        "//nas/backups/",
        "\\\\nas\\backups\\nightly",
        "nas/backups",
        "共享主机/蓝色气泡/📦",
        "nul\u0000byte",
        "control\u001fbyte\u007f",
        "line one\nline two",
        "smb://user:password@nas/share",
        "smb://nas/share?token=secret",
        "smb://nas/share#fragment",
        "https://nas/share",
        "smb://[broken/share",
        longUrl
    ] as const;
    const rejected = [
        null,
        0,
        1,
        false,
        true,
        ["smb://nas/share"],
        { url: "smb://nas/share" }
    ] as const;

    assert.equal(absent.messageBackupSmbUrl, "", "the canonical runtime default stays empty");
    assert.equal(
        Object.hasOwn(absent, "message_backup_smb_url"),
        false,
        "no alias default is synthesized"
    );

    for (const value of exactValues) {
        const label = JSON.stringify(value);
        const canonicalOnly = parseConfig({ messageBackupSmbUrl: value }) as Record<string, unknown>;
        assert.equal(canonicalOnly.messageBackupSmbUrl, value, label + ": canonical value round-trips exactly");
        assert.equal(
            Object.hasOwn(canonicalOnly, "message_backup_smb_url"),
            false,
            label + ": canonical input does not synthesize an alias"
        );

        const aliasOnly = parseConfig({ message_backup_smb_url: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.message_backup_smb_url, value, label + ": alias value round-trips exactly");
        assert.equal(
            aliasOnly.messageBackupSmbUrl,
            "",
            label + ": alias-only input does not change canonical runtime state"
        );
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: {
                messageBackupSmbUrl: "smb://canonical.example/first",
                message_backup_smb_url: "//legacy.example/first"
            },
            canonical: "smb://canonical.example/first",
            alias: "//legacy.example/first"
        },
        {
            name: "alias first",
            input: {
                message_backup_smb_url: "//legacy.example/first",
                messageBackupSmbUrl: "smb://canonical.example/first"
            },
            canonical: "smb://canonical.example/first",
            alias: "//legacy.example/first"
        },
        {
            name: "reverse values canonical first",
            input: {
                messageBackupSmbUrl: "https://canonical.example/not-smb",
                message_backup_smb_url: "smb://legacy-user:password@legacy.example/share"
            },
            canonical: "https://canonical.example/not-smb",
            alias: "smb://legacy-user:password@legacy.example/share"
        },
        {
            name: "reverse values alias first",
            input: {
                message_backup_smb_url: "smb://legacy-user:password@legacy.example/share",
                messageBackupSmbUrl: "https://canonical.example/not-smb"
            },
            canonical: "https://canonical.example/not-smb",
            alias: "smb://legacy-user:password@legacy.example/share"
        }
    ] as const) {
        const collision = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(collision.messageBackupSmbUrl, fixture.canonical, fixture.name + ": canonical survives exactly");
        assert.equal(collision.message_backup_smb_url, fixture.alias, fixture.name + ": alias survives exactly");
    }

    const tombstone = parseConfig({
        messageBackupSmbUrl: "smb://canonical.example/share",
        message_backup_smb_url: undefined
    }) as Record<string, unknown>;
    assert.equal(
        tombstone.messageBackupSmbUrl,
        "smb://canonical.example/share",
        "alias deletion preserves canonical input"
    );
    assert.equal(Object.hasOwn(tombstone, "message_backup_smb_url"), false, "tombstone becomes absence");

    for (const key of ["messageBackupSmbUrl", "message_backup_smb_url"] as const) {
        for (const value of rejected) {
            const label = JSON.stringify(value);
            assert.equal(
                parseConfigSafe({ [key]: value }).success,
                false,
                key + "=" + label + " is rejected by direct parsing"
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, [key]: value }, "fresh"),
                new RegExp(key),
                key + "=" + label + " is rejected as a fresh payload"
            );
        }
    }
});

test("persisted message-backup SMB URL repair is leaf-local, immutable, and idempotent", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_SMB_URL_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.messageBackupSmbUrl;
    const longUrl = "smb://legacy.example/" + "archive/".repeat(1024) + "終";
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy empty alias-only URL",
            patch: { message_backup_smb_url: "" },
            expectedCanonical: "",
            expectedAlias: ""
        },
        {
            name: "healthy unusual alias-only URL",
            patch: { message_backup_smb_url: " \tSMB://旧主机/共享\n " },
            expectedCanonical: "",
            expectedAlias: " \tSMB://旧主机/共享\n "
        },
        {
            name: "healthy credential-bearing alias remains a string",
            patch: { message_backup_smb_url: "smb://legacy-user:legacy-password@nas/share?old=1#fragment" },
            expectedCanonical: "",
            expectedAlias: "smb://legacy-user:legacy-password@nas/share?old=1#fragment"
        },
        {
            name: "healthy long alias-only URL",
            patch: { message_backup_smb_url: longUrl },
            expectedCanonical: "",
            expectedAlias: longUrl
        },
        {
            name: "healthy opposing collision",
            patch: {
                messageBackupSmbUrl: "smb://canonical.example/share",
                message_backup_smb_url: "//legacy.example/share"
            },
            expectedCanonical: "smb://canonical.example/share",
            expectedAlias: "//legacy.example/share"
        },
        {
            name: "healthy reverse-order collision",
            patch: {
                message_backup_smb_url: "https://legacy.example/not-smb",
                messageBackupSmbUrl: "smb://[canonical-malformed"
            },
            expectedCanonical: "smb://[canonical-malformed",
            expectedAlias: "https://legacy.example/not-smb"
        },
        {
            name: "malformed alias-only null",
            patch: { message_backup_smb_url: null },
            expectedCanonical: ""
        },
        {
            name: "malformed alias-only number",
            patch: { message_backup_smb_url: 42 },
            expectedCanonical: ""
        },
        {
            name: "malformed alias-only boolean",
            patch: { message_backup_smb_url: true },
            expectedCanonical: ""
        },
        {
            name: "malformed alias-only array",
            patch: { message_backup_smb_url: [canary] },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: {
                messageBackupSmbUrl: "smb://canonical.example/survives",
                message_backup_smb_url: { marker: canary }
            },
            expectedCanonical: "smb://canonical.example/survives"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, fixture.name + ": migration does not mutate its input");
        assert.equal(migrated.configSchemaVersion, 1, fixture.name + ": schema version stays at 1");
        assert.equal(migrated.setupState, "complete", fixture.name + ": setup state survives");
        assert.equal(migrated.socketPort, 4321, fixture.name + ": unrelated state survives");
        assert.equal(migrated.messageBackupSmbUrl, fixture.expectedCanonical, fixture.name + ": canonical URL");
        assert.equal(
            Object.hasOwn(migrated, "message_backup_smb_url"),
            fixture.expectedAlias !== undefined,
            fixture.name + ": alias presence"
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.message_backup_smb_url, fixture.expectedAlias, fixture.name + ": alias URL");
        }
        if (fixture.expectedAlias === undefined) {
            assert.equal(JSON.stringify(migrated).includes(canary), false, fixture.name + ": poison is discarded");
        }
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            fixture.name + ": repair is idempotent"
        );
    }

    const malformedCanonical = {
        ...base,
        messageBackupSmbUrl: { marker: canary },
        message_backup_smb_url: "smb://healthy-legacy.example/share"
    };
    const beforeMalformedCanonical = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /messageBackupSmbUrl/,
        "a malformed canonical URL remains a boot error beside a healthy alias"
    );
    assert.deepEqual(
        malformedCanonical,
        beforeMalformedCanonical,
        "strict canonical rejection does not mutate its input"
    );
});

test("message-backup SMB username alias is optional, string-typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup SMB username alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, false, ["legacy-user"], { username: "legacy-user" }] as const;

    assert.equal(absent.messageBackupSmbUsername, "", "the canonical runtime default stays empty");
    assert.equal(
        Object.hasOwn(absent, "message_backup_smb_username"),
        false,
        "no alias default is synthesized"
    );
    for (const value of ["", "legacy-user", "  spaced user  ", 'quoted"\\user'] as const) {
        const parsed = parseConfig({ message_backup_smb_username: value }) as Record<string, unknown>;
        assert.equal(parsed.message_backup_smb_username, value, `${JSON.stringify(value)}: alias round-trips`);
        assert.equal(
            parsed.messageBackupSmbUsername,
            "",
            `${JSON.stringify(value)}: an alias-only value does not change canonical runtime input`
        );
    }

    const collision = parseConfig({
        messageBackupSmbUsername: "canonical-user",
        message_backup_smb_username: "legacy-user"
    }) as Record<string, unknown>;
    assert.equal(collision.messageBackupSmbUsername, "canonical-user", "healthy canonical username survives");
    assert.equal(collision.message_backup_smb_username, "legacy-user", "healthy alias collision survives");

    const tombstone = parseConfig({
        messageBackupSmbUsername: "canonical-user",
        message_backup_smb_username: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupSmbUsername, "canonical-user", "alias deletion preserves canonical input");
    assert.equal(Object.hasOwn(tombstone, "message_backup_smb_username"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ message_backup_smb_username: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, message_backup_smb_username: value }, "fresh"),
            /message_backup_smb_username/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    messageBackupSmbUsername: { username: "malformed" },
                    message_backup_smb_username: "legacy-user"
                },
                "persisted"
            ),
        /messageBackupSmbUsername/,
        "malformed canonical runtime input remains a boot error"
    );
});

test("persisted message-backup SMB username repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_SMB_USERNAME_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy alias-only username",
            patch: { message_backup_smb_username: "  legacy user  " },
            expectedCanonical: "",
            expectedAlias: "  legacy user  "
        },
        {
            name: "healthy opposing collision",
            patch: {
                messageBackupSmbUsername: "canonical-user",
                message_backup_smb_username: "legacy-user"
            },
            expectedCanonical: "canonical-user",
            expectedAlias: "legacy-user"
        },
        {
            name: "healthy reverse collision",
            patch: {
                messageBackupSmbUsername: "other-canonical-user",
                message_backup_smb_username: "other-legacy-user"
            },
            expectedCanonical: "other-canonical-user",
            expectedAlias: "other-legacy-user"
        },
        {
            name: "malformed alias-only value",
            patch: { message_backup_smb_username: { marker: canary } },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                messageBackupSmbUsername: "canonical-user",
                message_backup_smb_username: { marker: canary }
            },
            expectedCanonical: "canonical-user"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupSmbUsername,
            fixture.expectedCanonical,
            `${fixture.name}: canonical username`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_smb_username"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_smb_username,
                fixture.expectedAlias,
                `${fixture.name}: alias username`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("message-backup interval alias is optional, strict, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup interval alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, "monthly", "", ["hourly"], { interval: "hourly" }] as const;

    assert.equal(absent.messageBackupInterval, "daily", "the canonical runtime default stays daily");
    assert.equal(
        Object.hasOwn(absent, "message_backup_interval"),
        false,
        "no alias default is synthesized"
    );
    for (const value of ["hourly", "daily", "weekly"] as const) {
        const parsed = parseConfig({ message_backup_interval: value }) as Record<string, unknown>;
        assert.equal(parsed.message_backup_interval, value, `${value}: alias round-trips`);
        assert.equal(
            parsed.messageBackupInterval,
            "daily",
            `${value}: an alias-only value does not change canonical runtime cadence`
        );
    }

    const collision = parseConfig({
        messageBackupInterval: "weekly",
        message_backup_interval: "hourly"
    }) as Record<string, unknown>;
    assert.equal(collision.messageBackupInterval, "weekly", "healthy canonical cadence survives");
    assert.equal(collision.message_backup_interval, "hourly", "healthy alias collision survives");

    const tombstone = parseConfig({
        messageBackupInterval: "weekly",
        message_backup_interval: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupInterval, "weekly", "alias deletion preserves canonical cadence");
    assert.equal(Object.hasOwn(tombstone, "message_backup_interval"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ message_backup_interval: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, message_backup_interval: value }, "fresh"),
            /message_backup_interval/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    messageBackupInterval: "monthly",
                    message_backup_interval: "hourly"
                },
                "persisted"
            ),
        /messageBackupInterval/,
        "malformed canonical runtime cadence remains a boot error"
    );
});

test("persisted message-backup interval repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_INTERVAL_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: "hourly" | "daily" | "weekly";
        expectedAlias?: "hourly" | "daily" | "weekly";
    }> = [
        {
            name: "healthy alias-only hourly",
            patch: { message_backup_interval: "hourly" },
            expectedCanonical: "daily",
            expectedAlias: "hourly"
        },
        {
            name: "healthy opposing collision",
            patch: { messageBackupInterval: "weekly", message_backup_interval: "hourly" },
            expectedCanonical: "weekly",
            expectedAlias: "hourly"
        },
        {
            name: "healthy reverse collision",
            patch: { messageBackupInterval: "hourly", message_backup_interval: "weekly" },
            expectedCanonical: "hourly",
            expectedAlias: "weekly"
        },
        {
            name: "malformed alias-only value",
            patch: { message_backup_interval: canary },
            expectedCanonical: "daily"
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { messageBackupInterval: "weekly", message_backup_interval: { marker: canary } },
            expectedCanonical: "weekly"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupInterval,
            fixture.expectedCanonical,
            `${fixture.name}: canonical cadence`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_interval"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_interval,
                fixture.expectedAlias,
                `${fixture.name}: alias cadence`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("message-backup retain-snapshots spellings share the exact positive-integer policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Message Backup retention alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const unsafeInteger = Number.MAX_SAFE_INTEGER + 1;
    const accepted = [1, 7, unsafeInteger, Number.MAX_VALUE] as const;
    const rejected = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null, false, [7], { retain: 7 }] as const;

    assert.equal(Number.isSafeInteger(unsafeInteger), false, "the unsafe-integer control is genuinely unsafe");
    assert.equal(absent.messageBackupRetainSnapshots, 7, "the canonical runtime default stays seven");
    assert.equal(
        Object.hasOwn(absent, "message_backup_retain_snapshots"),
        false,
        "no alias default is synthesized"
    );

    for (const value of accepted) {
        const canonical = parseConfig({ messageBackupRetainSnapshots: value }) as Record<string, unknown>;
        assert.equal(canonical.messageBackupRetainSnapshots, value, `${value}: canonical value round-trips`);
        assert.equal(
            Object.hasOwn(canonical, "message_backup_retain_snapshots"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );

        const aliasOnly = parseConfig({ message_backup_retain_snapshots: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.message_backup_retain_snapshots, value, `${value}: alias value round-trips`);
        assert.equal(
            aliasOnly.messageBackupRetainSnapshots,
            7,
            `${value}: alias-only input does not change canonical runtime retention`
        );
    }

    const collision = parseConfig({
        messageBackupRetainSnapshots: 12,
        message_backup_retain_snapshots: 3
    }) as Record<string, unknown>;
    assert.equal(collision.messageBackupRetainSnapshots, 12, "healthy canonical retention survives");
    assert.equal(collision.message_backup_retain_snapshots, 3, "healthy alias collision survives");

    const tombstone = parseConfig({
        messageBackupRetainSnapshots: 12,
        message_backup_retain_snapshots: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.messageBackupRetainSnapshots, 12, "alias deletion preserves canonical retention");
    assert.equal(
        Object.hasOwn(tombstone, "message_backup_retain_snapshots"),
        false,
        "tombstone becomes absence"
    );

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ messageBackupRetainSnapshots: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by the canonical spelling`
        );
        assert.equal(
            parseConfigSafe({ message_backup_retain_snapshots: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by the alias spelling`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, message_backup_retain_snapshots: value }, "fresh"),
            /message_backup_retain_snapshots/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    messageBackupRetainSnapshots: 0,
                    message_backup_retain_snapshots: 3
                },
                "persisted"
            ),
        /messageBackupRetainSnapshots/,
        "malformed canonical runtime retention remains a boot error"
    );
});

test("persisted message-backup retention repair is leaf-local, immutable, and idempotent", () => {
    const canary = "PERSISTED_MESSAGE_BACKUP_RETENTION_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: number;
        expectedAlias?: number;
    }> = [
        {
            name: "healthy alias-only retention",
            patch: { message_backup_retain_snapshots: 12 },
            expectedCanonical: 7,
            expectedAlias: 12
        },
        {
            name: "healthy opposing collision",
            patch: { messageBackupRetainSnapshots: 9, message_backup_retain_snapshots: 3 },
            expectedCanonical: 9,
            expectedAlias: 3
        },
        {
            name: "healthy reverse collision",
            patch: { messageBackupRetainSnapshots: 2, message_backup_retain_snapshots: 8 },
            expectedCanonical: 2,
            expectedAlias: 8
        },
        {
            name: "malformed alias-only value",
            patch: { message_backup_retain_snapshots: { marker: canary } },
            expectedCanonical: 7
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                messageBackupRetainSnapshots: 11,
                message_backup_retain_snapshots: { marker: canary }
            },
            expectedCanonical: 11
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.messageBackupRetainSnapshots,
            fixture.expectedCanonical,
            `${fixture.name}: canonical retention`
        );
        assert.equal(
            Object.hasOwn(migrated, "message_backup_retain_snapshots"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.message_backup_retain_snapshots,
                fixture.expectedAlias,
                `${fixture.name}: alias retention`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("ACME email alias is optional, open-string typed, and tombstones normalize to absence", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the ACME email alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, false, ["legacy@example.com"], { email: "legacy@example.com" }] as const;

    assert.equal(absent.acmeEmail, "", "the canonical issuance default stays empty");
    assert.equal(Object.hasOwn(absent, "acme_email"), false, "no alias default is synthesized");
    for (const value of ["", "legacy@example.com", "  not-an-email  ", 'quoted"\\address'] as const) {
        const parsed = parseConfig({ acme_email: value }) as Record<string, unknown>;
        assert.equal(parsed.acme_email, value, `${JSON.stringify(value)}: alias round-trips unchanged`);
        assert.equal(parsed.acmeEmail, "", `${JSON.stringify(value)}: alias-only input does not change issuance`);
    }

    const collision = parseConfig({
        acmeEmail: "canonical@example.com",
        acme_email: "legacy@example.com"
    }) as Record<string, unknown>;
    assert.equal(collision.acmeEmail, "canonical@example.com", "healthy canonical email survives");
    assert.equal(collision.acme_email, "legacy@example.com", "healthy alias collision survives");

    const tombstone = parseConfig({
        acmeEmail: "canonical@example.com",
        acme_email: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.acmeEmail, "canonical@example.com", "alias deletion preserves canonical input");
    assert.equal(Object.hasOwn(tombstone, "acme_email"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ acme_email: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, acme_email: value }, "fresh"),
            /acme_email/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    acmeEmail: { email: "malformed" },
                    acme_email: "legacy@example.com"
                },
                "persisted"
            ),
        /acmeEmail/,
        "malformed canonical issuance input remains a boot error"
    );
});

test("persisted ACME email repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_ACME_EMAIL_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy alias-only email",
            patch: { acme_email: "  legacy@example.com  " },
            expectedCanonical: "",
            expectedAlias: "  legacy@example.com  "
        },
        {
            name: "healthy opposing collision",
            patch: { acmeEmail: "canonical@example.com", acme_email: "legacy@example.com" },
            expectedCanonical: "canonical@example.com",
            expectedAlias: "legacy@example.com"
        },
        {
            name: "healthy reverse collision",
            patch: { acmeEmail: "other-canonical", acme_email: "other-legacy" },
            expectedCanonical: "other-canonical",
            expectedAlias: "other-legacy"
        },
        {
            name: "malformed alias-only value",
            patch: { acme_email: { marker: canary } },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { acmeEmail: "canonical@example.com", acme_email: { marker: canary } },
            expectedCanonical: "canonical@example.com"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.acmeEmail, fixture.expectedCanonical, `${fixture.name}: canonical email`);
        assert.equal(
            Object.hasOwn(migrated, "acme_email"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.acme_email, fixture.expectedAlias, `${fixture.name}: alias email`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("ACME staging alias is optional, boolean-typed, and tombstones normalize to absence", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the ACME staging alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, 1, "true", [], { staging: true }] as const;

    assert.equal(absent.acmeStaging, false, "the canonical production-directory default stays false");
    assert.equal(Object.hasOwn(absent, "acme_staging"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const parsed = parseConfig({ acme_staging: value }) as Record<string, unknown>;
        assert.equal(parsed.acme_staging, value, `${value}: alias round-trips unchanged`);
        assert.equal(parsed.acmeStaging, false, `${value}: alias-only input does not change issuance`);
    }

    const collision = parseConfig({ acmeStaging: true, acme_staging: false }) as Record<string, unknown>;
    assert.equal(collision.acmeStaging, true, "healthy canonical staging selection survives");
    assert.equal(collision.acme_staging, false, "healthy alias collision survives");

    const tombstone = parseConfig({ acmeStaging: true, acme_staging: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.acmeStaging, true, "alias deletion preserves canonical selection");
    assert.equal(Object.hasOwn(tombstone, "acme_staging"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ acme_staging: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, acme_staging: value }, "fresh"),
            /acme_staging/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, acmeStaging: "true", acme_staging: true },
                "persisted"
            ),
        /acmeStaging/,
        "malformed canonical directory selection remains a boot error"
    );
});

test("persisted ACME staging repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_ACME_STAGING_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { acme_staging: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only false",
            patch: { acme_staging: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy opposing collision",
            patch: { acmeStaging: true, acme_staging: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse collision",
            patch: { acmeStaging: false, acme_staging: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only value",
            patch: { acme_staging: { marker: canary } },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { acmeStaging: true, acme_staging: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.acmeStaging, fixture.expectedCanonical, `${fixture.name}: canonical selection`);
        assert.equal(
            Object.hasOwn(migrated, "acme_staging"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.acme_staging, fixture.expectedAlias, `${fixture.name}: alias selection`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("Cloudflare DDNS enabled alias is optional, boolean-typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Cloudflare DDNS enabled alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, 1, "false", [], { enabled: true }] as const;

    assert.equal(absent.cloudflareDdnsEnabled, false, "the canonical disabled default stays false");
    assert.equal(Object.hasOwn(absent, "cloudflare_ddns_enabled"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const parsed = parseConfig({ cloudflare_ddns_enabled: value }) as Record<string, unknown>;
        assert.equal(parsed.cloudflare_ddns_enabled, value, `${value}: alias round-trips unchanged`);
        assert.equal(parsed.cloudflareDdnsEnabled, false, `${value}: alias-only input does not change runtime`);
    }

    const collision = parseConfig({
        cloudflareDdnsEnabled: true,
        cloudflare_ddns_enabled: false
    }) as Record<string, unknown>;
    assert.equal(collision.cloudflareDdnsEnabled, true, "healthy canonical enablement survives");
    assert.equal(collision.cloudflare_ddns_enabled, false, "healthy alias collision survives");

    const tombstone = parseConfig({
        cloudflareDdnsEnabled: true,
        cloudflare_ddns_enabled: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.cloudflareDdnsEnabled, true, "alias deletion preserves canonical enablement");
    assert.equal(Object.hasOwn(tombstone, "cloudflare_ddns_enabled"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ cloudflare_ddns_enabled: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, cloudflare_ddns_enabled: value }, "fresh"),
            /cloudflare_ddns_enabled/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, cloudflareDdnsEnabled: "false", cloudflare_ddns_enabled: true },
                "persisted"
            ),
        /cloudflareDdnsEnabled/,
        "malformed canonical enablement remains a boot error"
    );
});

test("persisted Cloudflare DDNS enabled repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_CLOUDFLARE_DDNS_ENABLED_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { cloudflare_ddns_enabled: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only false",
            patch: { cloudflare_ddns_enabled: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy opposing collision",
            patch: { cloudflareDdnsEnabled: true, cloudflare_ddns_enabled: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse collision",
            patch: { cloudflareDdnsEnabled: false, cloudflare_ddns_enabled: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only value",
            patch: { cloudflare_ddns_enabled: { marker: canary } },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { cloudflareDdnsEnabled: true, cloudflare_ddns_enabled: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.cloudflareDdnsEnabled, fixture.expectedCanonical, `${fixture.name}: canonical state`);
        assert.equal(
            Object.hasOwn(migrated, "cloudflare_ddns_enabled"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.cloudflare_ddns_enabled, fixture.expectedAlias, `${fixture.name}: alias state`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("Cloudflare DDNS record alias is optional, open-string typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Cloudflare DDNS record alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, false, ["legacy.example.com"], { record: "legacy.example.com" }] as const;

    assert.equal(absent.cloudflareDdnsRecord, "", "the canonical unconfigured default stays empty");
    assert.equal(Object.hasOwn(absent, "cloudflare_ddns_record"), false, "no alias default is synthesized");
    for (const value of ["", "   ", "MiXeD.Example.COM.", 'quoted"\\record /?'] as const) {
        const parsed = parseConfig({ cloudflare_ddns_record: value }) as Record<string, unknown>;
        assert.equal(parsed.cloudflare_ddns_record, value, `${JSON.stringify(value)}: alias round-trips unchanged`);
        assert.equal(parsed.cloudflareDdnsRecord, "", `${JSON.stringify(value)}: alias-only input does not change runtime`);
    }

    const collision = parseConfig({
        cloudflareDdnsRecord: "canonical.example.com",
        cloudflare_ddns_record: "Legacy.Example.COM."
    }) as Record<string, unknown>;
    assert.equal(collision.cloudflareDdnsRecord, "canonical.example.com", "healthy canonical record survives");
    assert.equal(collision.cloudflare_ddns_record, "Legacy.Example.COM.", "healthy alias collision survives");

    const tombstone = parseConfig({
        cloudflareDdnsRecord: "canonical.example.com",
        cloudflare_ddns_record: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.cloudflareDdnsRecord, "canonical.example.com", "alias deletion preserves canonical record");
    assert.equal(Object.hasOwn(tombstone, "cloudflare_ddns_record"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ cloudflare_ddns_record: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, cloudflare_ddns_record: value }, "fresh"),
            /cloudflare_ddns_record/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    cloudflareDdnsRecord: { record: "malformed" },
                    cloudflare_ddns_record: "legacy.example.com"
                },
                "persisted"
            ),
        /cloudflareDdnsRecord/,
        "malformed canonical record remains a boot error"
    );
});

test("persisted Cloudflare DDNS record repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_CLOUDFLARE_DDNS_RECORD_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy alias-only empty record",
            patch: { cloudflare_ddns_record: "" },
            expectedCanonical: "",
            expectedAlias: ""
        },
        {
            name: "healthy alias-only whitespace record",
            patch: { cloudflare_ddns_record: "   " },
            expectedCanonical: "",
            expectedAlias: "   "
        },
        {
            name: "healthy alias-only mixed-case trailing-dot record",
            patch: { cloudflare_ddns_record: "MiXeD.Example.COM." },
            expectedCanonical: "",
            expectedAlias: "MiXeD.Example.COM."
        },
        {
            name: "healthy opposing collision",
            patch: {
                cloudflareDdnsRecord: "canonical.example.com",
                cloudflare_ddns_record: "legacy.example.com"
            },
            expectedCanonical: "canonical.example.com",
            expectedAlias: "legacy.example.com"
        },
        {
            name: "healthy reverse collision",
            patch: {
                cloudflareDdnsRecord: "other-canonical.example.com",
                cloudflare_ddns_record: "Other-Legacy.Example.COM."
            },
            expectedCanonical: "other-canonical.example.com",
            expectedAlias: "Other-Legacy.Example.COM."
        },
        {
            name: "malformed alias-only value",
            patch: { cloudflare_ddns_record: { marker: canary } },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                cloudflareDdnsRecord: "canonical.example.com",
                cloudflare_ddns_record: { marker: canary }
            },
            expectedCanonical: "canonical.example.com"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.cloudflareDdnsRecord, fixture.expectedCanonical, `${fixture.name}: canonical record`);
        assert.equal(
            Object.hasOwn(migrated, "cloudflare_ddns_record"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.cloudflare_ddns_record, fixture.expectedAlias, `${fixture.name}: alias record`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("Cloudflare DDNS zone alias is optional, open-string typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Cloudflare DDNS zone alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const hugeZone = `${"Label.".repeat(900)}Example.`;
    const exactStrings = [
        "",
        "   ",
        "MiXeD.Example.COM.",
        "  Legacy.Zone.EXAMPLE.  ",
        'quoted"\\zone /?',
        "Unicode-界.example.\u0000\n",
        hugeZone
    ] as const;
    const rejected = [null, 0, false, ["legacy.example.com"], { zone: "legacy.example.com" }] as const;

    assert.ok(hugeZone.length > 4096, "the exact open-string policy has no hidden length limit");
    assert.equal(absent.cloudflareDdnsZone, "", "the canonical unconfigured default stays empty");
    assert.equal(Object.hasOwn(absent, "cloudflare_ddns_zone"), false, "no alias default is synthesized");
    for (const value of exactStrings) {
        const canonicalOnly = parseConfig({ cloudflareDdnsZone: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ cloudflare_ddns_zone: value }) as Record<string, unknown>;
        assert.equal(canonicalOnly.cloudflareDdnsZone, value, `${JSON.stringify(value)}: canonical is exact`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "cloudflare_ddns_zone"),
            false,
            `${JSON.stringify(value)}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.cloudflare_ddns_zone, value, `${JSON.stringify(value)}: alias is exact`);
        assert.equal(aliasOnly.cloudflareDdnsZone, "", `${JSON.stringify(value)}: alias-only input is non-authoritative`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: {
                cloudflareDdnsZone: "canonical.example.com",
                cloudflare_ddns_zone: "  Legacy.Example.COM.  "
            }
        },
        {
            name: "alias first",
            input: {
                cloudflare_ddns_zone: "  Legacy.Example.COM.  ",
                cloudflareDdnsZone: "canonical.example.com"
            }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.cloudflareDdnsZone, "canonical.example.com", `${fixture.name}: canonical stays independent`);
        assert.equal(
            parsed.cloudflare_ddns_zone,
            "  Legacy.Example.COM.  ",
            `${fixture.name}: alias stays independent`
        );
    }

    const tombstone = parseConfig({
        cloudflareDdnsZone: "canonical.example.com",
        cloudflare_ddns_zone: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.cloudflareDdnsZone, "canonical.example.com", "alias deletion preserves canonical zone");
    assert.equal(Object.hasOwn(tombstone, "cloudflare_ddns_zone"), false, "tombstone becomes absence");

    for (const value of rejected) {
        for (const key of ["cloudflareDdnsZone", "cloudflare_ddns_zone"] as const) {
            const input = { [key]: value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${JSON.stringify(value)} during direct parsing`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${JSON.stringify(value)} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted Cloudflare DDNS zone repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_CLOUDFLARE_DDNS_ZONE_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.cloudflareDdnsZone;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy alias-only empty zone",
            patch: { cloudflare_ddns_zone: "" },
            expectedCanonical: "",
            expectedAlias: ""
        },
        {
            name: "healthy alias-only exact zone",
            patch: { cloudflare_ddns_zone: "  MiXeD.Example.COM.  " },
            expectedCanonical: "",
            expectedAlias: "  MiXeD.Example.COM.  "
        },
        {
            name: "healthy canonical-first collision",
            patch: {
                cloudflareDdnsZone: "canonical.example.com",
                cloudflare_ddns_zone: "legacy.example.com"
            },
            expectedCanonical: "canonical.example.com",
            expectedAlias: "legacy.example.com"
        },
        {
            name: "healthy alias-first collision",
            patch: {
                cloudflare_ddns_zone: "other-legacy.example.com",
                cloudflareDdnsZone: "other-canonical.example.com"
            },
            expectedCanonical: "other-canonical.example.com",
            expectedAlias: "other-legacy.example.com"
        },
        {
            name: "malformed alias-only null",
            patch: { cloudflare_ddns_zone: null },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                cloudflareDdnsZone: "canonical.example.com",
                cloudflare_ddns_zone: { marker: canary }
            },
            expectedCanonical: "canonical.example.com"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.cloudflareDdnsZone, fixture.expectedCanonical, `${fixture.name}: canonical zone`);
        assert.equal(
            Object.hasOwn(migrated, "cloudflare_ddns_zone"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.cloudflare_ddns_zone, fixture.expectedAlias, `${fixture.name}: exact alias zone`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: malformed leaf is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: repair is idempotent`);
    }

    const malformedCanonical = {
        ...base,
        cloudflareDdnsZone: { marker: canary },
        cloudflare_ddns_zone: "legacy.example.com"
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /cloudflareDdnsZone/,
        "malformed canonical zone remains a boot error"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves the caller input unchanged");
});

test("Cloudflare DDNS proxied alias is optional, boolean-typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Cloudflare DDNS proxied alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, 1, "false", [], { proxied: true }] as const;

    assert.equal(absent.cloudflareDdnsProxied, false, "the canonical DNS-only default stays false");
    assert.equal(Object.hasOwn(absent, "cloudflare_ddns_proxied"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const parsed = parseConfig({ cloudflare_ddns_proxied: value }) as Record<string, unknown>;
        assert.equal(parsed.cloudflare_ddns_proxied, value, `${value}: alias round-trips unchanged`);
        assert.equal(parsed.cloudflareDdnsProxied, false, `${value}: alias-only input does not change runtime`);
    }

    const collision = parseConfig({
        cloudflareDdnsProxied: true,
        cloudflare_ddns_proxied: false
    }) as Record<string, unknown>;
    assert.equal(collision.cloudflareDdnsProxied, true, "healthy canonical proxy mode survives");
    assert.equal(collision.cloudflare_ddns_proxied, false, "healthy alias collision survives");

    const tombstone = parseConfig({
        cloudflareDdnsProxied: true,
        cloudflare_ddns_proxied: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.cloudflareDdnsProxied, true, "alias deletion preserves canonical proxy mode");
    assert.equal(Object.hasOwn(tombstone, "cloudflare_ddns_proxied"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ cloudflare_ddns_proxied: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, cloudflare_ddns_proxied: value }, "fresh"),
            /cloudflare_ddns_proxied/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, cloudflareDdnsProxied: "false", cloudflare_ddns_proxied: true },
                "persisted"
            ),
        /cloudflareDdnsProxied/,
        "malformed canonical proxy mode remains a boot error"
    );
});

test("persisted Cloudflare DDNS proxied repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_CLOUDFLARE_DDNS_PROXIED_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { cloudflare_ddns_proxied: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only false",
            patch: { cloudflare_ddns_proxied: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy opposing collision",
            patch: { cloudflareDdnsProxied: true, cloudflare_ddns_proxied: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse collision",
            patch: { cloudflareDdnsProxied: false, cloudflare_ddns_proxied: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only value",
            patch: { cloudflare_ddns_proxied: { marker: canary } },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { cloudflareDdnsProxied: true, cloudflare_ddns_proxied: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.cloudflareDdnsProxied, fixture.expectedCanonical, `${fixture.name}: canonical mode`);
        assert.equal(
            Object.hasOwn(migrated, "cloudflare_ddns_proxied"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.cloudflare_ddns_proxied, fixture.expectedAlias, `${fixture.name}: alias mode`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("Cloudflare DDNS interval alias is optional, bounded, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Cloudflare DDNS interval alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [
        null,
        "300",
        false,
        CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1,
        60.5,
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS + 1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        [300],
        { interval: 300 }
    ] as const;

    assert.equal(
        absent.cloudflareDdnsIntervalSeconds,
        CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
        "the canonical scheduler default stays 300 seconds"
    );
    assert.equal(
        Object.hasOwn(absent, "cloudflare_ddns_interval_seconds"),
        false,
        "no alias default is synthesized"
    );
    for (const value of [
        CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
        CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
        301,
        CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
    ] as const) {
        const parsed = parseConfig({ cloudflare_ddns_interval_seconds: value }) as Record<string, unknown>;
        assert.equal(parsed.cloudflare_ddns_interval_seconds, value, `${value}: alias round-trips`);
        assert.equal(
            parsed.cloudflareDdnsIntervalSeconds,
            CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
            `${value}: alias-only input does not change runtime cadence`
        );
    }

    const collision = parseConfig({
        cloudflareDdnsIntervalSeconds: 600,
        cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
    }) as Record<string, unknown>;
    assert.equal(collision.cloudflareDdnsIntervalSeconds, 600, "healthy canonical cadence survives");
    assert.equal(
        collision.cloudflare_ddns_interval_seconds,
        CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
        "healthy alias collision survives"
    );

    const tombstone = parseConfig({
        cloudflareDdnsIntervalSeconds: 600,
        cloudflare_ddns_interval_seconds: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.cloudflareDdnsIntervalSeconds, 600, "alias deletion preserves canonical cadence");
    assert.equal(Object.hasOwn(tombstone, "cloudflare_ddns_interval_seconds"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ cloudflare_ddns_interval_seconds: value }).success,
            false,
            `${String(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, cloudflare_ddns_interval_seconds: value }, "fresh"),
            /cloudflare_ddns_interval_seconds/,
            `${String(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                {
                    ...base,
                    cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1,
                    cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
                },
                "persisted"
            ),
        /cloudflareDdnsIntervalSeconds/,
        "malformed canonical runtime cadence remains a boot error"
    );
});

test("persisted Cloudflare DDNS interval repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_CLOUDFLARE_DDNS_INTERVAL_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: number;
        expectedAlias?: number;
    }> = [
        {
            name: "healthy alias-only minimum",
            patch: { cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS },
            expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
            expectedAlias: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
        },
        {
            name: "healthy opposing collision",
            patch: { cloudflareDdnsIntervalSeconds: 600, cloudflare_ddns_interval_seconds: 60 },
            expectedCanonical: 600,
            expectedAlias: 60
        },
        {
            name: "healthy reverse collision",
            patch: {
                cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
                cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
            },
            expectedCanonical: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
            expectedAlias: CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
        },
        {
            name: "malformed alias-only object",
            patch: { cloudflare_ddns_interval_seconds: { marker: canary } },
            expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
        },
        {
            name: "malformed alias-only historical low value",
            patch: { cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1 },
            expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { cloudflareDdnsIntervalSeconds: 600, cloudflare_ddns_interval_seconds: 60.5 },
            expectedCanonical: 600
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(
            migrated.cloudflareDdnsIntervalSeconds,
            fixture.expectedCanonical,
            `${fixture.name}: canonical cadence`
        );
        assert.equal(
            Object.hasOwn(migrated, "cloudflare_ddns_interval_seconds"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.cloudflare_ddns_interval_seconds,
                fixture.expectedAlias,
                `${fixture.name}: alias cadence`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("RCS discovery cadence spellings share the strict unbounded positive-integer policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the RCS discovery cadence alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const veryLargeMinutes = Number.MAX_SAFE_INTEGER;
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "negative", value: -1 },
        { name: "fraction", value: 1.5 },
        { name: "numeric string", value: "5" },
        { name: "boolean", value: true },
        { name: "null", value: null },
        { name: "NaN", value: Number.NaN },
        { name: "positive infinity", value: Number.POSITIVE_INFINITY },
        { name: "negative infinity", value: Number.NEGATIVE_INFINITY },
        { name: "array", value: [5] },
        { name: "object", value: { minutes: 5 } }
    ];

    assert.equal(absent.rcsDiscoveryMinutes, 5, "the canonical discovery default stays five minutes");
    assert.equal(Object.hasOwn(absent, "rcs_discovery_minutes"), false, "no alias default is synthesized");
    for (const value of [1, 5, veryLargeMinutes] as const) {
        const canonicalOnly = parseConfig({ rcsDiscoveryMinutes: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ rcs_discovery_minutes: value }) as Record<string, unknown>;

        assert.equal(canonicalOnly.rcsDiscoveryMinutes, value, `${value}: canonical cadence round-trips`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "rcs_discovery_minutes"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.rcs_discovery_minutes, value, `${value}: alias cadence round-trips`);
        assert.equal(aliasOnly.rcsDiscoveryMinutes, 5, `${value}: alias-only input is not promoted into runtime`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { rcsDiscoveryMinutes: 1, rcs_discovery_minutes: veryLargeMinutes }
        },
        {
            name: "alias first",
            input: { rcs_discovery_minutes: veryLargeMinutes, rcsDiscoveryMinutes: 1 }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.rcsDiscoveryMinutes, 1, `${fixture.name}: canonical cadence stays independent`);
        assert.equal(
            parsed.rcs_discovery_minutes,
            veryLargeMinutes,
            `${fixture.name}: healthy alias collision stays independent`
        );
    }

    const tombstone = parseConfig({
        rcsDiscoveryMinutes: 1,
        rcs_discovery_minutes: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.rcsDiscoveryMinutes, 1, "alias deletion preserves canonical cadence");
    assert.equal(Object.hasOwn(tombstone, "rcs_discovery_minutes"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["rcsDiscoveryMinutes", "rcs_discovery_minutes"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${fixture.name} without coercion`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted RCS discovery alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_RCS_DISCOVERY_MINUTES_SCHEMA_CANARY";
    const veryLargeMinutes = Number.MAX_SAFE_INTEGER;
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321
    } as Record<string, unknown>;
    delete base.rcsDiscoveryMinutes;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: number;
        expectedAlias?: number;
    }> = [
        {
            name: "healthy alias-only minimum",
            patch: { rcs_discovery_minutes: 1 },
            expectedCanonical: 5,
            expectedAlias: 1
        },
        {
            name: "healthy alias-only very large integer",
            patch: { rcs_discovery_minutes: veryLargeMinutes },
            expectedCanonical: 5,
            expectedAlias: veryLargeMinutes
        },
        {
            name: "healthy canonical-first collision",
            patch: { rcsDiscoveryMinutes: 7, rcs_discovery_minutes: 1 },
            expectedCanonical: 7,
            expectedAlias: 1
        },
        {
            name: "healthy alias-first collision",
            patch: { rcs_discovery_minutes: veryLargeMinutes, rcsDiscoveryMinutes: 9 },
            expectedCanonical: 9,
            expectedAlias: veryLargeMinutes
        },
        {
            name: "malformed alias-only zero",
            patch: { rcs_discovery_minutes: 0 },
            expectedCanonical: 5
        },
        {
            name: "malformed alias-only negative",
            patch: { rcs_discovery_minutes: -1 },
            expectedCanonical: 5
        },
        {
            name: "malformed alias-only fraction",
            patch: { rcs_discovery_minutes: 1.5 },
            expectedCanonical: 5
        },
        {
            name: "malformed alias-only numeric string",
            patch: { rcs_discovery_minutes: "5" },
            expectedCanonical: 5
        },
        {
            name: "malformed alias-only NaN",
            patch: { rcs_discovery_minutes: Number.NaN },
            expectedCanonical: 5
        },
        {
            name: "malformed alias-only infinity",
            patch: { rcs_discovery_minutes: Number.POSITIVE_INFINITY },
            expectedCanonical: 5
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { rcsDiscoveryMinutes: 11, rcs_discovery_minutes: { marker: canary } },
            expectedCanonical: 11
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.rcsReconcileEnabled, false, `${fixture.name}: repair does not wake reconciliation`);
        assert.equal(migrated.rcsDiscoveryMinutes, fixture.expectedCanonical, `${fixture.name}: canonical cadence`);
        assert.equal(
            Object.hasOwn(migrated, "rcs_discovery_minutes"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.rcs_discovery_minutes, fixture.expectedAlias, `${fixture.name}: alias cadence`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        rcsDiscoveryMinutes: 0,
        rcs_discovery_minutes: 1
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /rcsDiscoveryMinutes/,
        "a malformed canonical cadence remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("Messages Private API spellings share the strict boolean policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Messages Private API alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ];

    assert.equal(absent.enablePrivateApi, false, "the Messages helper stays disabled by default");
    assert.equal(Object.hasOwn(absent, "enable_private_api"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ enablePrivateApi: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ enable_private_api: value }) as Record<string, unknown>;

        assert.equal(canonicalOnly.enablePrivateApi, value, `${value}: canonical gate round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "enable_private_api"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.enable_private_api, value, `${value}: alias gate round-trips exactly`);
        assert.equal(
            aliasOnly.enablePrivateApi,
            false,
            `${value}: alias-only input cannot enable the Messages helper`
        );
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { enablePrivateApi: true, enable_private_api: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "alias first",
            input: { enable_private_api: true, enablePrivateApi: false },
            expectedCanonical: false,
            expectedAlias: true
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(
            parsed.enablePrivateApi,
            fixture.expectedCanonical,
            `${fixture.name}: canonical helper authority stays independent`
        );
        assert.equal(
            parsed.enable_private_api,
            fixture.expectedAlias,
            `${fixture.name}: healthy alias stays independent`
        );
    }

    const tombstone = parseConfig({
        enablePrivateApi: true,
        enable_private_api: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.enablePrivateApi, true, "alias deletion preserves canonical helper authority");
    assert.equal(Object.hasOwn(tombstone, "enable_private_api"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["enablePrivateApi", "enable_private_api"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${fixture.name} without coercion`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted Messages Private API alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_ENABLE_PRIVATE_API_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.enablePrivateApi;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { enable_private_api: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only disabled",
            patch: { enable_private_api: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy canonical-first collision",
            patch: { enablePrivateApi: true, enable_private_api: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy alias-first collision",
            patch: { enable_private_api: true, enablePrivateApi: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { enable_private_api: "true" },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only number",
            patch: { enable_private_api: 1 },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { enablePrivateApi: true, enable_private_api: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.enablePrivateApi, fixture.expectedCanonical, `${fixture.name}: canonical helper gate`);
        assert.equal(
            Object.hasOwn(migrated, "enable_private_api"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.enable_private_api,
                fixture.expectedAlias,
                `${fixture.name}: exact historical alias`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        enablePrivateApi: "true",
        enable_private_api: true
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /enablePrivateApi/,
        "a malformed canonical helper gate remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("FaceTime Private API spellings share the strict boolean policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the FaceTime Private API alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ];

    assert.equal(absent.enableFtPrivateApi, false, "the FaceTime helper stays disabled by default");
    assert.equal(Object.hasOwn(absent, "enable_ft_private_api"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ enableFtPrivateApi: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ enable_ft_private_api: value }) as Record<string, unknown>;

        assert.equal(canonicalOnly.enableFtPrivateApi, value, `${value}: canonical gate round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "enable_ft_private_api"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.enable_ft_private_api, value, `${value}: alias gate round-trips exactly`);
        assert.equal(
            aliasOnly.enableFtPrivateApi,
            false,
            `${value}: alias-only input cannot enable the FaceTime helper`
        );
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { enableFtPrivateApi: true, enable_ft_private_api: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "alias first",
            input: { enable_ft_private_api: true, enableFtPrivateApi: false },
            expectedCanonical: false,
            expectedAlias: true
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(
            parsed.enableFtPrivateApi,
            fixture.expectedCanonical,
            `${fixture.name}: canonical helper authority stays independent`
        );
        assert.equal(
            parsed.enable_ft_private_api,
            fixture.expectedAlias,
            `${fixture.name}: healthy alias stays independent`
        );
    }

    const tombstone = parseConfig({
        enableFtPrivateApi: true,
        enable_ft_private_api: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.enableFtPrivateApi, true, "alias deletion preserves canonical helper authority");
    assert.equal(Object.hasOwn(tombstone, "enable_ft_private_api"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["enableFtPrivateApi", "enable_ft_private_api"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${fixture.name} without coercion`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted FaceTime Private API alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_ENABLE_FT_PRIVATE_API_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.enableFtPrivateApi;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { enable_ft_private_api: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only disabled",
            patch: { enable_ft_private_api: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy canonical-first collision",
            patch: { enableFtPrivateApi: true, enable_ft_private_api: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy alias-first collision",
            patch: { enable_ft_private_api: true, enableFtPrivateApi: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { enable_ft_private_api: "true" },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only number",
            patch: { enable_ft_private_api: 1 },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { enableFtPrivateApi: true, enable_ft_private_api: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.enableFtPrivateApi, fixture.expectedCanonical, `${fixture.name}: canonical helper gate`);
        assert.equal(
            Object.hasOwn(migrated, "enable_ft_private_api"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(
                migrated.enable_ft_private_api,
                fixture.expectedAlias,
                `${fixture.name}: exact historical alias`
            );
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        enableFtPrivateApi: "true",
        enable_ft_private_api: true
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /enableFtPrivateApi/,
        "a malformed canonical helper gate remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("tunnel-provider spellings preserve distinct exact current and legacy policies", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the tunnel alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };

    assert.equal(absent.tunnelProvider, "none", "the canonical provider still defaults to none");
    assert.equal(Object.hasOwn(absent, "tunnel_provider"), false, "no alias default is synthesized");

    for (const value of ["zrok", "lan", "none"] as const) {
        const direct = parseConfig({ tunnelProvider: value }) as Record<string, unknown>;
        const fresh = migrateConfigPayload({ tunnelProvider: value }, "fresh") as Record<string, unknown>;
        assert.equal(direct.tunnelProvider, value, `${value}: direct canonical value round-trips exactly`);
        assert.equal(fresh.tunnelProvider, value, `${value}: fresh canonical value round-trips exactly`);
        assert.equal(Object.hasOwn(direct, "tunnel_provider"), false, `${value}: no alias is synthesized`);
    }

    for (const value of ["cloudflare", "zrok", "lan", "none"] as const) {
        const direct = parseConfig({ tunnel_provider: value }) as Record<string, unknown>;
        const fresh = migrateConfigPayload({ tunnel_provider: value }, "fresh") as Record<string, unknown>;
        assert.equal(direct.tunnel_provider, value, `${value}: direct alias value remains exact`);
        assert.equal(fresh.tunnel_provider, value, `${value}: fresh alias value remains exact`);
        assert.equal(direct.tunnelProvider, "none", `${value}: alias-only input gains no runtime authority`);
        assert.equal(fresh.tunnelProvider, "none", `${value}: fresh alias-only input gains no runtime authority`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { tunnelProvider: "zrok", tunnel_provider: "cloudflare" },
            expectedCanonical: "zrok",
            expectedAlias: "cloudflare"
        },
        {
            name: "alias first",
            input: { tunnel_provider: "lan", tunnelProvider: "none" },
            expectedCanonical: "none",
            expectedAlias: "lan"
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.tunnelProvider, fixture.expectedCanonical, `${fixture.name}: canonical stays independent`);
        assert.equal(parsed.tunnel_provider, fixture.expectedAlias, `${fixture.name}: alias stays independent`);
    }

    const tombstone = parseConfig({
        tunnelProvider: "zrok",
        tunnel_provider: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.tunnelProvider, "zrok", "alias deletion preserves canonical tunnel authority");
    assert.equal(Object.hasOwn(tombstone, "tunnel_provider"), false, "tombstone becomes absence");

    assert.equal(
        ConfigSchema.safeParse({ ...DEFAULT_CONFIG, tunnelProvider: "cloudflare" }).success,
        false,
        "the declarative canonical enum contains only current providers"
    );
    assert.equal(parseConfig({ tunnelProvider: "cloudflare" }).tunnelProvider, "none");
    assert.equal(
        migrateConfigPayload({ tunnelProvider: "cloudflare" }, "fresh").tunnelProvider,
        "none",
        "the existing canonical-only legacy coercion remains"
    );

    for (const fixture of [
        { key: "tunnelProvider", value: "wireguard" },
        { key: "tunnelProvider", value: "ngrok" },
        { key: "tunnelProvider", value: null },
        { key: "tunnel_provider", value: "wireguard" },
        { key: "tunnel_provider", value: "ngrok" },
        { key: "tunnel_provider", value: "" },
        { key: "tunnel_provider", value: { provider: "zrok" } }
    ] as const) {
        const input = { [fixture.key]: fixture.value };
        assert.equal(parseConfigSafe(input).success, false, `${fixture.key}: malformed direct value is rejected`);
        assert.throws(
            () => migrateConfigPayload({ ...base, ...input }, "fresh"),
            new RegExp(fixture.key),
            `${fixture.key}: malformed fresh value is rejected rather than repaired`
        );
    }
});

test("persisted tunnel-provider alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_TUNNEL_PROVIDER_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.tunnelProvider;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: "zrok" | "lan" | "none";
        expectedAlias?: "cloudflare" | "zrok" | "lan" | "none";
    }> = [
        ...(["cloudflare", "zrok", "lan", "none"] as const).map(value => ({
            name: `healthy alias-only ${value}`,
            patch: { tunnel_provider: value },
            expectedCanonical: "none" as const,
            expectedAlias: value
        })),
        {
            name: "healthy canonical-first collision",
            patch: { tunnelProvider: "zrok", tunnel_provider: "cloudflare" },
            expectedCanonical: "zrok",
            expectedAlias: "cloudflare"
        },
        {
            name: "healthy alias-first collision",
            patch: { tunnel_provider: "lan", tunnelProvider: "none" },
            expectedCanonical: "none",
            expectedAlias: "lan"
        },
        {
            name: "retired canonical cloudflare is coerced only on the canonical leaf",
            patch: { tunnelProvider: "cloudflare", tunnel_provider: "zrok" },
            expectedCanonical: "none",
            expectedAlias: "zrok"
        },
        {
            name: "malformed alias-only string",
            patch: { tunnel_provider: "ngrok" },
            expectedCanonical: "none"
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { tunnelProvider: "lan", tunnel_provider: { marker: canary } },
            expectedCanonical: "lan"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.tunnelProvider, fixture.expectedCanonical, `${fixture.name}: canonical provider`);
        assert.equal(
            Object.hasOwn(migrated, "tunnel_provider"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.tunnel_provider, fixture.expectedAlias, `${fixture.name}: exact alias`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent`);
    }

    const malformedCanonical = {
        ...base,
        tunnelProvider: "wireguard",
        tunnel_provider: "zrok"
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /tunnelProvider/,
        "a malformed canonical provider remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("TLS enablement spellings share the strict boolean policy without granting alias authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the TLS alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };

    assert.equal(absent.tlsEnabled, false, "the canonical HTTPS listener gate remains disabled by default");
    assert.equal(Object.hasOwn(absent, "tls_enabled"), false, "no alias default is synthesized");

    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ tlsEnabled: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ tls_enabled: value }) as Record<string, unknown>;
        const freshAliasOnly = migrateConfigPayload({ tls_enabled: value }, "fresh") as Record<string, unknown>;

        assert.equal(canonicalOnly.tlsEnabled, value, `${value}: canonical gate round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "tls_enabled"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.tls_enabled, value, `${value}: alias gate round-trips exactly`);
        assert.equal(aliasOnly.tlsEnabled, false, `${value}: alias-only input cannot expose the HTTPS listener`);
        assert.equal(freshAliasOnly.tls_enabled, value, `${value}: fresh alias value remains exact`);
        assert.equal(freshAliasOnly.tlsEnabled, false, `${value}: fresh alias cannot gain listener authority`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { tlsEnabled: true, tls_enabled: false }
        },
        {
            name: "alias first",
            input: { tls_enabled: false, tlsEnabled: true }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.tlsEnabled, true, `${fixture.name}: canonical gate stays independent`);
        assert.equal(parsed.tls_enabled, false, `${fixture.name}: healthy alias stays independent`);
    }

    const tombstone = parseConfig({ tlsEnabled: true, tls_enabled: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.tlsEnabled, true, "alias deletion preserves canonical HTTPS authority");
    assert.equal(Object.hasOwn(tombstone, "tls_enabled"), false, "tombstone becomes absence");

    for (const fixture of [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ] as const) {
        for (const key of ["tlsEnabled", "tls_enabled"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} ${fixture.name}: malformed direct value is rejected`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} ${fixture.name}: malformed fresh value is rejected rather than repaired`
            );
        }
    }
});

test("persisted TLS enablement alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_TLS_ENABLED_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.tlsEnabled;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { tls_enabled: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only disabled",
            patch: { tls_enabled: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy canonical-first collision",
            patch: { tlsEnabled: true, tls_enabled: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy alias-first collision",
            patch: { tls_enabled: true, tlsEnabled: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { tls_enabled: "true" },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { tlsEnabled: true, tls_enabled: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.tlsEnabled, fixture.expectedCanonical, `${fixture.name}: canonical gate`);
        assert.equal(
            Object.hasOwn(migrated, "tls_enabled"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.tls_enabled, fixture.expectedAlias, `${fixture.name}: exact alias`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent`);
    }

    const malformedCanonical = {
        ...base,
        tlsEnabled: "true",
        tls_enabled: true
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /tlsEnabled/,
        "a malformed canonical listener gate remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("TLS port spellings share the exact listener-port policy without granting alias authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the TLS-port alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };

    assert.equal(absent.tlsPort, 1235, "the canonical TLS port default stays 1235");
    assert.equal(Object.hasOwn(absent, "tls_port"), false, "no alias default is synthesized");

    for (const value of [1, 1235, 8443, 65_535] as const) {
        const canonicalOnly = parseConfig({ tlsPort: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ tls_port: value }) as Record<string, unknown>;
        const freshAliasOnly = migrateConfigPayload({ tls_port: value }, "fresh") as Record<string, unknown>;

        assert.equal(canonicalOnly.tlsPort, value, `${value}: canonical port round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "tls_port"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.tls_port, value, `${value}: alias port round-trips exactly`);
        assert.equal(aliasOnly.tlsPort, 1235, `${value}: alias-only input cannot select the listener port`);
        assert.equal(freshAliasOnly.tls_port, value, `${value}: fresh alias value remains exact`);
        assert.equal(freshAliasOnly.tlsPort, 1235, `${value}: fresh alias cannot gain listener authority`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { tlsPort: 8443, tls_port: 9443 }
        },
        {
            name: "alias first",
            input: { tls_port: 9443, tlsPort: 8443 }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.tlsPort, 8443, `${fixture.name}: canonical port stays independent`);
        assert.equal(parsed.tls_port, 9443, `${fixture.name}: healthy alias collision survives exactly`);
    }

    const tombstone = parseConfig({ tlsPort: 8443, tls_port: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.tlsPort, 8443, "alias deletion preserves the canonical TLS port");
    assert.equal(Object.hasOwn(tombstone, "tls_port"), false, "tombstone becomes absence");

    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "negative", value: -1 },
        { name: "one above the maximum", value: 65_536 },
        { name: "fraction", value: 8443.5 },
        { name: "NaN", value: Number.NaN },
        { name: "positive infinity", value: Number.POSITIVE_INFINITY },
        { name: "negative infinity", value: Number.NEGATIVE_INFINITY },
        { name: "numeric string", value: "8443" },
        { name: "true", value: true },
        { name: "false", value: false },
        { name: "null", value: null },
        { name: "array", value: [8443] },
        { name: "object", value: { port: 8443 } }
    ];
    for (const fixture of rejected) {
        for (const key of ["tlsPort", "tls_port"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} ${fixture.name}: malformed direct value is rejected`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} ${fixture.name}: malformed fresh value is rejected rather than repaired`
            );
        }
    }
});

test("persisted TLS-port alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_TLS_PORT_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.tlsPort;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: number;
        expectedAlias?: number;
    }> = [
        {
            name: "healthy alias-only lower boundary",
            patch: { tls_port: 1 },
            expectedCanonical: 1235,
            expectedAlias: 1
        },
        {
            name: "healthy alias-only ordinary port",
            patch: { tls_port: 8443 },
            expectedCanonical: 1235,
            expectedAlias: 8443
        },
        {
            name: "healthy alias-only upper boundary",
            patch: { tls_port: 65_535 },
            expectedCanonical: 1235,
            expectedAlias: 65_535
        },
        {
            name: "healthy canonical-first collision",
            patch: { tlsPort: 8443, tls_port: 9443 },
            expectedCanonical: 8443,
            expectedAlias: 9443
        },
        {
            name: "healthy alias-first collision",
            patch: { tls_port: 9443, tlsPort: 8443 },
            expectedCanonical: 8443,
            expectedAlias: 9443
        },
        {
            name: "persisted alias tombstone",
            patch: { tls_port: undefined },
            expectedCanonical: 1235
        },
        {
            name: "malformed alias-only numeric string",
            patch: { tls_port: "8443" },
            expectedCanonical: 1235
        },
        {
            name: "malformed alias-only upper overflow",
            patch: { tls_port: 65_536 },
            expectedCanonical: 1235
        },
        {
            name: "malformed alias-only NaN",
            patch: { tls_port: Number.NaN },
            expectedCanonical: 1235
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { tlsPort: 8443, tls_port: { marker: canary } },
            expectedCanonical: 8443
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const rawBytesBefore = JSON.stringify(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(JSON.stringify(input), rawBytesBefore, `${fixture.name}: caller JSON bytes remain stable`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated listener state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.tlsPort, fixture.expectedCanonical, `${fixture.name}: canonical TLS port`);
        assert.equal(
            Object.hasOwn(migrated, "tls_port"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.tls_port, fixture.expectedAlias, `${fixture.name}: alias stays byte-exact`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent`);
    }

    for (const fixture of [
        { name: "numeric string", value: "8443" },
        { name: "zero", value: 0 },
        { name: "positive infinity", value: Number.POSITIVE_INFINITY }
    ] as const) {
        const malformedCanonical = {
            ...base,
            tlsPort: fixture.value,
            tls_port: 8443
        };
        const malformedCanonicalBefore = structuredClone(malformedCanonical);
        const malformedCanonicalBytes = JSON.stringify(malformedCanonical);
        assert.throws(
            () => migrateConfigPayload(malformedCanonical, "persisted"),
            /tlsPort/,
            `${fixture.name}: malformed canonical port remains a boot error beside a healthy alias`
        );
        assert.deepEqual(
            malformedCanonical,
            malformedCanonicalBefore,
            `${fixture.name}: canonical failure leaves caller input unchanged`
        );
        assert.equal(
            JSON.stringify(malformedCanonical),
            malformedCanonicalBytes,
            `${fixture.name}: rejected caller JSON bytes remain stable`
        );
    }
});

test("TLS mode spellings share the exact certificate-source policy without granting alias authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the TLS-mode alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };

    assert.equal(absent.tlsMode, "self-signed", "the canonical TLS mode default stays self-signed");
    assert.equal(Object.hasOwn(absent, "tls_mode"), false, "no alias default is synthesized");

    for (const value of ["self-signed", "letsencrypt", "custom"] as const) {
        const canonicalOnly = parseConfig({ tlsMode: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ tls_mode: value }) as Record<string, unknown>;
        const freshAliasOnly = migrateConfigPayload({ tls_mode: value }, "fresh") as Record<string, unknown>;

        assert.equal(canonicalOnly.tlsMode, value, `${value}: canonical mode round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "tls_mode"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.tls_mode, value, `${value}: alias mode round-trips exactly`);
        assert.equal(aliasOnly.tlsMode, "self-signed", `${value}: alias-only input cannot select certificate source`);
        assert.equal(freshAliasOnly.tls_mode, value, `${value}: fresh alias value remains exact`);
        assert.equal(
            freshAliasOnly.tlsMode,
            "self-signed",
            `${value}: fresh alias cannot gain certificate-source authority`
        );
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { tlsMode: "custom", tls_mode: "letsencrypt" }
        },
        {
            name: "alias first",
            input: { tls_mode: "letsencrypt", tlsMode: "custom" }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.tlsMode, "custom", `${fixture.name}: canonical mode stays independent`);
        assert.equal(parsed.tls_mode, "letsencrypt", `${fixture.name}: healthy alias collision survives exactly`);
    }

    const tombstone = parseConfig({ tlsMode: "custom", tls_mode: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.tlsMode, "custom", "alias deletion preserves the canonical TLS mode");
    assert.equal(Object.hasOwn(tombstone, "tls_mode"), false, "tombstone becomes absence");

    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "capitalized self-signed", value: "Self-signed" },
        { name: "camel-cased Let's Encrypt", value: "letsEncrypt" },
        { name: "upper-case custom", value: "CUSTOM" },
        { name: "empty string", value: "" },
        { name: "nearby lets-encrypt spelling", value: "lets-encrypt" },
        { name: "number", value: 1 },
        { name: "true", value: true },
        { name: "null", value: null },
        { name: "array", value: ["custom"] },
        { name: "object", value: { mode: "custom" } }
    ];
    for (const fixture of rejected) {
        for (const key of ["tlsMode", "tls_mode"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} ${fixture.name}: malformed direct value is rejected`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} ${fixture.name}: malformed fresh value is rejected rather than repaired`
            );
        }
    }
});

test("persisted TLS-mode alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_TLS_MODE_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.tlsMode;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: "self-signed" | "letsencrypt" | "custom";
        expectedAlias?: "self-signed" | "letsencrypt" | "custom";
    }> = [
        {
            name: "healthy alias-only default label",
            patch: { tls_mode: "self-signed" },
            expectedCanonical: "self-signed",
            expectedAlias: "self-signed"
        },
        {
            name: "healthy alias-only ACME label",
            patch: { tls_mode: "letsencrypt" },
            expectedCanonical: "self-signed",
            expectedAlias: "letsencrypt"
        },
        {
            name: "healthy alias-only custom label",
            patch: { tls_mode: "custom" },
            expectedCanonical: "self-signed",
            expectedAlias: "custom"
        },
        {
            name: "healthy canonical-first collision",
            patch: { tlsMode: "custom", tls_mode: "letsencrypt" },
            expectedCanonical: "custom",
            expectedAlias: "letsencrypt"
        },
        {
            name: "healthy alias-first collision",
            patch: { tls_mode: "letsencrypt", tlsMode: "custom" },
            expectedCanonical: "custom",
            expectedAlias: "letsencrypt"
        },
        {
            name: "persisted alias tombstone",
            patch: { tls_mode: undefined },
            expectedCanonical: "self-signed"
        },
        {
            name: "malformed alias-only case variant",
            patch: { tls_mode: "Self-signed" },
            expectedCanonical: "self-signed"
        },
        {
            name: "malformed alias-only nearby spelling",
            patch: { tls_mode: "lets-encrypt" },
            expectedCanonical: "self-signed"
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { tlsMode: "custom", tls_mode: { marker: canary } },
            expectedCanonical: "custom"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated listener state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.tlsMode, fixture.expectedCanonical, `${fixture.name}: canonical TLS mode`);
        assert.equal(
            Object.hasOwn(migrated, "tls_mode"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.tls_mode, fixture.expectedAlias, `${fixture.name}: alias stays exact`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent`);
    }

    for (const fixture of [
        { name: "case variant", value: "Self-signed" },
        { name: "nearby spelling", value: "lets-encrypt" },
        { name: "object", value: { mode: "custom" } }
    ] as const) {
        const malformedCanonical = {
            ...base,
            tlsMode: fixture.value,
            tls_mode: "custom"
        };
        const malformedCanonicalBefore = structuredClone(malformedCanonical);
        assert.throws(
            () => migrateConfigPayload(malformedCanonical, "persisted"),
            /tlsMode/,
            `${fixture.name}: malformed canonical mode remains a boot error beside a healthy alias`
        );
        assert.deepEqual(
            malformedCanonical,
            malformedCanonicalBefore,
            `${fixture.name}: canonical failure leaves caller input unchanged`
        );
    }
});

test("TLS certificate/key path spellings share an exact open-string policy without granting alias authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing TLS path aliases does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const fields = [
        {
            label: "certificate",
            canonical: "tlsCertPath",
            alias: "tls_cert_path"
        },
        {
            label: "private key",
            canonical: "tlsKeyPath",
            alias: "tls_key_path"
        }
    ] as const;
    const accepted = [
        { name: "empty string", value: "" },
        { name: "relative path", value: "certs/server.pem" },
        { name: "nonexistent absolute path", value: "/path/that/does/not/exist.pem" },
        { name: "surrounding whitespace", value: "  /tmp/server.pem \n" },
        { name: "PEM-looking text", value: "-----BEGIN CERTIFICATE-----" },
        { name: "embedded NUL", value: "cert\u0000.pem" },
        { name: "long string", value: "x".repeat(4096) }
    ];

    for (const field of fields) {
        assert.equal(absent[field.canonical], "", `${field.label}: canonical default stays empty`);
        assert.equal(Object.hasOwn(absent, field.alias), false, `${field.label}: no alias default is synthesized`);

        for (const fixture of accepted) {
            const canonicalOnly = parseConfig({ [field.canonical]: fixture.value }) as Record<string, unknown>;
            const aliasOnly = parseConfig({ [field.alias]: fixture.value }) as Record<string, unknown>;
            const freshAliasOnly = migrateConfigPayload(
                { [field.alias]: fixture.value },
                "fresh"
            ) as Record<string, unknown>;

            assert.equal(
                canonicalOnly[field.canonical],
                fixture.value,
                `${field.label} ${fixture.name}: canonical value round-trips byte-exactly`
            );
            assert.equal(
                Object.hasOwn(canonicalOnly, field.alias),
                false,
                `${field.label} ${fixture.name}: canonical input does not synthesize the alias`
            );
            assert.equal(
                aliasOnly[field.alias],
                fixture.value,
                `${field.label} ${fixture.name}: alias value round-trips byte-exactly`
            );
            assert.equal(
                aliasOnly[field.canonical],
                "",
                `${field.label} ${fixture.name}: alias-only input cannot select a runtime path`
            );
            assert.equal(
                freshAliasOnly[field.alias],
                fixture.value,
                `${field.label} ${fixture.name}: fresh alias remains byte-exact`
            );
            assert.equal(
                freshAliasOnly[field.canonical],
                "",
                `${field.label} ${fixture.name}: fresh alias cannot gain runtime authority`
            );
        }

        for (const fixture of [
            {
                name: "canonical first",
                input: { [field.canonical]: "/canonical.pem", [field.alias]: " /alias.pem " }
            },
            {
                name: "alias first",
                input: { [field.alias]: " /alias.pem ", [field.canonical]: "/canonical.pem" }
            }
        ]) {
            const parsed = parseConfig(fixture.input) as Record<string, unknown>;
            assert.equal(parsed[field.canonical], "/canonical.pem", `${field.label} ${fixture.name}: canonical`);
            assert.equal(parsed[field.alias], " /alias.pem ", `${field.label} ${fixture.name}: alias stays exact`);
        }

        const tombstone = parseConfig({
            [field.canonical]: "/canonical.pem",
            [field.alias]: undefined
        }) as Record<string, unknown>;
        assert.equal(tombstone[field.canonical], "/canonical.pem", `${field.label}: alias deletion preserves canonical`);
        assert.equal(Object.hasOwn(tombstone, field.alias), false, `${field.label}: tombstone becomes absence`);
    }

    const certificateOnly = parseConfig({ tlsCertPath: "/cert-only.pem" }) as Record<string, unknown>;
    assert.equal(certificateOnly.tlsCertPath, "/cert-only.pem", "a canonical certificate path may stand alone");
    assert.equal(certificateOnly.tlsKeyPath, "", "a certificate path does not require or synthesize a key path");
    const keyOnly = parseConfig({ tlsKeyPath: "/key-only.pem" }) as Record<string, unknown>;
    assert.equal(keyOnly.tlsKeyPath, "/key-only.pem", "a canonical key path may stand alone");
    assert.equal(keyOnly.tlsCertPath, "", "a key path does not require or synthesize a certificate path");

    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "number", value: 1 },
        { name: "true", value: true },
        { name: "false", value: false },
        { name: "null", value: null },
        { name: "array", value: ["/cert.pem"] },
        { name: "object", value: { path: "/cert.pem" } },
        { name: "byte array", value: new Uint8Array([1, 2, 3]) }
    ];
    for (const fixture of rejected) {
        for (const field of fields) {
            for (const key of [field.canonical, field.alias] as const) {
                const input = { [key]: fixture.value };
                assert.equal(
                    parseConfigSafe(input).success,
                    false,
                    `${key} ${fixture.name}: malformed direct value is rejected`
                );
                assert.throws(
                    () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                    new RegExp(key),
                    `${key} ${fixture.name}: malformed fresh value is rejected rather than repaired`
                );
            }
        }
    }
});

test("persisted TLS certificate/key path alias repair is clone-first, independent, and idempotent", () => {
    const certCanary = "PERSISTED_TLS_CERT_PATH_SCHEMA_CANARY";
    const keyCanary = "PERSISTED_TLS_KEY_PATH_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.tlsCertPath;
    delete base.tlsKeyPath;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCertCanonical: string;
        expectedKeyCanonical: string;
        expectedCertAlias?: string;
        expectedKeyAlias?: string;
    }> = [
        {
            name: "healthy certificate alias alone",
            patch: { tls_cert_path: "/legacy/cert.pem" },
            expectedCertCanonical: "",
            expectedKeyCanonical: "",
            expectedCertAlias: "/legacy/cert.pem"
        },
        {
            name: "healthy key alias alone",
            patch: { tls_key_path: "/legacy/key.pem" },
            expectedCertCanonical: "",
            expectedKeyCanonical: "",
            expectedKeyAlias: "/legacy/key.pem"
        },
        {
            name: "healthy aliases remain independent and exact",
            patch: { tls_cert_path: " /legacy/cert.pem ", tls_key_path: "relative/key.pem\n" },
            expectedCertCanonical: "",
            expectedKeyCanonical: "",
            expectedCertAlias: " /legacy/cert.pem ",
            expectedKeyAlias: "relative/key.pem\n"
        },
        {
            name: "healthy canonical and alias collisions",
            patch: {
                tlsCertPath: "/canonical/cert.pem",
                tls_cert_path: "/legacy/cert.pem",
                tlsKeyPath: "/canonical/key.pem",
                tls_key_path: "/legacy/key.pem"
            },
            expectedCertCanonical: "/canonical/cert.pem",
            expectedKeyCanonical: "/canonical/key.pem",
            expectedCertAlias: "/legacy/cert.pem",
            expectedKeyAlias: "/legacy/key.pem"
        },
        {
            name: "persisted alias tombstones",
            patch: { tls_cert_path: undefined, tls_key_path: undefined },
            expectedCertCanonical: "",
            expectedKeyCanonical: ""
        },
        {
            name: "malformed certificate alias does not remove healthy key alias",
            patch: { tls_cert_path: { marker: certCanary }, tls_key_path: "/legacy/key.pem" },
            expectedCertCanonical: "",
            expectedKeyCanonical: "",
            expectedKeyAlias: "/legacy/key.pem"
        },
        {
            name: "malformed key alias does not remove healthy certificate alias",
            patch: { tls_cert_path: "/legacy/cert.pem", tls_key_path: { marker: keyCanary } },
            expectedCertCanonical: "",
            expectedKeyCanonical: "",
            expectedCertAlias: "/legacy/cert.pem"
        },
        {
            name: "both malformed aliases are independently discarded",
            patch: { tls_cert_path: 123, tls_key_path: { marker: keyCanary } },
            expectedCertCanonical: "",
            expectedKeyCanonical: ""
        },
        {
            name: "healthy canonicals survive malformed aliases",
            patch: {
                tlsCertPath: "/canonical/cert.pem",
                tls_cert_path: { marker: certCanary },
                tlsKeyPath: "/canonical/key.pem",
                tls_key_path: { marker: keyCanary }
            },
            expectedCertCanonical: "/canonical/cert.pem",
            expectedKeyCanonical: "/canonical/key.pem"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const rawBytesBefore = JSON.stringify(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(JSON.stringify(input), rawBytesBefore, `${fixture.name}: caller JSON bytes remain stable`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated listener state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.tlsCertPath, fixture.expectedCertCanonical, `${fixture.name}: canonical cert path`);
        assert.equal(migrated.tlsKeyPath, fixture.expectedKeyCanonical, `${fixture.name}: canonical key path`);
        assert.equal(
            Object.hasOwn(migrated, "tls_cert_path"),
            fixture.expectedCertAlias !== undefined,
            `${fixture.name}: certificate alias presence`
        );
        assert.equal(
            Object.hasOwn(migrated, "tls_key_path"),
            fixture.expectedKeyAlias !== undefined,
            `${fixture.name}: key alias presence`
        );
        if (fixture.expectedCertAlias !== undefined) {
            assert.equal(migrated.tls_cert_path, fixture.expectedCertAlias, `${fixture.name}: cert alias stays exact`);
        }
        if (fixture.expectedKeyAlias !== undefined) {
            assert.equal(migrated.tls_key_path, fixture.expectedKeyAlias, `${fixture.name}: key alias stays exact`);
        }
        assert.equal(JSON.stringify(migrated).includes(certCanary), false, `${fixture.name}: cert poison discarded`);
        assert.equal(JSON.stringify(migrated).includes(keyCanary), false, `${fixture.name}: key poison discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent`);
    }

    for (const field of [
        { canonical: "tlsCertPath", alias: "tls_cert_path", otherAlias: "tls_key_path" },
        { canonical: "tlsKeyPath", alias: "tls_key_path", otherAlias: "tls_cert_path" }
    ] as const) {
        for (const fixture of [
            { name: "number", value: 123 },
            { name: "object", value: { path: "/canonical.pem" } }
        ] as const) {
            const malformedCanonical = {
                ...base,
                [field.canonical]: fixture.value,
                [field.alias]: "/healthy/alias.pem",
                [field.otherAlias]: "/healthy/other-alias.pem"
            };
            const malformedCanonicalBefore = structuredClone(malformedCanonical);
            const malformedCanonicalBytes = JSON.stringify(malformedCanonical);
            assert.throws(
                () => migrateConfigPayload(malformedCanonical, "persisted"),
                new RegExp(field.canonical),
                `${field.canonical} ${fixture.name}: malformed canonical remains a boot error`
            );
            assert.deepEqual(
                malformedCanonical,
                malformedCanonicalBefore,
                `${field.canonical} ${fixture.name}: failure leaves caller input unchanged`
            );
            assert.equal(
                JSON.stringify(malformedCanonical),
                malformedCanonicalBytes,
                `${field.canonical} ${fixture.name}: rejected caller JSON bytes remain stable`
            );
        }
    }
});

test("RCS reconciliation gate spellings share the strict boolean policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the RCS reconciliation alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ];

    assert.equal(absent.rcsReconcileEnabled, false, "recovered-history reconciliation stays disabled by default");
    assert.equal(Object.hasOwn(absent, "rcs_reconcile_enabled"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ rcsReconcileEnabled: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ rcs_reconcile_enabled: value }) as Record<string, unknown>;

        assert.equal(canonicalOnly.rcsReconcileEnabled, value, `${value}: canonical gate round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "rcs_reconcile_enabled"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.rcs_reconcile_enabled, value, `${value}: alias gate round-trips exactly`);
        assert.equal(aliasOnly.rcsReconcileEnabled, false, `${value}: alias-only input is not promoted into runtime`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { rcsReconcileEnabled: true, rcs_reconcile_enabled: false }
        },
        {
            name: "alias first",
            input: { rcs_reconcile_enabled: false, rcsReconcileEnabled: true }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.rcsReconcileEnabled, true, `${fixture.name}: canonical gate stays independent`);
        assert.equal(parsed.rcs_reconcile_enabled, false, `${fixture.name}: healthy alias stays independent`);
    }

    const tombstone = parseConfig({
        rcsReconcileEnabled: true,
        rcs_reconcile_enabled: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.rcsReconcileEnabled, true, "alias deletion preserves the canonical gate");
    assert.equal(Object.hasOwn(tombstone, "rcs_reconcile_enabled"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["rcsReconcileEnabled", "rcs_reconcile_enabled"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${fixture.name} without coercion`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted RCS reconciliation alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_RCS_RECONCILE_ENABLED_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        rcsDiscoveryMinutes: 17
    } as Record<string, unknown>;
    delete base.rcsReconcileEnabled;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { rcs_reconcile_enabled: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only disabled",
            patch: { rcs_reconcile_enabled: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy canonical-first collision",
            patch: { rcsReconcileEnabled: true, rcs_reconcile_enabled: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy alias-first collision",
            patch: { rcs_reconcile_enabled: true, rcsReconcileEnabled: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { rcs_reconcile_enabled: "true" },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only number",
            patch: { rcs_reconcile_enabled: 1 },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { rcsReconcileEnabled: true, rcs_reconcile_enabled: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.rcsDiscoveryMinutes, 17, `${fixture.name}: discovery cadence survives`);
        assert.equal(migrated.rcsReconcileEnabled, fixture.expectedCanonical, `${fixture.name}: canonical gate`);
        assert.equal(
            Object.hasOwn(migrated, "rcs_reconcile_enabled"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.rcs_reconcile_enabled, fixture.expectedAlias, `${fixture.name}: alias gate`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        rcsReconcileEnabled: "true",
        rcs_reconcile_enabled: true
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /rcsReconcileEnabled/,
        "a malformed canonical gate remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("Open Find My startup alias is optional, boolean-typed, and tombstones normalize to absence", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the Open Find My startup alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected = [null, 0, 1, "false", "true", [], { enabled: true }] as const;

    assert.equal(absent.openFindmyOnStartup, false, "the canonical disabled default stays false");
    assert.equal(Object.hasOwn(absent, "open_findmy_on_startup"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const parsed = parseConfig({ open_findmy_on_startup: value }) as Record<string, unknown>;
        assert.equal(parsed.open_findmy_on_startup, value, `${value}: alias round-trips unchanged`);
        assert.equal(parsed.openFindmyOnStartup, false, `${value}: alias-only input does not change startup`);
    }

    for (const fixture of [
        {
            input: { openFindmyOnStartup: true, open_findmy_on_startup: false },
            canonical: true,
            alias: false
        },
        {
            input: { open_findmy_on_startup: true, openFindmyOnStartup: false },
            canonical: false,
            alias: true
        }
    ] as const) {
        const collision = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(collision.openFindmyOnStartup, fixture.canonical, "healthy canonical state survives");
        assert.equal(collision.open_findmy_on_startup, fixture.alias, "healthy alias collision survives");
    }

    const tombstone = parseConfig({
        openFindmyOnStartup: true,
        open_findmy_on_startup: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.openFindmyOnStartup, true, "alias deletion preserves canonical startup state");
    assert.equal(Object.hasOwn(tombstone, "open_findmy_on_startup"), false, "tombstone becomes absence");

    for (const value of rejected) {
        assert.equal(
            parseConfigSafe({ open_findmy_on_startup: value }).success,
            false,
            `${JSON.stringify(value)} is rejected by direct parsing`
        );
        assert.throws(
            () => migrateConfigPayload({ ...base, open_findmy_on_startup: value }, "fresh"),
            /open_findmy_on_startup/,
            `${JSON.stringify(value)} is rejected as a new payload rather than repaired`
        );
    }

    assert.throws(
        () =>
            migrateConfigPayload(
                { ...base, openFindmyOnStartup: "true", open_findmy_on_startup: true },
                "persisted"
            ),
        /openFindmyOnStartup/,
        "malformed canonical startup state remains a boot error"
    );
});

test("persisted Open Find My startup repair is leaf-local and preserves healthy collisions", () => {
    const canary = "PERSISTED_OPEN_FINDMY_ON_STARTUP_SCHEMA_CANARY";
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const, socketPort: 4321 };
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only true",
            patch: { open_findmy_on_startup: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only false",
            patch: { open_findmy_on_startup: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy opposing collision",
            patch: { openFindmyOnStartup: true, open_findmy_on_startup: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy reverse collision",
            patch: { open_findmy_on_startup: true, openFindmyOnStartup: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only value",
            patch: { open_findmy_on_startup: { marker: canary } },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: { openFindmyOnStartup: true, open_findmy_on_startup: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated state survives`);
        assert.equal(migrated.openFindmyOnStartup, fixture.expectedCanonical, `${fixture.name}: canonical state`);
        assert.equal(
            Object.hasOwn(migrated, "open_findmy_on_startup"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.open_findmy_on_startup, fixture.expectedAlias, `${fixture.name}: alias state`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }
});

test("persisted proxy corruption is discarded fail-closed and canonical values retire healthy aliases", () => {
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
            expected: { proxy_service: "Dynamic DNS" }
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

test("FaceTime Private API defaults off and round-trips", () => {
    assert.equal(DEFAULT_CONFIG.enableFtPrivateApi, false);
    assert.equal(parseConfig({}).enableFtPrivateApi, false);
    assert.equal(parseConfig({ enableFtPrivateApi: true }).enableFtPrivateApi, true);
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

test("auto-start toggle spellings share the strict boolean policy without changing method authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the auto-start alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ];

    assert.equal(absent.autoStart, false, "the retired toggle stays disabled by default");
    assert.equal(absent.autoStartMethod, "unset", "the current method stays off by default");
    assert.equal(Object.hasOwn(absent, "auto_start"), false, "no alias default is synthesized");

    const canonicalLegacy = parseConfig({ autoStart: true }) as Record<string, unknown>;
    assert.equal(canonicalLegacy.autoStart, true);
    assert.equal(canonicalLegacy.autoStartMethod, "login-item", "an absent method keeps the reviewed migration");

    const explicitMethod = parseConfig({ autoStart: true, autoStartMethod: "unset" }) as Record<string, unknown>;
    assert.equal(explicitMethod.autoStart, true);
    assert.equal(explicitMethod.autoStartMethod, "unset", "an explicit method remains authoritative");

    for (const value of [true, false] as const) {
        const aliasOnly = parseConfig({ auto_start: value }) as Record<string, unknown>;
        assert.equal(aliasOnly.auto_start, value, `${value}: alias round-trips exactly`);
        assert.equal(aliasOnly.autoStart, false, `${value}: alias-only input is not promoted`);
        assert.equal(aliasOnly.autoStartMethod, "unset", `${value}: alias-only input cannot choose a host method`);
    }

    for (const fixture of [
        { name: "canonical first", input: { autoStart: true, auto_start: false } },
        { name: "alias first", input: { auto_start: false, autoStart: true } }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.autoStart, true, `${fixture.name}: canonical toggle stays independent`);
        assert.equal(parsed.auto_start, false, `${fixture.name}: alias stays independent`);
        assert.equal(parsed.autoStartMethod, "login-item", `${fixture.name}: canonical migration still applies`);
    }

    const tombstone = parseConfig({ autoStart: false, auto_start: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.autoStart, false);
    assert.equal(tombstone.autoStartMethod, "unset");
    assert.equal(Object.hasOwn(tombstone, "auto_start"), false, "the own-undefined tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["autoStart", "auto_start"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(parseConfigSafe(input).success, false, `${key} rejects ${fixture.name} without coercion`);
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted auto-start alias repair is clone-first, leaf-local, and preserves method migration", () => {
    const canary = "PERSISTED_AUTO_START_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.autoStart;
    delete base.autoStartMethod;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedMethod: "unset" | "login-item";
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { auto_start: true },
            expectedCanonical: false,
            expectedMethod: "unset",
            expectedAlias: true
        },
        {
            name: "healthy canonical migration with alias collision",
            patch: { autoStart: true, auto_start: false },
            expectedCanonical: true,
            expectedMethod: "login-item",
            expectedAlias: false
        },
        {
            name: "malformed alias-only string",
            patch: { auto_start: "true" },
            expectedCanonical: false,
            expectedMethod: "unset"
        },
        {
            name: "canonical migration survives malformed alias",
            patch: { autoStart: true, auto_start: { marker: canary } },
            expectedCanonical: true,
            expectedMethod: "login-item"
        },
        {
            name: "explicit method survives malformed alias",
            patch: { autoStartMethod: "login-item", auto_start: { marker: canary } },
            expectedCanonical: false,
            expectedMethod: "login-item"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.autoStart, fixture.expectedCanonical, `${fixture.name}: canonical toggle`);
        assert.equal(migrated.autoStartMethod, fixture.expectedMethod, `${fixture.name}: host method`);
        assert.equal(
            Object.hasOwn(migrated, "auto_start"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.auto_start, fixture.expectedAlias, `${fixture.name}: exact alias`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${fixture.name}: idempotent repair`);
    }

    const malformedCanonical = { ...base, autoStart: "true", auto_start: true };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /autoStart/,
        "a malformed canonical toggle remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

test("auto-start method aliases preserve the four shipped values without gaining host authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the method alias does not bump the payload version");

    for (const value of ["unset", "login-item", "none", "launch-agent"] as const) {
        const parsed = parseConfig({ auto_start_method: value }) as Record<string, unknown>;
        assert.equal(parsed.auto_start_method, value, `${value}: legacy storage stays exact`);
        assert.equal(parsed.autoStartMethod, "unset", `${value}: alias-only storage cannot choose the host method`);
    }

    for (const fixture of [
        { name: "canonical first", input: { autoStartMethod: "login-item", auto_start_method: "none" } },
        { name: "alias first", input: { auto_start_method: "none", autoStartMethod: "login-item" } }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.autoStartMethod, "login-item", `${fixture.name}: canonical method remains independent`);
        assert.equal(parsed.auto_start_method, "none", `${fixture.name}: alias remains byte-exact`);
    }

    const oldToggle = parseConfig({ autoStart: true, auto_start_method: "launch-agent" }) as Record<string, unknown>;
    assert.equal(oldToggle.autoStartMethod, "login-item", "canonical legacy toggle migration remains authoritative");
    assert.equal(oldToggle.auto_start_method, "launch-agent", "the method alias is not consumed by migration");

    const tombstone = parseConfig({ auto_start_method: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.autoStartMethod, "unset");
    assert.equal(Object.hasOwn(tombstone, "auto_start_method"), false, "own undefined becomes true absence");

    for (const fixture of [
        { name: "unshipped string", value: "launchd" },
        { name: "boolean", value: true },
        { name: "number", value: 1 },
        { name: "null", value: null },
        { name: "array", value: ["login-item"] },
        { name: "object", value: { method: "login-item" } }
    ]) {
        assert.equal(
            parseConfigSafe({ auto_start_method: fixture.value }).success,
            false,
            `direct alias rejects ${fixture.name}`
        );
        assert.throws(
            () => migrateConfigPayload({ auto_start_method: fixture.value }, "fresh"),
            /auto_start_method/,
            `fresh alias rejects ${fixture.name} rather than repairing it`
        );
    }

    assert.equal(parseConfig({ autoStartMethod: "launch-agent" }).autoStartMethod, "login-item");
    for (const value of ["none", "launchd", true, null, { method: "login-item" }] as const) {
        assert.equal(
            parseConfig({ autoStartMethod: value } as never).autoStartMethod,
            "unset",
            `canonical ${String(value)} keeps the existing fail-safe coercion`
        );
    }
});

test("persisted malformed auto_start_method repair is clone-first, leaf-local, and idempotent", () => {
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.autoStartMethod;
    const canary = "AUTO_START_METHOD_PERSISTED_REPAIR_CANARY";

    for (const value of ["unset", "login-item", "none", "launch-agent"] as const) {
        const input = { ...base, auto_start_method: value };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;
        assert.deepEqual(input, before, `${value}: migration does not mutate its input`);
        assert.equal(migrated.auto_start_method, value, `${value}: healthy alias stays exact`);
        assert.equal(migrated.autoStartMethod, "unset", `${value}: healthy alias stays non-authoritative`);
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, `${value}: migration is idempotent`);
    }

    for (const value of ["launchd", true, 1, null, ["login-item"], { marker: canary }]) {
        const input = { ...base, auto_start_method: value };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;
        assert.deepEqual(input, before, "malformed repair does not mutate its input");
        assert.equal(Object.hasOwn(migrated, "auto_start_method"), false, "only the malformed alias is removed");
        assert.equal(migrated.autoStartMethod, "unset", "canonical default remains host authority");
        assert.equal(migrated.socketPort, 4321, "typed sibling survives");
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, "unknown sibling is isolated");
        assert.equal(JSON.stringify(migrated).includes(canary), false, "malformed private data is discarded");
        assert.deepEqual(migrateConfigPayload(migrated, "persisted"), migrated, "repair is idempotent");
    }

    const canonicalLegacy = { ...base, autoStartMethod: "launch-agent", auto_start_method: { marker: canary } };
    const canonicalLegacyBefore = structuredClone(canonicalLegacy);
    const migratedCanonical = migrateConfigPayload(canonicalLegacy, "persisted") as Record<string, unknown>;
    assert.deepEqual(canonicalLegacy, canonicalLegacyBefore, "canonical coercion leaves caller input unchanged");
    assert.equal(migratedCanonical.autoStartMethod, "login-item", "canonical legacy method still migrates");
    assert.equal(Object.hasOwn(migratedCanonical, "auto_start_method"), false, "malformed alias is local repair");
});

test("the FCM service account round-trips through the schema", () => {
    const account = { project_id: "p", client_email: "a@b.iam", private_key: "KEY" };
    const c = parseConfig({ notifications: { fcm: { enabled: true, serviceAccount: account } } });
    assert.deepEqual(c.notifications.fcm.serviceAccount, account);
});

test("server-address spellings share the exact open-string storage policy", () => {
    assert.equal(
        CURRENT_CONFIG_SCHEMA_VERSION,
        1,
        "typing the server-address alias does not bump the payload version"
    );
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const exactStrings = [
        "",
        "   ",
        "https://user:password@example.test/private?token=legacy",
        "ftp://legacy.example.test/archive",
        "not a URL",
        "control\u0000\naddress"
    ] as const;
    const rejected = [null, 0, false, ["https://example.test"], { url: "https://example.test" }] as const;

    assert.equal(absent.serverAddress, "", "the canonical unconfigured default stays empty");
    assert.equal(Object.hasOwn(absent, "server_address"), false, "no alias default is synthesized");
    for (const value of exactStrings) {
        const canonicalOnly = parseConfig({ serverAddress: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ server_address: value }) as Record<string, unknown>;
        assert.equal(canonicalOnly.serverAddress, value, `${JSON.stringify(value)}: canonical string is exact`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "server_address"),
            false,
            `${JSON.stringify(value)}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.server_address, value, `${JSON.stringify(value)}: alias string is exact`);
        assert.equal(aliasOnly.serverAddress, "", `${JSON.stringify(value)}: alias-only input is non-authoritative`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: {
                serverAddress: "https://canonical.example.test",
                server_address: "ftp://legacy.example.test/archive"
            }
        },
        {
            name: "alias first",
            input: {
                server_address: "ftp://legacy.example.test/archive",
                serverAddress: "https://canonical.example.test"
            }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(
            parsed.serverAddress,
            "https://canonical.example.test",
            `${fixture.name}: canonical authority stays independent`
        );
        assert.equal(
            parsed.server_address,
            "ftp://legacy.example.test/archive",
            `${fixture.name}: historical alias stays independent`
        );
    }

    const tombstone = parseConfig({
        serverAddress: "https://canonical.example.test",
        server_address: undefined
    }) as Record<string, unknown>;
    assert.equal(tombstone.serverAddress, "https://canonical.example.test", "alias deletion preserves canonical state");
    assert.equal(Object.hasOwn(tombstone, "server_address"), false, "the own-undefined tombstone becomes absence");

    for (const value of rejected) {
        for (const key of ["serverAddress", "server_address"] as const) {
            const input = { [key]: value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects the defined non-string ${JSON.stringify(value)}`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects the new non-string rather than applying persisted-row repair`
            );
        }
    }
});

test("persisted server-address alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_SERVER_ADDRESS_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.serverAddress;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: string;
        expectedAlias?: string;
    }> = [
        {
            name: "healthy alias-only empty string",
            patch: { server_address: "" },
            expectedCanonical: "",
            expectedAlias: ""
        },
        {
            name: "healthy alias-only whitespace",
            patch: { server_address: "   " },
            expectedCanonical: "",
            expectedAlias: "   "
        },
        {
            name: "healthy alias-only userinfo URL",
            patch: { server_address: "https://user:password@legacy.example.test/private" },
            expectedCanonical: "",
            expectedAlias: "https://user:password@legacy.example.test/private"
        },
        {
            name: "healthy alias-only FTP URL",
            patch: { server_address: "ftp://legacy.example.test/archive" },
            expectedCanonical: "",
            expectedAlias: "ftp://legacy.example.test/archive"
        },
        {
            name: "healthy alias-only control string",
            patch: { server_address: "control\u0000\naddress" },
            expectedCanonical: "",
            expectedAlias: "control\u0000\naddress"
        },
        {
            name: "healthy canonical-first collision",
            patch: {
                serverAddress: "https://canonical.example.test",
                server_address: "ftp://legacy.example.test/archive"
            },
            expectedCanonical: "https://canonical.example.test",
            expectedAlias: "ftp://legacy.example.test/archive"
        },
        {
            name: "healthy alias-first collision",
            patch: {
                server_address: "https://user:password@legacy.example.test/private",
                serverAddress: "https://other-canonical.example.test"
            },
            expectedCanonical: "https://other-canonical.example.test",
            expectedAlias: "https://user:password@legacy.example.test/private"
        },
        {
            name: "malformed alias-only object",
            patch: { server_address: { marker: canary } },
            expectedCanonical: ""
        },
        {
            name: "healthy canonical survives malformed alias",
            patch: {
                serverAddress: "https://canonical.example.test",
                server_address: { marker: canary }
            },
            expectedCanonical: "https://canonical.example.test"
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: repair does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.serverAddress, fixture.expectedCanonical, `${fixture.name}: canonical address`);
        assert.equal(
            Object.hasOwn(migrated, "server_address"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.server_address, fixture.expectedAlias, `${fixture.name}: exact historical alias`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: malformed alias is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        serverAddress: { marker: canary },
        server_address: "ftp://legacy.example.test/archive"
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /serverAddress/,
        "malformed canonical authority remains a boot error beside a healthy alias"
    );
    assert.deepEqual(
        malformedCanonical,
        malformedCanonicalBefore,
        "canonical failure leaves the caller's recovery payload unchanged"
    );
});

test("FCM encryption spellings share the strict boolean policy", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the FCM encryption alias does not bump the payload version");
    const absent = parseConfig({}) as Record<string, unknown>;
    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const rejected: Array<{ name: string; value: unknown }> = [
        { name: "zero", value: 0 },
        { name: "one", value: 1 },
        { name: "false string", value: "false" },
        { name: "true string", value: "true" },
        { name: "null", value: null },
        { name: "array", value: [true] },
        { name: "object", value: { enabled: true } }
    ];

    assert.equal(absent.encryptComs, false, "FCM payload encryption stays disabled by default");
    assert.equal(Object.hasOwn(absent, "encrypt_coms"), false, "no alias default is synthesized");
    for (const value of [true, false] as const) {
        const canonicalOnly = parseConfig({ encryptComs: value }) as Record<string, unknown>;
        const aliasOnly = parseConfig({ encrypt_coms: value }) as Record<string, unknown>;

        assert.equal(canonicalOnly.encryptComs, value, `${value}: canonical gate round-trips exactly`);
        assert.equal(
            Object.hasOwn(canonicalOnly, "encrypt_coms"),
            false,
            `${value}: canonical input does not synthesize the alias`
        );
        assert.equal(aliasOnly.encrypt_coms, value, `${value}: alias gate round-trips exactly`);
        assert.equal(aliasOnly.encryptComs, false, `${value}: alias-only input is not promoted into runtime`);
    }

    for (const fixture of [
        {
            name: "canonical first",
            input: { encryptComs: true, encrypt_coms: false }
        },
        {
            name: "alias first",
            input: { encrypt_coms: false, encryptComs: true }
        }
    ] as const) {
        const parsed = parseConfig(fixture.input) as Record<string, unknown>;
        assert.equal(parsed.encryptComs, true, `${fixture.name}: canonical gate stays independent`);
        assert.equal(parsed.encrypt_coms, false, `${fixture.name}: healthy alias stays independent`);
    }

    const tombstone = parseConfig({ encryptComs: true, encrypt_coms: undefined }) as Record<string, unknown>;
    assert.equal(tombstone.encryptComs, true, "alias deletion preserves the canonical gate");
    assert.equal(Object.hasOwn(tombstone, "encrypt_coms"), false, "tombstone becomes absence");

    for (const fixture of rejected) {
        for (const key of ["encryptComs", "encrypt_coms"] as const) {
            const input = { [key]: fixture.value };
            assert.equal(
                parseConfigSafe(input).success,
                false,
                `${key} rejects ${fixture.name} without coercion`
            );
            assert.throws(
                () => migrateConfigPayload({ ...base, ...input }, "fresh"),
                new RegExp(key),
                `${key} rejects ${fixture.name} as a fresh payload rather than repairing it`
            );
        }
    }
});

test("persisted FCM encryption alias repair is clone-first, leaf-local, and idempotent", () => {
    const canary = "PERSISTED_ENCRYPT_COMS_SCHEMA_CANARY";
    const base = {
        ...DEFAULT_CONFIG,
        setupState: "complete" as const,
        socketPort: 4321,
        unrelated_passthrough: { remains: "exact" }
    } as Record<string, unknown>;
    delete base.encryptComs;
    const fixtures: Array<{
        name: string;
        patch: Record<string, unknown>;
        expectedCanonical: boolean;
        expectedAlias?: boolean;
    }> = [
        {
            name: "healthy alias-only enabled",
            patch: { encrypt_coms: true },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "healthy alias-only disabled",
            patch: { encrypt_coms: false },
            expectedCanonical: false,
            expectedAlias: false
        },
        {
            name: "healthy canonical-first collision",
            patch: { encryptComs: true, encrypt_coms: false },
            expectedCanonical: true,
            expectedAlias: false
        },
        {
            name: "healthy alias-first collision",
            patch: { encrypt_coms: true, encryptComs: false },
            expectedCanonical: false,
            expectedAlias: true
        },
        {
            name: "malformed alias-only string",
            patch: { encrypt_coms: "true" },
            expectedCanonical: false
        },
        {
            name: "malformed alias-only number",
            patch: { encrypt_coms: 1 },
            expectedCanonical: false
        },
        {
            name: "healthy canonical survives malformed alias object",
            patch: { encryptComs: true, encrypt_coms: { marker: canary } },
            expectedCanonical: true
        }
    ];

    for (const fixture of fixtures) {
        const input = { ...base, ...fixture.patch };
        const before = structuredClone(input);
        const migrated = migrateConfigPayload(input, "persisted") as Record<string, unknown>;

        assert.deepEqual(input, before, `${fixture.name}: migration does not mutate its input`);
        assert.equal(migrated.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
        assert.equal(migrated.setupState, "complete", `${fixture.name}: setup state survives`);
        assert.equal(migrated.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
        assert.equal(Object.hasOwn(migrated, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
        assert.equal(migrated.encryptComs, fixture.expectedCanonical, `${fixture.name}: canonical gate`);
        assert.equal(
            Object.hasOwn(migrated, "encrypt_coms"),
            fixture.expectedAlias !== undefined,
            `${fixture.name}: alias presence`
        );
        if (fixture.expectedAlias !== undefined) {
            assert.equal(migrated.encrypt_coms, fixture.expectedAlias, `${fixture.name}: alias gate`);
        }
        assert.equal(JSON.stringify(migrated).includes(canary), false, `${fixture.name}: poison is discarded`);
        assert.deepEqual(
            migrateConfigPayload(migrated, "persisted"),
            migrated,
            `${fixture.name}: repair is idempotent`
        );
    }

    const malformedCanonical = {
        ...base,
        encryptComs: "true",
        encrypt_coms: true
    };
    const malformedCanonicalBefore = structuredClone(malformedCanonical);
    assert.throws(
        () => migrateConfigPayload(malformedCanonical, "persisted"),
        /encryptComs/,
        "a malformed canonical gate remains a boot error beside a healthy alias"
    );
    assert.deepEqual(malformedCanonical, malformedCanonicalBefore, "canonical failure leaves caller input unchanged");
});

const productIndependentAliasFixtures: ReadonlyArray<{
    label: string;
    canonicalKey: "tlsDomain" | "rcsEnabled" | "rcsPingMinutes";
    aliasKey: "tls_domain" | "rcs_enabled" | "rcs_ping_minutes";
    canonicalDefault: string | boolean | number;
    canonicalValue: string | boolean | number;
    aliasValue: string | boolean | number;
    malformedValues: readonly unknown[];
}> = [
    {
        label: "TLS domain",
        canonicalKey: "tlsDomain",
        aliasKey: "tls_domain",
        canonicalDefault: "",
        canonicalValue: "canonical.example.test",
        aliasValue: "  Legacy.Example.TEST\n",
        malformedValues: [false, { domain: "legacy.example.test" }]
    },
    {
        label: "RCS enablement",
        canonicalKey: "rcsEnabled",
        aliasKey: "rcs_enabled",
        canonicalDefault: false,
        canonicalValue: true,
        aliasValue: false,
        malformedValues: ["true", 1]
    },
    {
        label: "RCS ping cadence",
        canonicalKey: "rcsPingMinutes",
        aliasKey: "rcs_ping_minutes",
        canonicalDefault: 20,
        canonicalValue: 30,
        aliasValue: 120,
        malformedValues: [0, 240, 1.5, "20"]
    }
];

test("ARCH-04 product-independent aliases share strict storage typing without gaining canonical authority", () => {
    assert.equal(CURRENT_CONFIG_SCHEMA_VERSION, 1, "typing the final ordinary aliases does not bump the schema");

    for (const fixture of productIndependentAliasFixtures) {
        const absent = parseConfig({}) as Record<string, unknown>;
        assert.equal(absent[fixture.canonicalKey], fixture.canonicalDefault, `${fixture.label}: canonical default`);
        assert.equal(Object.hasOwn(absent, fixture.aliasKey), false, `${fixture.label}: no alias default is synthesized`);

        const canonicalOnly = parseConfig({ [fixture.canonicalKey]: fixture.canonicalValue }) as Record<
            string,
            unknown
        >;
        assert.equal(canonicalOnly[fixture.canonicalKey], fixture.canonicalValue, `${fixture.label}: canonical value`);
        assert.equal(
            Object.hasOwn(canonicalOnly, fixture.aliasKey),
            false,
            `${fixture.label}: canonical input does not synthesize an alias`
        );

        const aliasOnly = parseConfig({ [fixture.aliasKey]: fixture.aliasValue }) as Record<string, unknown>;
        assert.equal(aliasOnly[fixture.aliasKey], fixture.aliasValue, `${fixture.label}: alias stays exact`);
        assert.equal(
            aliasOnly[fixture.canonicalKey],
            fixture.canonicalDefault,
            `${fixture.label}: alias-only input cannot become runtime authority`
        );

        for (const input of [
            { [fixture.canonicalKey]: fixture.canonicalValue, [fixture.aliasKey]: fixture.aliasValue },
            { [fixture.aliasKey]: fixture.aliasValue, [fixture.canonicalKey]: fixture.canonicalValue }
        ]) {
            const collision = parseConfig(input) as Record<string, unknown>;
            assert.equal(
                collision[fixture.canonicalKey],
                fixture.canonicalValue,
                `${fixture.label}: canonical collision leaf remains independent`
            );
            assert.equal(
                collision[fixture.aliasKey],
                fixture.aliasValue,
                `${fixture.label}: alias collision leaf remains independent`
            );
        }

        const tombstone = parseConfig({
            [fixture.canonicalKey]: fixture.canonicalValue,
            [fixture.aliasKey]: undefined
        }) as Record<string, unknown>;
        assert.equal(tombstone[fixture.canonicalKey], fixture.canonicalValue, `${fixture.label}: canonical survives`);
        assert.equal(
            Object.hasOwn(tombstone, fixture.aliasKey),
            false,
            `${fixture.label}: an undefined alias tombstone becomes absence`
        );

        for (const malformed of fixture.malformedValues) {
            for (const key of [fixture.canonicalKey, fixture.aliasKey]) {
                assert.equal(
                    parseConfigSafe({ [key]: malformed }).success,
                    false,
                    `${fixture.label}: ${key} rejects ${JSON.stringify(malformed)}`
                );
            }
        }
    }
});

test("ARCH-04 product-independent alias repair is clone-first, leaf-local, and idempotent", () => {
    for (const fixture of productIndependentAliasFixtures) {
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321,
            unrelated_passthrough: { remains: "exact" }
        } as Record<string, unknown>;
        delete base[fixture.canonicalKey];

        const healthyInput = { ...base, [fixture.aliasKey]: fixture.aliasValue };
        const healthyBefore = structuredClone(healthyInput);
        const healthy = migrateConfigPayload(healthyInput, "persisted") as Record<string, unknown>;
        assert.deepEqual(healthyInput, healthyBefore, `${fixture.label}: healthy load does not mutate input`);
        assert.equal(healthy[fixture.canonicalKey], fixture.canonicalDefault, `${fixture.label}: default authority`);
        assert.equal(healthy[fixture.aliasKey], fixture.aliasValue, `${fixture.label}: healthy alias survives exactly`);
        assert.deepEqual(
            migrateConfigPayload(healthy, "persisted"),
            healthy,
            `${fixture.label}: healthy migration is idempotent`
        );

        for (const malformed of fixture.malformedValues) {
            const malformedInput = { ...base, [fixture.aliasKey]: malformed };
            const malformedBefore = structuredClone(malformedInput);
            const repaired = migrateConfigPayload(malformedInput, "persisted") as Record<string, unknown>;
            assert.deepEqual(malformedInput, malformedBefore, `${fixture.label}: repair does not mutate input`);
            assert.equal(repaired[fixture.canonicalKey], fixture.canonicalDefault, `${fixture.label}: default restored`);
            assert.equal(
                Object.hasOwn(repaired, fixture.aliasKey),
                false,
                `${fixture.label}: malformed persisted alias is removed locally`
            );
            assert.equal(repaired.socketPort, 4321, `${fixture.label}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.label}: unknown is isolated`);
            assert.deepEqual(
                migrateConfigPayload(repaired, "persisted"),
                repaired,
                `${fixture.label}: repaired payload is idempotent`
            );
        }

        const malformedCanonical = {
            ...base,
            [fixture.canonicalKey]: fixture.malformedValues[0],
            [fixture.aliasKey]: fixture.aliasValue
        };
        const malformedCanonicalBefore = structuredClone(malformedCanonical);
        assert.throws(
            () => migrateConfigPayload(malformedCanonical, "persisted"),
            new RegExp(fixture.canonicalKey),
            `${fixture.label}: malformed canonical authority remains fatal beside a healthy alias`
        );
        assert.deepEqual(
            malformedCanonical,
            malformedCanonicalBefore,
            `${fixture.label}: canonical failure leaves the recovery payload unchanged`
        );
    }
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
        assert.notEqual(migrated.tunnel_provider, "zrok", `${fixture.name}: provider alias cannot re-enable Zrok`);
        assert.equal(migrated.enableZrok, false, `${fixture.name}: canonical admission is disabled`);
        assert.equal(migrated.enable_zrok, false, `${fixture.name}: legacy admission is disabled`);
        assert.equal(migrated.proxyService, null, `${fixture.name}: Zrok dashboard selection is cleared`);
        assert.notEqual(migrated.proxy_service, "Zrok", `${fixture.name}: dashboard alias cannot restore Zrok`);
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
    assert.notEqual(migrated.tunnel_provider, "zrok", "the stale Zrok provider alias is neutralized");
    assert.equal(migrated.proxyService, "lan-url", "explicit canonical LAN proxy selection remains authoritative");
    assert.notEqual(migrated.proxy_service, "Zrok", "the stale Zrok proxy alias is neutralized");
    assert.equal(migrated.enableZrok, false, "canonical Zrok admission is disabled");
    assert.equal(migrated.enable_zrok, false, "legacy Zrok admission is disabled");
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
        assert.equal(parseConfig({ rcs_ping_minutes: value }).rcs_ping_minutes, value, `${value}: alias boundary`);
    }

    for (const key of ["rcsPingMinutes", "rcs_ping_minutes"] as const) {
        assert.equal(parseConfigSafe({ [key]: 240 }).success, false, `${key}: direct 240 is rejected`);
        assert.throws(
            () => migrateConfigPayload({ ...DEFAULT_CONFIG, [key]: 240 }, "fresh"),
            new RegExp(key),
            `${key}: fresh 240 is rejected rather than repaired`
        );
    }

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

test("a persisted load drops any malformed optional field, except the two Zrok enablement spellings", () => {
    // Optional fields are the accepted config keys that the fully defaulted config leaves unset.
    const optionalKeys = ACCEPTED_CONFIG_PATCH_KEYS.filter(key => !Object.hasOwn(DEFAULT_CONFIG, key));
    assert.equal(optionalKeys.length, 58, "the schema's optional fields; update this count when adding one");

    const base = { ...DEFAULT_CONFIG, setupState: "complete" as const };
    const expected = migrateConfigPayload(base, "persisted");
    for (const key of optionalKeys) {
        const input = { ...base, [key]: { malformed: true } };
        if (key === "enableZrok" || key === "enable_zrok") {
            // Both spellings still feed composeZrok's on/off decision (enableZrok ?? enable_zrok), so a
            // bad stored value stops the load instead of being dropped.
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

import { CONFIG_CANONICAL_KEY_MAP } from "@bluebubbles/admin-contract";
import { describe, expect, it } from "vitest";
import {
    configItems,
    isConfigKey,
    isConfigValue,
    parseLegacyConfigSnapshot,
    parseLegacyConfigUpdate,
    summarizeQuarantinedConfigKeys
} from "./configContract";

const validConfigSnapshot = () => ({
    configSchemaVersion: 1,
    setupState: "complete",
    socketPort: 1234,
    serverAddress: "",
    autoCaffeinate: false,
    enablePrivateApi: false,
    tunnelProvider: "none",
    tlsEnabled: false,
    rcsEnabled: false,
    messageBackupEnabled: false,
    tutorialIsDone: true,
    notifications: {
        defaultProvider: "fcm",
        fcm: { enabled: true },
        webpush: { enabled: false }
    }
});

// Every reviewed canonical field with the snake_case alias the shared contract still lists for it.
const canonicalConfigFields = [
    ["configSchemaVersion", "config_schema_version", 1],
    ["setupState", "setup_state", "complete"],
    ["passwordConfigured", "password_configured", true],
    ["socketPort", "socket_port", 4321],
    ["serverAddress", "server_address", "https://example.test"],
    ["autoCaffeinate", "auto_caffeinate", true],
    ["autoStart", "auto_start", true],
    ["autoStartMethod", "auto_start_method", "login-item"],
    ["enablePrivateApi", "enable_private_api", true],
    ["enableFtPrivateApi", "enable_ft_private_api", false],
    ["encryptComs", "encrypt_coms", true],
    ["tunnelProvider", "tunnel_provider", "lan"],
    ["cloudflareDdnsEnabled", "cloudflare_ddns_enabled", true],
    ["cloudflareDdnsRecord", "cloudflare_ddns_record", "bb.example.test"],
    ["cloudflareDdnsZone", "cloudflare_ddns_zone", "example.test"],
    ["cloudflareDdnsProxied", "cloudflare_ddns_proxied", false],
    ["cloudflareDdnsIntervalSeconds", "cloudflare_ddns_interval_seconds", 300],
    ["tlsEnabled", "tls_enabled", true],
    ["tlsPort", "tls_port", 1235],
    ["tlsMode", "tls_mode", "custom"],
    ["tlsCertPath", "tls_cert_path", "/safe/cert.pem"],
    ["tlsKeyPath", "tls_key_path", "/safe/key.pem"],
    ["tlsDomain", "tls_domain", "bb.example.test"],
    ["acmeEmail", "acme_email", "owner@example.test"],
    ["acmeStaging", "acme_staging", false],
    ["rcsEnabled", "rcs_enabled", true],
    ["rcsPingMinutes", "rcs_ping_minutes", 15],
    ["rcsReconcileEnabled", "rcs_reconcile_enabled", true],
    ["imessageRestoredFeaturesEnabled", "imessage_restored_features_enabled", true],
    ["rcsDiscoveryMinutes", "rcs_discovery_minutes", 30],
    ["openFindmyOnStartup", "open_findmy_on_startup", true],
    ["messageBackupEnabled", "message_backup_enabled", true],
    ["messageBackupDestinationType", "message_backup_destination_type", "folder"],
    ["messageBackupFolderPath", "message_backup_folder_path", "/safe/backups"],
    ["messageBackupSmbUrl", "message_backup_smb_url", "smb://host/share"],
    ["messageBackupSmbUsername", "message_backup_smb_username", "backup-user"],
    ["messageBackupInterval", "message_backup_interval", "daily"],
    ["messageBackupRetainSnapshots", "message_backup_retain_snapshots", 7],
    ["persistLogs", "persist_logs", true],
    ["errorLogIngestionEnabled", "error_log_ingestion_enabled", true],
    ["exposeAppleScreening", "expose_apple_screening", true],
    ["tutorialIsDone", "tutorial_is_done", true],
    ["proxyService", "proxy_service", "lan-url"],
    ["startMinimized", "start_minimized", true],
    ["startViaTerminal", "start_via_terminal", false],
    ["useCustomCertificate", "use_custom_certificate", true],
    ["facetimeCalling", "facetime_calling", true],
    ["hideDockIcon", "hide_dock_icon", false]
] as const;

const canonicalConfigSnapshot = () => ({
    ...Object.fromEntries(canonicalConfigFields.map(field => [field[0], field[2]])),
    notifications: {
        defaultProvider: "fcm",
        fcm: { enabled: true, oauthClientId: "public-client-id" },
        webpush: { enabled: false, vapidPublicKey: "public-vapid-key" }
    }
});

/** A different value of the same type, as an old stored alias next to its canonical field would hold. */
const staleAliasValue = (value: string | number | boolean): string | number | boolean => {
    if (typeof value === "boolean") return !value;
    if (typeof value === "number") return value + 1;
    return `${value}-stale-alias`;
};

describe("dashboard config boundary", () => {
    it("accepts the reviewed snapshot and produces non-persisting bootstrap items", () => {
        const parsed = parseLegacyConfigSnapshot(validConfigSnapshot());

        expect(parsed.values).toEqual(validConfigSnapshot());
        expect(parsed.values.tutorialIsDone).toBe(true);
        expect(parsed.quarantinedKeys).toEqual([]);
        expect(configItems(parsed.values).every(item => item.saveToDb === false)).toBe(true);
    });

    it("keeps every reviewed first-class response field under its canonical name", () => {
        const snapshot = canonicalConfigSnapshot();
        const parsed = parseLegacyConfigSnapshot(snapshot);

        expect(parsed.values).toEqual(snapshot);
        expect(parsed.quarantinedKeys).toEqual([]);
        for (const [canonicalKey, alias] of canonicalConfigFields) {
            expect(isConfigKey(canonicalKey)).toBe(true);
            expect(isConfigKey(alias)).toBe(false);
        }
    });

    // ROUND7-STEP-C: the next three tests pin the snake_case tolerance. Step C removes the aliases
    // from the contract; then delete these tests together with the tolerance in configContract.ts.
    it("ignores the computed tutorial_is_done alias the daemon still sends on every read", () => {
        for (const snapshot of [
            { tutorial_is_done: false, ...validConfigSnapshot() },
            { ...validConfigSnapshot(), tutorial_is_done: false }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot)).toEqual({ values: validConfigSnapshot(), quarantinedKeys: [] });
        }
        expect(parseLegacyConfigUpdate({ tutorialIsDone: true, tutorial_is_done: true })).toEqual({
            values: { tutorialIsDone: true },
            quarantinedKeys: []
        });
    });

    it("silently drops every snake_case alias the shared contract still lists, valid or not", () => {
        const aliases = Object.values(CONFIG_CANONICAL_KEY_MAP).filter(alias => alias !== "notifications");

        expect(new Set(aliases)).toEqual(new Set(canonicalConfigFields.map(field => field[1])));
        for (const [, alias, value] of canonicalConfigFields) {
            for (const aliasValue of [value, staleAliasValue(value), null, ["value"], { reflected: "ALIAS_CANARY" }]) {
                expect(parseLegacyConfigUpdate({ [alias]: aliasValue })).toEqual({ values: {}, quarantinedKeys: [] });
            }
        }
    });

    it("lets every canonical field win over a stored alias independent of property order", () => {
        for (const [canonicalKey, alias, value] of canonicalConfigFields) {
            const staleValue = staleAliasValue(value);
            for (const update of [
                { [alias]: staleValue, [canonicalKey]: value },
                { [canonicalKey]: value, [alias]: staleValue }
            ]) {
                expect(parseLegacyConfigUpdate(update)).toEqual({ values: { [canonicalKey]: value }, quarantinedKeys: [] });
            }
        }

        const staleAliases = Object.fromEntries(
            canonicalConfigFields.map(([, alias, value]) => [alias, staleAliasValue(value)])
        );
        for (const snapshot of [
            { ...staleAliases, ...canonicalConfigSnapshot() },
            { ...canonicalConfigSnapshot(), ...staleAliases }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot)).toEqual({ values: canonicalConfigSnapshot(), quarantinedKeys: [] });
        }
    });

    it("never lets a valid alias stand in for a malformed or missing canonical field", () => {
        for (const update of [
            { hide_dock_icon: false, hideDockIcon: null },
            { hideDockIcon: "true", hide_dock_icon: true },
            { proxy_service: "legacy", proxyService: { value: "canonical" } }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(/The server returned an invalid value for (hideDockIcon|proxyService)/);
        }
        expect(parseLegacyConfigUpdate({ proxy_service: "lan-url", start_minimized: true }).values).toEqual({});
    });

    it("accepts only the effective RCS ping range", () => {
        for (const minutes of [1, 239]) {
            expect(parseLegacyConfigUpdate({ rcsPingMinutes: minutes }).values).toEqual({ rcsPingMinutes: minutes });
        }
        for (const minutes of [0, 240, 1.5, Number.MAX_SAFE_INTEGER]) {
            expect(() => parseLegacyConfigUpdate({ rcsPingMinutes: minutes })).toThrow(
                "The server returned an invalid value for rcsPingMinutes"
            );
        }

        expect(isConfigValue("rcsPingMinutes", 1)).toBe(true);
        expect(isConfigValue("rcsPingMinutes", 239)).toBe(true);
        expect(isConfigValue("rcsPingMinutes", 0)).toBe(false);
        expect(isConfigValue("rcsPingMinutes", 240)).toBe(false);
        expect(isConfigValue("rcsPingMinutes", 1.5)).toBe(false);
        expect(isConfigValue("rcsPingMinutes", Number.MAX_SAFE_INTEGER)).toBe(false);
    });

    it("shows a null proxy selection as no selection and stays idempotent for confirmations", () => {
        const confirmed = parseLegacyConfigUpdate({ proxyService: null }).values;

        expect(confirmed).toEqual({ proxyService: "" });
        expect(parseLegacyConfigUpdate(confirmed).values).toEqual(confirmed);
        expect(parseLegacyConfigUpdate({ proxyService: "Zrok" }).values).toEqual({ proxyService: "Zrok" });
        expect(isConfigValue("proxyService", null)).toBe(false);
        expect(isConfigValue("proxyService", "")).toBe(true);
    });

    it.each([
        ["autoStartMethod", "launch-agent"],
        ["autoStartMethod", "none"],
        ["autoStartMethod", "launchd"],
        ["tunnelProvider", "cloudflare"],
        ["tunnelProvider", "ngrok"]
    ] as const)("rejects unreviewed or removed %s value %s", (key, value) => {
        expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
            `The server returned an invalid value for ${key}`
        );
    });

    it("keeps exact canonical values without normalizing them", () => {
        const unsafeDiscoveryInteger = Number.MAX_SAFE_INTEGER + 1;
        expect(Number.isSafeInteger(unsafeDiscoveryInteger)).toBe(false);
        const exactValues = [
            [
                "serverAddress",
                [
                    "",
                    "http://192.168.50.12:1234",
                    "https://MiXeD.Example.TEST:8443/a/../b?kept=yes#fragment",
                    "not normalized or URL-validated / here",
                    `  https://${"x".repeat(5_000)}.example.test  `
                ]
            ],
            [
                "cloudflareDdnsZone",
                ["", "  MiXeD.Example.TEST.  ", "not normalized or domain-validated / here", "z".repeat(5_000)]
            ],
            ["encryptComs", [false, true]],
            ["rcsDiscoveryMinutes", [1, 5, unsafeDiscoveryInteger, Number.MAX_VALUE]],
            ["rcsReconcileEnabled", [false, true]],
            ["messageBackupEnabled", [false, true]],
            ["messageBackupDestinationType", ["folder", "smb"]],
            [
                "messageBackupFolderPath",
                ["", "  /Volumes/My Backups/../Archive  ", String.raw`\\server\share`, "/Users/owner/quoted\"\\folder"]
            ],
            ["messageBackupSmbUrl", ["", "smb://nas/Backups", "//nas/Backup Folder/", String.raw`\\nas\share`]],
            ["messageBackupRetainSnapshots", [1, 11]],
            ["hideDockIcon", [false, true]],
            ["startMinimized", [false, true]],
            ["startViaTerminal", [false, true]],
            ["facetimeCalling", [false, true]]
        ] as const;

        for (const [key, values] of exactValues) {
            for (const value of values) {
                const parsed = parseLegacyConfigUpdate({ [key]: value });
                expect(parsed).toEqual({ values: { [key]: value }, quarantinedKeys: [] });
                expect(isConfigValue(key, value)).toBe(true);
                expect(configItems(parsed.values)).toEqual([{ name: key, value, saveToDb: false }]);
            }
        }
    });

    it.each([
        ["serverAddress", [null, 0, false, ["https://example.test"], { url: "https://example.test" }]],
        ["cloudflareDdnsZone", [undefined, null, 0, false, ["example.test"], { zone: "example.test" }]],
        ["encryptComs", [undefined, null, 0, 1, "true", [true], { enabled: true }]],
        [
            "rcsDiscoveryMinutes",
            [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null, false, [5], { minutes: 5 }]
        ],
        ["rcsReconcileEnabled", [undefined, null, 0, 1, "true", [true], { enabled: true }]],
        ["messageBackupEnabled", [undefined, null, 0, 1, "true", [true], { enabled: true }]],
        ["messageBackupDestinationType", ["", "ftp", "SMB", 0, false, null, ["smb"], { destination: "smb" }]],
        ["messageBackupFolderPath", [undefined, null, 0, false, ["/Volumes/Backups"], { path: "/Volumes/Backups" }]],
        ["messageBackupSmbUrl", [undefined, null, 0, false, ["smb://nas/backup"], { url: "smb://nas/backup" }]],
        ["messageBackupRetainSnapshots", [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null]],
        ["hideDockIcon", ["true", 1, null]],
        ["startMinimized", ["true", 1, null]],
        ["startViaTerminal", ["true", 1, null]],
        ["facetimeCalling", ["true", 1, null]],
        ["proxyService", [0, false, ["legacy"], { value: "canonical" }]]
    ] as const)("rejects a malformed %s", (key, values) => {
        for (const value of values) {
            expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                `The server returned an invalid value for ${key}`
            );
        }
    });

    it("quarantines unknown legacy fields instead of circulating them", () => {
        const parsed = parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            removed_plugin_setting: "stale",
            another_unknown: true
        });

        expect(parsed.quarantinedKeys).toEqual(["another_unknown", "removed_plugin_setting"]);
        expect("removed_plugin_setting" in parsed.values).toBe(false);
    });

    it("quarantines retired runtime identity, Zrok and Auto Lock fields like any other unknown field", () => {
        // No shipped daemon returns these any more, so they get no special read path.
        const retired = {
            computerId: "Studio-Mac",
            computer_id: "Studio-Mac",
            detectedImessage: "owner@example.test",
            detected_imessage: "owner@example.test",
            zrokReserveTunnel: true,
            zrok_reserve_tunnel: false,
            zrokReservedName: "canonical-reservation",
            zrok_reserved_name: { reflected: "ZROK_RETIRED_CANARY" },
            autoLockMac: true,
            auto_lock_mac: false
        };
        const snapshot = parseLegacyConfigSnapshot({ ...validConfigSnapshot(), ...retired });
        const update = parseLegacyConfigUpdate(retired);

        expect(snapshot.values).toEqual(validConfigSnapshot());
        expect(snapshot.quarantinedKeys).toEqual(Object.keys(retired).sort());
        expect(update).toEqual({ values: {}, quarantinedKeys: Object.keys(retired).sort() });
        for (const key of Object.keys(retired)) expect(isConfigKey(key)).toBe(false);
    });

    it.each([
        ["password", "password"],
        ["cloudflareDdnsApiToken", "cloudflareDdnsApiToken"],
        ["messageBackupSmbPassword", "messageBackupSmbPassword"],
        // ROUND7-STEP-C: the snake_case secret spellings the contract still lists.
        ["cloudflare_ddns_api_token", "cloudflareDdnsApiToken"],
        ["message_backup_smb_password", "messageBackupSmbPassword"]
    ] as const)("rejects returned write-only secret %s", (secretKey, dashboardKey) => {
        const error = new RegExp(`forbidden configuration field ${dashboardKey}$`);
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            [secretKey]: "must-not-enter-renderer-state"
        })).toThrow(error);
        expect(() => parseLegacyConfigUpdate({ [secretKey]: "must-not-enter-renderer-state" })).toThrow(error);
        expect(isConfigKey(dashboardKey)).toBe(true);
    });

    it("rejects malformed known fields and incomplete snapshots", () => {
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            tutorialIsDone: "yes"
        })).toThrow(/invalid value for tutorialIsDone/);
        expect(() => parseLegacyConfigSnapshot({
            configSchemaVersion: 1,
            setupState: "complete",
            tutorialIsDone: false
        }))
            .toThrow(/missing socketPort/);
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            notifications: {
                defaultProvider: "fcm",
                fcm: { enabled: true, unexpected: true },
                webpush: { enabled: false }
            }
        })).toThrow(/invalid value for notifications/);
    });

    it("does not let a snapshot of aliases alone pass for the required canonical core", () => {
        const aliasOnlySnapshot = {
            config_schema_version: 1,
            setup_state: "complete",
            socket_port: 1234,
            server_address: "",
            auto_caffeinate: false,
            enable_private_api: false,
            tunnel_provider: "none",
            tls_enabled: false,
            rcs_enabled: false,
            message_backup_enabled: false,
            tutorial_is_done: true,
            notifications: validConfigSnapshot().notifications
        };

        expect(() => parseLegacyConfigSnapshot(aliasOnlySnapshot)).toThrow(
            "The server configuration is missing configSchemaVersion, setupState, socketPort, serverAddress, " +
                "autoCaffeinate, enablePrivateApi, tunnelProvider, tlsEnabled, rcsEnabled, messageBackupEnabled"
        );
    });

    it("accepts a new-install snapshot without tutorial state when authoritative setup metadata is present", () => {
        const newInstallSnapshot = {
            ...validConfigSnapshot(),
            setupState: "required"
        };
        Reflect.deleteProperty(newInstallSnapshot, "tutorialIsDone");

        const parsed = parseLegacyConfigSnapshot(newInstallSnapshot);

        expect(parsed.values.configSchemaVersion).toBe(1);
        expect(parsed.values.setupState).toBe("required");
        expect(parsed.values.tutorialIsDone).toBeUndefined();
    });

    it.each([
        ["configSchemaVersion", "config_schema_version", 1],
        ["setupState", "setup_state", "complete"]
    ] as const)(
        "rejects a complete-looking snapshot missing %s instead of treating it as onboarding",
        (key, alias, aliasValue) => {
            const incompleteSnapshot: Record<string, unknown> = validConfigSnapshot();
            Reflect.deleteProperty(incompleteSnapshot, "tutorialIsDone");
            Reflect.deleteProperty(incompleteSnapshot, key);

            expect(() => parseLegacyConfigSnapshot(incompleteSnapshot)).toThrow(`missing ${key}`);
            // An alias cannot stand in for the missing canonical field.
            expect(() => parseLegacyConfigSnapshot({ ...incompleteSnapshot, [alias]: aliasValue })).toThrow(
                `missing ${key}`
            );
        }
    );

    it("validates partial authoritative updates without requiring a full snapshot", () => {
        expect(parseLegacyConfigUpdate({ configSchemaVersion: 1, setupState: "complete" }).values)
            .toEqual({ configSchemaVersion: 1, setupState: "complete" });
        expect(() => parseLegacyConfigUpdate({ configSchemaVersion: 2 })).toThrow(/configSchemaVersion/);
        expect(() => parseLegacyConfigUpdate({ setupState: "done" })).toThrow(/setupState/);
        expect(parseLegacyConfigUpdate({ socketPort: 4321 }).values).toEqual({ socketPort: 4321 });
        expect(() => parseLegacyConfigUpdate({ socketPort: 70_000 })).toThrow(/socketPort/);
        expect(isConfigKey("socketPort")).toBe(true);
        expect(isConfigKey("arbitrary_plugin_key")).toBe(false);
        expect(isConfigValue("tlsMode", "custom")).toBe(true);
        expect(isConfigValue("tlsMode", "invalid")).toBe(false);
    });

    it("reports only the unknown-field count so corrupt names cannot enter the UI", () => {
        const hostileName = `bad\nfield-${"x".repeat(10_000)}`;
        const diagnostic = summarizeQuarantinedConfigKeys([hostileName, "another"]);

        expect(diagnostic).toBe("Ignored 2 unsupported saved configuration fields");
        expect(diagnostic).not.toContain(hostileName);
    });
});

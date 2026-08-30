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
    notifications: {
        defaultProvider: "fcm",
        fcm: { enabled: true },
        webpush: { enabled: false }
    }
});

const canonicalConfigFields = [
    ["configSchemaVersion", "config_schema_version", 1],
    ["setupState", "setup_state", "complete"],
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
    ["tutorialIsDone", "tutorial_is_done", true],
    ["proxyService", "proxy_service", "lan-url"],
    ["autoLockMac", "auto_lock_mac", true],
    ["startMinimized", "start_minimized", true],
    ["startViaTerminal", "start_via_terminal", false],
    ["useCustomCertificate", "use_custom_certificate", true],
    ["facetimeCalling", "facetime_calling", true],
    ["hideDockIcon", "hide_dock_icon", false]
] as const;

const retiredRuntimeIdentityConfig = {
    computerId: "Studio-Mac",
    computer_id: "Studio-Mac",
    detectedImessage: "owner@example.test",
    detected_imessage: "owner@example.test"
};

const retiredZrokConfig = {
    zrokReserveTunnel: true,
    zrok_reserve_tunnel: false,
    zrokReservedName: "canonical-reservation",
    zrok_reserved_name: "alias-reservation"
};

const canonicalConfigSnapshot = () => ({
    ...Object.fromEntries(canonicalConfigFields.map(field => [field[0], field[2]])),
    notifications: {
        defaultProvider: "fcm",
        fcm: { enabled: true, oauthClientId: "public-client-id" },
        webpush: { enabled: false, vapidPublicKey: "public-vapid-key" }
    }
});

describe("legacy UI config boundary", () => {
    it("accepts the reviewed snapshot and produces non-persisting bootstrap items", () => {
        const parsed = parseLegacyConfigSnapshot(validConfigSnapshot());

        expect(parsed.values.tutorial_is_done).toBe(true);
        expect(parsed.quarantinedKeys).toEqual([]);
        expect(configItems(parsed.values).every(item => item.saveToDb === false)).toBe(true);
    });

    it("normalizes every reviewed first-class response field into dashboard state", () => {
        const snapshot = canonicalConfigSnapshot();
        const parsed = parseLegacyConfigSnapshot(snapshot);
        const expected = Object.fromEntries(
            canonicalConfigFields.map(field => [field[1], field[2]])
        );

        expect(parsed.values).toEqual({ ...expected, notifications: snapshot.notifications });
        expect(parsed.quarantinedKeys).toEqual([]);
    });

    it("accepts only the effective RCS ping range from canonical and alias responses", () => {
        for (const key of ["rcsPingMinutes", "rcs_ping_minutes"] as const) {
            for (const minutes of [1, 239]) {
                expect(parseLegacyConfigUpdate({ [key]: minutes }).values).toEqual({
                    rcs_ping_minutes: minutes
                });
            }

            for (const minutes of [0, 240, 1.5, Number.MAX_SAFE_INTEGER]) {
                expect(() => parseLegacyConfigUpdate({ [key]: minutes })).toThrow(
                    "The server returned an invalid value for rcs_ping_minutes"
                );
            }
        }

        expect(isConfigValue("rcs_ping_minutes", 1)).toBe(true);
        expect(isConfigValue("rcs_ping_minutes", 239)).toBe(true);
        expect(isConfigValue("rcs_ping_minutes", 0)).toBe(false);
        expect(isConfigValue("rcs_ping_minutes", 240)).toBe(false);
        expect(isConfigValue("rcs_ping_minutes", 1.5)).toBe(false);
        expect(isConfigValue("rcs_ping_minutes", Number.MAX_SAFE_INTEGER)).toBe(false);
    });

    it("keeps historical precedence except for an authoritative canonical proxy in either property order", () => {
        const canonical = {
            ...canonicalConfigSnapshot(),
            autoStartMethod: "unset",
            enablePrivateApi: false,
            enableFtPrivateApi: false,
            tunnelProvider: "lan",
            proxyService: "Zrok"
        };
        const historical = {
            auto_start_method: "launch-agent",
            enable_private_api: true,
            enable_ft_private_api: true,
            tunnel_provider: "cloudflare",
            proxy_service: null
        };

        for (const snapshot of [
            { ...historical, ...canonical },
            { ...canonical, ...historical }
        ]) {
            const parsed = parseLegacyConfigSnapshot(snapshot);

            expect(parsed.values).toMatchObject({
                auto_start_method: "login-item",
                enable_private_api: true,
                enable_ft_private_api: true,
                tunnel_provider: "none",
                proxy_service: "Zrok"
            });
            expect(parsed.quarantinedKeys).toEqual([]);
            expect(configItems(parsed.values)).toEqual(expect.arrayContaining([
                { name: "proxy_service", value: "Zrok", saveToDb: false }
            ]));
        }
    });

    it("uses proxy_service only when proxyService is absent", () => {
        expect(parseLegacyConfigUpdate({ proxy_service: "legacy" }).values)
            .toEqual({ proxy_service: "legacy" });
        expect(parseLegacyConfigUpdate({ proxy_service: null }).values)
            .toEqual({ proxy_service: "" });
    });

    it("lets canonical proxyService win for strings and null independent of property order", () => {
        const collisions = [
            { canonical: "canonical", legacy: "legacy", expected: "canonical" },
            { canonical: "canonical", legacy: null, expected: "canonical" },
            { canonical: null, legacy: "legacy", expected: "" }
        ];

        for (const { canonical, legacy, expected } of collisions) {
            for (const update of [
                { proxy_service: legacy, proxyService: canonical },
                { proxyService: canonical, proxy_service: legacy }
            ]) {
                expect(parseLegacyConfigUpdate(update).values.proxy_service).toBe(expected);
            }
        }
    });

    it("validates both proxy spellings even when the other spelling would win", () => {
        for (const update of [
            { proxyService: "canonical", proxy_service: ["legacy"] },
            { proxy_service: ["legacy"], proxyService: "canonical" },
            { proxyService: { value: "canonical" }, proxy_service: "legacy" },
            { proxy_service: "legacy", proxyService: { value: "canonical" } }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for proxy_service"
            );
        }
    });

    it("normalizes historical partial updates and remains idempotent for confirmations", () => {
        const launchAgent = parseLegacyConfigUpdate({
            auto_start_method: "launch-agent",
            tunnel_provider: "cloudflare",
            proxyService: null
        }).values;
        const oldDisabledMethod = parseLegacyConfigUpdate({
            auto_start_method: "none",
            proxy_service: null
        }).values;

        expect(launchAgent).toEqual({
            auto_start_method: "login-item",
            tunnel_provider: "none",
            proxy_service: ""
        });
        expect(oldDisabledMethod).toEqual({ auto_start_method: "unset", proxy_service: "" });
        expect(parseLegacyConfigUpdate(launchAgent).values).toEqual(launchAgent);
        expect(parseLegacyConfigUpdate(oldDisabledMethod).values).toEqual(oldDisabledMethod);
        expect(isConfigValue("proxy_service", null)).toBe(false);
        expect(isConfigValue("proxy_service", "")).toBe(true);
    });

    it.each([
        ["autoStartMethod", "launch-agent", "auto_start_method"],
        ["autoStartMethod", "none", "auto_start_method"],
        ["tunnelProvider", "cloudflare", "tunnel_provider"],
        ["auto_start_method", "launchd", "auto_start_method"],
        ["tunnel_provider", "ngrok", "tunnel_provider"]
    ] as const)("rejects unreviewed %s value %s", (key, value, normalizedKey) => {
        expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
            `The server returned an invalid value for ${normalizedKey}`
        );
    });

    it("lets an old persisted alias override its canonical copy independent of property order", () => {
        const parsed = parseLegacyConfigSnapshot({
            socket_port: 9876,
            tutorial_is_done: false,
            ...canonicalConfigSnapshot()
        });

        expect(parsed.values.socket_port).toBe(9876);
        expect(parsed.values.tutorial_is_done).toBe(false);

        const exactServerAddresses = [
            "",
            "http://192.168.50.12:1234",
            "https://MiXeD.Example.TEST:8443/a/../b?kept=yes#fragment",
            "not normalized or URL-validated / here",
            `  https://${"x".repeat(5_000)}.example.test  `
        ];
        for (const value of exactServerAddresses) {
            expect(parseLegacyConfigUpdate({ serverAddress: value }).values).toEqual({
                server_address: value
            });
            expect(parseLegacyConfigUpdate({ server_address: value }).values).toEqual({
                server_address: value
            });
            expect(isConfigValue("server_address", value)).toBe(true);
        }

        const canonicalServerAddress = "https://canonical-address.example.test";
        const legacyServerAddress = "http://legacy-address.example.test:1234";
        for (const update of [
            { serverAddress: canonicalServerAddress, server_address: legacyServerAddress },
            { server_address: legacyServerAddress, serverAddress: canonicalServerAddress }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.server_address).toBe(legacyServerAddress);
        }
        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                serverAddress: canonicalServerAddress,
                server_address: legacyServerAddress
            },
            {
                server_address: legacyServerAddress,
                ...canonicalConfigSnapshot(),
                serverAddress: canonicalServerAddress
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.server_address).toBe(legacyServerAddress);
        }

        for (const key of ["serverAddress", "server_address"] as const) {
            for (const value of [null, 0, false, ["https://example.test"], { url: "https://example.test" }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for server_address"
                );
            }
        }
        for (const update of [
            { serverAddress: canonicalServerAddress, server_address: { url: legacyServerAddress } },
            { server_address: legacyServerAddress, serverAddress: [canonicalServerAddress] }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for server_address"
            );
        }

        const exactCloudflareZones = [
            "",
            "  MiXeD.Example.TEST.  ",
            "not normalized or domain-validated / here",
            "z".repeat(5_000)
        ];
        for (const value of exactCloudflareZones) {
            expect(parseLegacyConfigUpdate({ cloudflareDdnsZone: value }).values).toEqual({
                cloudflare_ddns_zone: value
            });
            expect(parseLegacyConfigUpdate({ cloudflare_ddns_zone: value }).values).toEqual({
                cloudflare_ddns_zone: value
            });
        }

        const confirmedZone = "  Confirmed.Example.TEST.  ";
        expect(configItems(parseLegacyConfigUpdate({ cloudflareDdnsZone: confirmedZone }).values)).toEqual([
            { name: "cloudflare_ddns_zone", value: confirmedZone, saveToDb: false }
        ]);

        const canonicalZone = "canonical-zone.example.test";
        const legacyZone = "legacy-zone.example.test";
        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                cloudflareDdnsZone: canonicalZone,
                cloudflare_ddns_zone: legacyZone
            },
            {
                cloudflare_ddns_zone: legacyZone,
                ...canonicalConfigSnapshot(),
                cloudflareDdnsZone: canonicalZone
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.cloudflare_ddns_zone).toBe(legacyZone);
        }

        for (const key of ["cloudflareDdnsZone", "cloudflare_ddns_zone"] as const) {
            for (const value of [undefined, null, 0, false, ["example.test"], { zone: "example.test" }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for cloudflare_ddns_zone"
                );
            }
        }

        for (const value of [false, true] as const) {
            expect(parseLegacyConfigUpdate({ encryptComs: value }).values).toEqual({
                encrypt_coms: value
            });
            expect(parseLegacyConfigUpdate({ encrypt_coms: value }).values).toEqual({
                encrypt_coms: value
            });
            expect(isConfigValue("encrypt_coms", value)).toBe(true);
        }

        for (const [canonical, legacy] of [
            [true, false],
            [false, true]
        ] as const) {
            const canonicalSnapshot = {
                ...canonicalConfigSnapshot(),
                encryptComs: canonical
            };
            for (const snapshot of [
                { ...canonicalSnapshot, encrypt_coms: legacy },
                { encrypt_coms: legacy, ...canonicalSnapshot }
            ]) {
                expect(parseLegacyConfigSnapshot(snapshot).values.encrypt_coms).toBe(legacy);
            }
            for (const update of [
                { encryptComs: canonical, encrypt_coms: legacy },
                { encrypt_coms: legacy, encryptComs: canonical }
            ]) {
                expect(parseLegacyConfigUpdate(update).values.encrypt_coms).toBe(legacy);
            }
        }

        for (const key of ["encryptComs", "encrypt_coms"] as const) {
            for (const value of [undefined, null, 0, 1, "true", [true], { enabled: true }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for encrypt_coms"
                );
            }
        }
        for (const update of [
            { encryptComs: true, encrypt_coms: 1 },
            { encrypt_coms: false, encryptComs: "true" }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for encrypt_coms"
            );
        }

        const unsafeDiscoveryInteger = Number.MAX_SAFE_INTEGER + 1;
        const exactDiscoveryCadences = [1, 5, unsafeDiscoveryInteger, Number.MAX_VALUE] as const;
        expect(Number.isSafeInteger(unsafeDiscoveryInteger)).toBe(false);
        for (const value of exactDiscoveryCadences) {
            expect(parseLegacyConfigUpdate({ rcsDiscoveryMinutes: value }).values).toEqual({
                rcs_discovery_minutes: value
            });
            expect(parseLegacyConfigUpdate({ rcs_discovery_minutes: value }).values).toEqual({
                rcs_discovery_minutes: value
            });
            expect(isConfigValue("rcs_discovery_minutes", value)).toBe(true);
        }

        const confirmedDiscoveryCadence = Number.MAX_VALUE;
        expect(configItems(parseLegacyConfigUpdate({
            rcsDiscoveryMinutes: confirmedDiscoveryCadence
        }).values)).toEqual([
            { name: "rcs_discovery_minutes", value: confirmedDiscoveryCadence, saveToDb: false }
        ]);

        const canonicalDiscoveryCadence = 17;
        const legacyDiscoveryCadence = 23;
        const canonicalDiscoverySnapshot = {
            ...canonicalConfigSnapshot(),
            rcsDiscoveryMinutes: canonicalDiscoveryCadence
        };
        for (const snapshot of [
            {
                ...canonicalDiscoverySnapshot,
                rcs_discovery_minutes: legacyDiscoveryCadence
            },
            {
                rcs_discovery_minutes: legacyDiscoveryCadence,
                ...canonicalDiscoverySnapshot
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.rcs_discovery_minutes).toBe(legacyDiscoveryCadence);
        }
        for (const update of [
            {
                rcsDiscoveryMinutes: canonicalDiscoveryCadence,
                rcs_discovery_minutes: legacyDiscoveryCadence
            },
            {
                rcs_discovery_minutes: legacyDiscoveryCadence,
                rcsDiscoveryMinutes: canonicalDiscoveryCadence
            }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.rcs_discovery_minutes).toBe(legacyDiscoveryCadence);
        }

        const malformedDiscoveryCadences = [
            undefined,
            0,
            -1,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            "5",
            null,
            false,
            [5],
            { minutes: 5 }
        ];
        for (const key of ["rcsDiscoveryMinutes", "rcs_discovery_minutes"] as const) {
            for (const value of malformedDiscoveryCadences) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for rcs_discovery_minutes"
                );
            }
        }
        for (const update of [
            { rcsDiscoveryMinutes: 5, rcs_discovery_minutes: 0 },
            { rcs_discovery_minutes: 5, rcsDiscoveryMinutes: 0 }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for rcs_discovery_minutes"
            );
        }

        for (const value of [false, true] as const) {
            expect(parseLegacyConfigUpdate({ rcsReconcileEnabled: value }).values).toEqual({
                rcs_reconcile_enabled: value
            });
            expect(parseLegacyConfigUpdate({ rcs_reconcile_enabled: value }).values).toEqual({
                rcs_reconcile_enabled: value
            });
            expect(isConfigValue("rcs_reconcile_enabled", value)).toBe(true);
        }

        for (const [canonical, legacy] of [
            [true, false],
            [false, true]
        ] as const) {
            const canonicalSnapshot = {
                ...canonicalConfigSnapshot(),
                rcsReconcileEnabled: canonical
            };
            for (const snapshot of [
                { ...canonicalSnapshot, rcs_reconcile_enabled: legacy },
                { rcs_reconcile_enabled: legacy, ...canonicalSnapshot }
            ]) {
                expect(parseLegacyConfigSnapshot(snapshot).values.rcs_reconcile_enabled).toBe(legacy);
            }
            for (const update of [
                { rcsReconcileEnabled: canonical, rcs_reconcile_enabled: legacy },
                { rcs_reconcile_enabled: legacy, rcsReconcileEnabled: canonical }
            ]) {
                expect(parseLegacyConfigUpdate(update).values.rcs_reconcile_enabled).toBe(legacy);
            }
        }

        for (const key of ["rcsReconcileEnabled", "rcs_reconcile_enabled"] as const) {
            for (const value of [undefined, null, 0, 1, "true", [true], { enabled: true }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for rcs_reconcile_enabled"
                );
            }
        }
        for (const update of [
            { rcsReconcileEnabled: true, rcs_reconcile_enabled: 1 },
            { rcs_reconcile_enabled: false, rcsReconcileEnabled: "true" }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for rcs_reconcile_enabled"
            );
        }

        for (const value of [false, true] as const) {
            expect(parseLegacyConfigUpdate({ messageBackupEnabled: value }).values).toEqual({
                message_backup_enabled: value
            });
            expect(parseLegacyConfigUpdate({ message_backup_enabled: value }).values).toEqual({
                message_backup_enabled: value
            });
        }

        const confirmedEnabled = true;
        const enabledAliasRetiredConfirmation = parseLegacyConfigUpdate({
            messageBackupEnabled: confirmedEnabled
        });
        expect(configItems(enabledAliasRetiredConfirmation.values)).toEqual([
            { name: "message_backup_enabled", value: confirmedEnabled, saveToDb: false }
        ]);

        for (const [canonical, alias] of [
            [true, false],
            [false, true]
        ] as const) {
            const canonicalSnapshot = {
                ...canonicalConfigSnapshot(),
                messageBackupEnabled: canonical
            };
            for (const snapshot of [
                {
                    ...canonicalSnapshot,
                    message_backup_enabled: alias
                },
                {
                    message_backup_enabled: alias,
                    ...canonicalSnapshot
                }
            ]) {
                expect(parseLegacyConfigSnapshot(snapshot).values.message_backup_enabled).toBe(alias);
            }
        }

        for (const key of ["messageBackupEnabled", "message_backup_enabled"] as const) {
            for (const value of [undefined, null, 0, 1, "true", [true], { enabled: true }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for message_backup_enabled"
                );
            }
        }

        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                message_backup_destination_type: "smb"
            },
            {
                message_backup_destination_type: "smb",
                ...canonicalConfigSnapshot()
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.message_backup_destination_type).toBe("smb");
        }

        for (const key of ["messageBackupDestinationType", "message_backup_destination_type"] as const) {
            for (const value of ["", "ftp", "SMB", 0, false, null, ["smb"], { destination: "smb" }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for message_backup_destination_type"
                );
            }
        }

        const exactFolderPaths = [
            "",
            "  /Volumes/My Backups/../Archive  ",
            String.raw`\\server\share`,
            "/Users/owner/quoted\"\\folder"
        ];
        for (const value of exactFolderPaths) {
            expect(parseLegacyConfigUpdate({ messageBackupFolderPath: value }).values).toEqual({
                message_backup_folder_path: value
            });
            expect(parseLegacyConfigUpdate({ message_backup_folder_path: value }).values).toEqual({
                message_backup_folder_path: value
            });
        }

        const confirmedFolderPath = "/Volumes/Confirmed Backups";
        const aliasRetiredConfirmation = parseLegacyConfigUpdate({
            messageBackupFolderPath: confirmedFolderPath
        });
        expect(configItems(aliasRetiredConfirmation.values)).toEqual([
            { name: "message_backup_folder_path", value: confirmedFolderPath, saveToDb: false }
        ]);

        const legacyFolderPath = "/Volumes/Legacy Alias Backups";
        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                message_backup_folder_path: legacyFolderPath
            },
            {
                message_backup_folder_path: legacyFolderPath,
                ...canonicalConfigSnapshot()
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.message_backup_folder_path).toBe(legacyFolderPath);
        }

        for (const key of ["messageBackupFolderPath", "message_backup_folder_path"] as const) {
            for (const value of [undefined, null, 0, false, ["/Volumes/Backups"], { path: "/Volumes/Backups" }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for message_backup_folder_path"
                );
            }
        }

        const exactSmbUrls = ["", "smb://nas/Backups", "//nas/Backup Folder/", String.raw`\\nas\share`];
        for (const value of exactSmbUrls) {
            expect(parseLegacyConfigUpdate({ messageBackupSmbUrl: value }).values).toEqual({
                message_backup_smb_url: value
            });
            expect(parseLegacyConfigUpdate({ message_backup_smb_url: value }).values).toEqual({
                message_backup_smb_url: value
            });
        }

        const confirmedSmbUrl = "smb://confirmed-nas/backup";
        const smbUrlAliasRetiredConfirmation = parseLegacyConfigUpdate({
            messageBackupSmbUrl: confirmedSmbUrl
        });
        expect(configItems(smbUrlAliasRetiredConfirmation.values)).toEqual([
            { name: "message_backup_smb_url", value: confirmedSmbUrl, saveToDb: false }
        ]);

        const canonicalSmbUrl = "smb://canonical-nas/backup";
        const legacySmbUrl = "//legacy-nas/backup";
        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                messageBackupSmbUrl: canonicalSmbUrl,
                message_backup_smb_url: legacySmbUrl
            },
            {
                message_backup_smb_url: legacySmbUrl,
                ...canonicalConfigSnapshot(),
                messageBackupSmbUrl: canonicalSmbUrl
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.message_backup_smb_url).toBe(legacySmbUrl);
        }

        for (const key of ["messageBackupSmbUrl", "message_backup_smb_url"] as const) {
            for (const value of [undefined, null, 0, false, ["smb://nas/backup"], { url: "smb://nas/backup" }]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for message_backup_smb_url"
                );
            }
        }

        for (const snapshot of [
            {
                ...canonicalConfigSnapshot(),
                message_backup_retain_snapshots: 11
            },
            {
                message_backup_retain_snapshots: 11,
                ...canonicalConfigSnapshot()
            }
        ]) {
            expect(parseLegacyConfigSnapshot(snapshot).values.message_backup_retain_snapshots).toBe(11);
        }

        for (const key of ["messageBackupRetainSnapshots", "message_backup_retain_snapshots"] as const) {
            for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null]) {
                expect(() => parseLegacyConfigUpdate({ [key]: value })).toThrow(
                    "The server returned an invalid value for message_backup_retain_snapshots"
                );
            }
        }
    });

    it("preserves the established Hide Dock alias precedence and validation", () => {
        expect(parseLegacyConfigUpdate({ hideDockIcon: true }).values)
            .toEqual({ hide_dock_icon: true });
        expect(parseLegacyConfigUpdate({ hide_dock_icon: false }).values)
            .toEqual({ hide_dock_icon: false });

        for (const update of [
            { hideDockIcon: true, hide_dock_icon: false },
            { hide_dock_icon: false, hideDockIcon: true }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.hide_dock_icon).toBe(false);
        }

        for (const update of [
            { hideDockIcon: "true" },
            { hide_dock_icon: 1 },
            { hideDockIcon: true, hide_dock_icon: "false" },
            { hide_dock_icon: false, hideDockIcon: null }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for hide_dock_icon"
            );
        }
    });

    it("preserves the established start-minimized alias precedence and validation", () => {
        expect(parseLegacyConfigUpdate({ startMinimized: true }).values)
            .toEqual({ start_minimized: true });
        expect(parseLegacyConfigUpdate({ start_minimized: false }).values)
            .toEqual({ start_minimized: false });

        for (const update of [
            { startMinimized: true, start_minimized: false },
            { start_minimized: false, startMinimized: true }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.start_minimized).toBe(false);
        }

        for (const update of [
            { startMinimized: "true" },
            { start_minimized: 1 },
            { startMinimized: true, start_minimized: "false" },
            { start_minimized: false, startMinimized: null }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for start_minimized"
            );
        }
    });

    it("preserves the established start-via-terminal alias precedence and validation", () => {
        expect(parseLegacyConfigUpdate({ startViaTerminal: true }).values)
            .toEqual({ start_via_terminal: true });
        expect(parseLegacyConfigUpdate({ start_via_terminal: false }).values)
            .toEqual({ start_via_terminal: false });

        for (const update of [
            { startViaTerminal: true, start_via_terminal: false },
            { start_via_terminal: false, startViaTerminal: true }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.start_via_terminal).toBe(false);
        }

        for (const update of [
            { startViaTerminal: "true" },
            { start_via_terminal: 1 },
            { startViaTerminal: true, start_via_terminal: "false" },
            { start_via_terminal: false, startViaTerminal: null }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for start_via_terminal"
            );
        }
    });

    it("preserves the established FaceTime-calling alias precedence and validation", () => {
        expect(parseLegacyConfigUpdate({ facetimeCalling: true }).values)
            .toEqual({ facetime_calling: true });
        expect(parseLegacyConfigUpdate({ facetime_calling: false }).values)
            .toEqual({ facetime_calling: false });

        for (const update of [
            { facetimeCalling: true, facetime_calling: false },
            { facetime_calling: false, facetimeCalling: true }
        ]) {
            expect(parseLegacyConfigUpdate(update).values.facetime_calling).toBe(false);
        }

        for (const update of [
            { facetimeCalling: "true" },
            { facetime_calling: 1 },
            { facetimeCalling: true, facetime_calling: "false" },
            { facetime_calling: false, facetimeCalling: null }
        ]) {
            expect(() => parseLegacyConfigUpdate(update)).toThrow(
                "The server returned an invalid value for facetime_calling"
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

    it("privately discards valid retired runtime identity fields from snapshots and updates", () => {
        const snapshot = parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            ...retiredRuntimeIdentityConfig
        });
        const update = parseLegacyConfigUpdate(retiredRuntimeIdentityConfig);

        expect(snapshot.values).toEqual(validConfigSnapshot());
        expect(snapshot.quarantinedKeys).toEqual([]);
        expect(configItems(snapshot.values).map(item => item.name)).not.toContain("computer_id");
        expect(configItems(snapshot.values).map(item => item.name)).not.toContain("detected_imessage");
        expect(update).toEqual({ values: {}, quarantinedKeys: [] });
        expect(configItems(update.values)).toEqual([]);
        expect(isConfigKey("computer_id")).toBe(false);
        expect(isConfigKey("detected_imessage")).toBe(false);
    });

    it.each(Object.keys(retiredRuntimeIdentityConfig))(
        "rejects malformed retired runtime identity field %s with a fixed diagnostic",
        key => {
            const invalidValue = { reflected: "must-not-appear" };
            const fixedDiagnostic =
                /^The server returned an invalid retired runtime identity configuration value$/;

            expect(() => parseLegacyConfigUpdate({ [key]: invalidValue })).toThrow(fixedDiagnostic);
            expect(() => parseLegacyConfigSnapshot({
                ...validConfigSnapshot(),
                [key]: invalidValue
            })).toThrow(fixedDiagnostic);
        }
    );

    it("privately discards valid retired Zrok fields from snapshots and updates", () => {
        for (const retiredValues of [
            retiredZrokConfig,
            {
                zrokReserveTunnel: false,
                zrok_reserve_tunnel: true,
                zrokReservedName: "",
                zrok_reserved_name: ""
            }
        ]) {
            const snapshot = parseLegacyConfigSnapshot({
                ...validConfigSnapshot(),
                ...retiredValues
            });
            const update = parseLegacyConfigUpdate(retiredValues);

            expect(snapshot.values).toEqual(validConfigSnapshot());
            expect(snapshot.quarantinedKeys).toEqual([]);
            expect(update).toEqual({ values: {}, quarantinedKeys: [] });
            expect(configItems(update.values)).toEqual([]);
        }
        expect(isConfigKey("zrok_reserve_tunnel")).toBe(false);
        expect(isConfigKey("zrok_reserved_name")).toBe(false);
    });

    it.each([
        ["zrokReserveTunnel", undefined],
        ["zrok_reserve_tunnel", "true"],
        ["zrokReservedName", undefined],
        ["zrok_reserved_name", { reflected: "ZROK_RETIRED_CANARY" }]
    ])("rejects malformed retired Zrok field %s with a fixed diagnostic", (key, invalidValue) => {
        const fixedDiagnostic = /^The server returned an invalid retired Zrok configuration value$/;

        expect(() => parseLegacyConfigUpdate({ [key]: invalidValue })).toThrow(fixedDiagnostic);
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            [key]: invalidValue
        })).toThrow(fixedDiagnostic);
    });

    it.each([
        ["password", "password"],
        ["cloudflare_ddns_api_token", "cloudflare_ddns_api_token"],
        ["cloudflareDdnsApiToken", "cloudflare_ddns_api_token"],
        ["message_backup_smb_password", "message_backup_smb_password"],
        ["messageBackupSmbPassword", "message_backup_smb_password"]
    ] as const)("rejects returned write-only secret %s", (secretKey, normalizedKey) => {
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            [secretKey]: "must-not-enter-renderer-state"
        })).toThrow(new RegExp(`forbidden configuration field ${normalizedKey}`));
    });

    it("rejects malformed known fields and incomplete snapshots", () => {
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            tutorial_is_done: "yes"
        })).toThrow(/invalid value for tutorial_is_done/);
        expect(() => parseLegacyConfigSnapshot({
            ...canonicalConfigSnapshot(),
            tutorialIsDone: "yes"
        })).toThrow(/invalid value for tutorial_is_done/);
        expect(() => parseLegacyConfigSnapshot({
            config_schema_version: 1,
            setup_state: "complete",
            tutorial_is_done: false
        }))
            .toThrow(/missing socket_port/);
        expect(() => parseLegacyConfigSnapshot({
            ...validConfigSnapshot(),
            notifications: {
                defaultProvider: "fcm",
                fcm: { enabled: true, unexpected: true },
                webpush: { enabled: false }
            }
        })).toThrow(/invalid value for notifications/);
    });

    it("accepts a new-install snapshot without tutorial state when authoritative setup metadata is present", () => {
        const newInstallSnapshot = {
            ...validConfigSnapshot(),
            setup_state: "required"
        };
        Reflect.deleteProperty(newInstallSnapshot, "tutorial_is_done");

        const parsed = parseLegacyConfigSnapshot(newInstallSnapshot);

        expect(parsed.values.config_schema_version).toBe(1);
        expect(parsed.values.setup_state).toBe("required");
        expect(parsed.values.tutorial_is_done).toBeUndefined();
    });

    it.each([
        ["config_schema_version", /missing config_schema_version/],
        ["setup_state", /missing setup_state/]
    ] as const)("rejects a complete-looking snapshot missing %s instead of treating it as onboarding", (key, error) => {
        const incompleteSnapshot = validConfigSnapshot();
        Reflect.deleteProperty(incompleteSnapshot, "tutorial_is_done");
        Reflect.deleteProperty(incompleteSnapshot, key);

        expect(() => parseLegacyConfigSnapshot(incompleteSnapshot)).toThrow(error);
    });

    it("validates partial authoritative updates without requiring a full snapshot", () => {
        expect(parseLegacyConfigUpdate({ configSchemaVersion: 1, setupState: "complete" }).values)
            .toEqual({ config_schema_version: 1, setup_state: "complete" });
        expect(parseLegacyConfigUpdate({ config_schema_version: 1, setup_state: "required" }).values)
            .toEqual({ config_schema_version: 1, setup_state: "required" });
        expect(() => parseLegacyConfigUpdate({ config_schema_version: 2 })).toThrow(/config_schema_version/);
        expect(() => parseLegacyConfigUpdate({ setup_state: "done" })).toThrow(/setup_state/);
        expect(parseLegacyConfigUpdate({ socket_port: 4321 }).values).toEqual({ socket_port: 4321 });
        expect(() => parseLegacyConfigUpdate({ socket_port: 70_000 })).toThrow(/socket_port/);
        expect(isConfigKey("socket_port")).toBe(true);
        expect(isConfigKey("arbitrary_plugin_key")).toBe(false);
        expect(isConfigValue("tls_mode", "custom")).toBe(true);
        expect(isConfigValue("tls_mode", "invalid")).toBe(false);
    });

    it("reports only the unknown-field count so corrupt names cannot enter the UI", () => {
        const hostileName = `bad\nfield-${"x".repeat(10_000)}`;
        const diagnostic = summarizeQuarantinedConfigKeys([hostileName, "another"]);

        expect(diagnostic).toBe("Ignored 2 unsupported saved configuration fields");
        expect(diagnostic).not.toContain(hostileName);
    });
});

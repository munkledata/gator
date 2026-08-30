import { test } from "node:test";
import assert from "node:assert/strict";
import {
    ACCEPTED_CONFIG_PATCH_KEYS,
    CONFIG_PATCH_KEY_FAMILIES
} from "@bluebubbles/admin-contract";
import {
    canonicalizeConfigPatch,
    toLegacyConfigResponse
} from "../src/config/configCompatibility";
import { parseConfigSafe } from "../src/config/configSchema";

const own = (record: Record<string, unknown>, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key);

const assertSetupAliasTombstones = (record: Record<string, unknown>): void => {
    for (const alias of ["setup_state", "tutorialIsDone", "tutorial_is_done"]) {
        assert.equal(own(record, alias), true, `${alias} should be an own tombstone`);
        assert.equal(record[alias], undefined, `${alias} should be retired`);
    }
};

const BESPOKE_CONFIG_FAMILIES = new Set(["setupState", "tutorialIsDone", "proxyService"]);

test("the explicit key-family inventory exactly covers the finite config patch surface", () => {
    const physicalKeys = CONFIG_PATCH_KEY_FAMILIES.flatMap(family =>
        family.alias === null ? [family.canonical] : [family.canonical, family.alias]
    );

    assert.equal(CONFIG_PATCH_KEY_FAMILIES.length, 52, "50 paired families plus two singletons");
    assert.equal(physicalKeys.length, ACCEPTED_CONFIG_PATCH_KEYS.length);
    assert.equal(new Set(physicalKeys).size, physicalKeys.length, "each physical key belongs to one family");
    assert.deepEqual([...physicalKeys].sort(), [...ACCEPTED_CONFIG_PATCH_KEYS].sort());
    assert.deepEqual(
        CONFIG_PATCH_KEY_FAMILIES
            .filter(family => [
                "configSchemaVersion",
                "startViaTerminal",
                "cloudflareDdnsApiToken",
                "messageBackupSmbPassword",
                "enableZrok",
                "zrokToken",
                "notifications",
                "password"
            ].includes(family.canonical))
            .map(family => ({ ...family })),
        [
            { canonical: "configSchemaVersion", alias: "config_schema_version" },
            { canonical: "startViaTerminal", alias: "start_via_terminal" },
            { canonical: "cloudflareDdnsApiToken", alias: "cloudflare_ddns_api_token" },
            { canonical: "messageBackupSmbPassword", alias: "message_backup_smb_password" },
            { canonical: "enableZrok", alias: "enable_zrok" },
            { canonical: "zrokToken", alias: "zrok_token" },
            { canonical: "notifications", alias: null },
            { canonical: "password", alias: null }
        ],
        "metadata, host, secret, runtime-Zrok, and singleton families remain explicit"
    );
});

test("every ordinary explicit family preserves order, tombstones, and projection precedence", () => {
    let ordinaryFamilies = 0;
    for (const family of CONFIG_PATCH_KEY_FAMILIES) {
        if (family.alias === null || BESPOKE_CONFIG_FAMILIES.has(family.canonical)) continue;
        ordinaryFamilies += 1;

        const canonicalValue = Object.freeze({ family: family.canonical, spelling: "canonical" });
        const aliasValue = Object.freeze({ family: family.canonical, spelling: "alias" });
        const canonicalOnly = canonicalizeConfigPatch({ [family.canonical]: canonicalValue });
        const aliasOnly = canonicalizeConfigPatch({ [family.alias]: aliasValue });

        assert.equal(canonicalOnly[family.canonical], canonicalValue, `${family.canonical}: canonical value`);
        assert.equal(own(canonicalOnly, family.alias), true, `${family.canonical}: canonical write tombstone`);
        assert.equal(canonicalOnly[family.alias], undefined, `${family.canonical}: canonical alias retirement`);
        assert.equal(aliasOnly[family.canonical], aliasValue, `${family.canonical}: alias maps to canonical`);
        assert.equal(own(aliasOnly, family.alias), true, `${family.canonical}: alias write tombstone`);
        assert.equal(aliasOnly[family.alias], undefined, `${family.canonical}: alias retires itself`);

        const aliasLast = canonicalizeConfigPatch({
            [family.canonical]: canonicalValue,
            [family.alias]: aliasValue
        });
        const canonicalLast = canonicalizeConfigPatch({
            [family.alias]: aliasValue,
            [family.canonical]: canonicalValue
        });
        assert.equal(aliasLast[family.canonical], aliasValue, `${family.canonical}: later alias wins`);
        assert.equal(
            canonicalLast[family.canonical],
            canonicalValue,
            `${family.canonical}: later canonical wins`
        );
        for (const converted of [aliasLast, canonicalLast]) {
            assert.equal(own(converted, family.alias), true, `${family.canonical}: collision tombstone`);
            assert.equal(converted[family.alias], undefined, `${family.canonical}: collision retires alias`);
        }

        for (const deletion of [
            canonicalizeConfigPatch({ [family.canonical]: undefined }),
            canonicalizeConfigPatch({ [family.alias]: undefined })
        ]) {
            assert.equal(own(deletion, family.canonical), true, `${family.canonical}: canonical deletion is own`);
            assert.equal(deletion[family.canonical], undefined, `${family.canonical}: canonical deletion value`);
            assert.equal(own(deletion, family.alias), true, `${family.canonical}: alias deletion is own`);
            assert.equal(deletion[family.alias], undefined, `${family.canonical}: alias deletion value`);
        }

        const canonicalProjection = toLegacyConfigResponse({ [family.canonical]: canonicalValue });
        assert.equal(
            canonicalProjection[family.alias],
            canonicalValue,
            `${family.canonical}: canonical projects to explicit alias`
        );
        assert.equal(own(canonicalProjection, family.canonical), false, `${family.canonical}: no canonical response key`);
        for (const projected of [
            toLegacyConfigResponse({
                [family.canonical]: canonicalValue,
                [family.alias]: aliasValue
            }),
            toLegacyConfigResponse({
                [family.alias]: aliasValue,
                [family.canonical]: canonicalValue
            })
        ]) {
            assert.equal(projected[family.alias], aliasValue, `${family.canonical}: explicit alias projects`);
            assert.equal(own(projected, family.canonical), false, `${family.canonical}: alias shadows canonical`);
        }
    }

    assert.equal(ordinaryFamilies, 47, "the three bespoke paired families are tested separately");
});

test("password and notifications are exact singleton families in both directions", () => {
    const notifications = Object.freeze({ defaultProvider: "fcm", nested_key: "unchanged" });
    const patch = { password: "singleton-password", notifications };

    for (const converted of [canonicalizeConfigPatch(patch), toLegacyConfigResponse(patch)]) {
        assert.equal(Object.getPrototypeOf(converted), null);
        assert.deepEqual(Object.keys(converted).sort(), ["notifications", "password"]);
        assert.equal(converted.password, patch.password);
        assert.equal(converted.notifications, notifications, "nested singleton data stays opaque");
    }
});

test("unknown physical keys retain exact spelling without gaining a casing alias", () => {
    const nested = Object.freeze({ remains_snake_case: true });
    const record = { nested_value: nested, futureConfigKey: "future-value" };

    for (const converted of [canonicalizeConfigPatch(record), toLegacyConfigResponse(record)]) {
        assert.deepEqual(Object.keys(converted).sort(), ["futureConfigKey", "nested_value"]);
        assert.equal(converted.nested_value, nested);
        assert.equal(converted.futureConfigKey, "future-value");
        assert.equal(own(converted, "nestedValue"), false, "unknown snake key is not camelized");
        assert.equal(own(converted, "future_config_key"), false, "unknown camel key is not snake-cased");
    }
});

test("canonicalizeConfigPatch maps only top-level keys and retires snake aliases", () => {
    const nested = { remains_snake_case: true };
    const canonical = canonicalizeConfigPatch({
        socket_port: 4321,
        autoCaffeinate: true,
        notifications: nested
    });

    assert.equal(Object.getPrototypeOf(canonical), null);
    assert.equal(canonical.socketPort, 4321);
    assert.equal(canonical.socket_port, undefined);
    assert.equal(own(canonical, "socket_port"), true);
    assert.equal(canonical.autoCaffeinate, true);
    assert.equal(canonical.auto_caffeinate, undefined);
    assert.equal(own(canonical, "auto_caffeinate"), true);
    assert.equal(canonical.notifications, nested, "nested records are outside this boundary");
});

test("socket-port dual-key patches retain generic request-order precedence and schema validation", () => {
    const ordered = [
        {
            name: "alias last",
            patch: { socketPort: 4321, socket_port: 5678 },
            expected: 5678
        },
        {
            name: "canonical last",
            patch: { socket_port: 5678, socketPort: 4321 },
            expected: 4321
        },
        {
            name: "reverse values alias last",
            patch: { socketPort: 5678, socket_port: 4321 },
            expected: 4321
        },
        {
            name: "reverse values canonical last",
            patch: { socket_port: 4321, socketPort: 5678 },
            expected: 5678
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.socketPort, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "socket_port"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.socket_port, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({ socketPort: "malformed", socket_port: 4321 });
    const validCanonicalWinner = canonicalizeConfigPatch({ socket_port: "malformed", socketPort: 4321 });
    const malformedAliasWinner = canonicalizeConfigPatch({ socketPort: 4321, socket_port: "malformed" });
    const malformedCanonicalWinner = canonicalizeConfigPatch({ socket_port: 4321, socketPort: "malformed" });

    for (const [name, canonical] of [
        ["later valid alias", validAliasWinner],
        ["later valid canonical", validCanonicalWinner]
    ] as const) {
        assert.equal(canonical.socketPort, 4321, `${name}: malformed loser is overwritten`);
        assert.equal(parseConfigSafe(canonical).success, true, `${name}: effective winner passes schema`);
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.socketPort, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner reaches schema rejection`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "socket_port"), true, "the alias tombstone is explicit");
        assert.equal(canonical.socket_port, undefined, "the write retires the alias");
    }
});

test("canonical proxy input wins independent of property order while both values remain validated", () => {
    const legacyFirst = canonicalizeConfigPatch({
        proxy_service: "lan-url",
        proxyService: null
    });
    const canonicalFirst = canonicalizeConfigPatch({
        proxyService: null,
        proxy_service: "lan-url"
    });

    for (const canonical of [legacyFirst, canonicalFirst]) {
        assert.equal(canonical.proxyService, null);
        assert.equal(canonical.proxy_service, "lan-url", "the losing value remains available to validation");
    }

    const aliasOnly = canonicalizeConfigPatch({ proxy_service: "Dynamic DNS" });
    assert.equal(aliasOnly.proxyService, "Dynamic DNS");
    assert.equal(own(aliasOnly, "proxy_service"), true);
    assert.equal(aliasOnly.proxy_service, undefined, "a successful alias-only write retires its old spelling");
});

test("healthy FaceTime-calling dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        facetimeCalling: true,
        facetime_calling: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        facetime_calling: false,
        facetimeCalling: true
    });

    assert.equal(legacyLast.facetimeCalling, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.facetimeCalling, true, "reversing property order keeps changing the winner");
    for (const canonical of [legacyLast, canonicalLast]) {
        assert.equal(own(canonical, "facetime_calling"), true);
        assert.equal(canonical.facetime_calling, undefined, "the successful patch retires the snake alias");
    }
});

test("healthy Auto Lock dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        autoLockMac: true,
        auto_lock_mac: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        auto_lock_mac: false,
        autoLockMac: true
    });

    assert.equal(legacyLast.autoLockMac, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.autoLockMac, true, "reversing property order keeps changing the winner");
    for (const canonical of [legacyLast, canonicalLast]) {
        assert.equal(own(canonical, "auto_lock_mac"), true);
        assert.equal(canonical.auto_lock_mac, undefined, "the successful patch retires the snake alias");
    }
});

test("healthy custom-certificate dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        useCustomCertificate: true,
        use_custom_certificate: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        use_custom_certificate: false,
        useCustomCertificate: true
    });

    assert.equal(legacyLast.useCustomCertificate, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.useCustomCertificate, true, "reversing property order keeps changing the winner");
    for (const canonical of [legacyLast, canonicalLast]) {
        assert.equal(own(canonical, "use_custom_certificate"), true);
        assert.equal(canonical.use_custom_certificate, undefined, "the successful patch retires the snake alias");
    }
});

test("healthy Hide Dock dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        hideDockIcon: true,
        hide_dock_icon: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        hide_dock_icon: false,
        hideDockIcon: true
    });

    assert.equal(legacyLast.hideDockIcon, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.hideDockIcon, true, "reversing property order keeps changing the winner");
    for (const canonical of [legacyLast, canonicalLast]) {
        assert.equal(own(canonical, "hide_dock_icon"), true);
        assert.equal(canonical.hide_dock_icon, undefined, "the successful patch retires the snake alias");
    }
});

test("healthy start-minimized dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        startMinimized: true,
        start_minimized: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        start_minimized: false,
        startMinimized: true
    });

    assert.equal(legacyLast.startMinimized, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.startMinimized, true, "reversing property order keeps changing the winner");
    for (const canonical of [legacyLast, canonicalLast]) {
        assert.equal(own(canonical, "start_minimized"), true);
        assert.equal(canonical.start_minimized, undefined, "the successful patch retires the snake alias");
    }
});

test("healthy logging dual-key patches retain generic request-order precedence", () => {
    const specs = [
        { canonical: "persistLogs", alias: "persist_logs" },
        { canonical: "errorLogIngestionEnabled", alias: "error_log_ingestion_enabled" }
    ] as const;

    for (const spec of specs) {
        const legacyLast = canonicalizeConfigPatch({
            [spec.canonical]: true,
            [spec.alias]: false
        });
        const canonicalLast = canonicalizeConfigPatch({
            [spec.alias]: false,
            [spec.canonical]: true
        });

        assert.equal(legacyLast[spec.canonical], false, `${spec.alias}: last submitted spelling wins`);
        assert.equal(canonicalLast[spec.canonical], true, `${spec.alias}: reversing order changes winner`);
        for (const canonical of [legacyLast, canonicalLast]) {
            assert.equal(own(canonical, spec.alias), true, `${spec.alias}: tombstone is explicit`);
            assert.equal(canonical[spec.alias], undefined, `${spec.alias}: successful patch retires alias`);
        }
    }
});

test("auto-caffeinate dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        autoCaffeinate: true,
        auto_caffeinate: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        auto_caffeinate: false,
        autoCaffeinate: true
    });
    const validAliasWinner = canonicalizeConfigPatch({
        autoCaffeinate: "malformed-loser",
        auto_caffeinate: true
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        auto_caffeinate: true,
        autoCaffeinate: "malformed-winner"
    });

    assert.equal(legacyLast.autoCaffeinate, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.autoCaffeinate, true, "reversing property order changes the winner");
    assert.equal(validAliasWinner.autoCaffeinate, true, "a later valid alias still replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.autoCaffeinate,
        "malformed-winner",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "auto_caffeinate"), true, "the alias tombstone is explicit");
        assert.equal(canonical.auto_caffeinate, undefined, "a successful write retires the alias");
    }
});

test("message-backup enabled dual-key patches retain generic request-order precedence", () => {
    const healthy = [
        {
            input: { messageBackupEnabled: true, message_backup_enabled: false },
            expected: false
        },
        {
            input: { message_backup_enabled: false, messageBackupEnabled: true },
            expected: true
        },
        {
            input: { messageBackupEnabled: false, message_backup_enabled: true },
            expected: true
        },
        {
            input: { message_backup_enabled: true, messageBackupEnabled: false },
            expected: false
        }
    ] as const;
    const earlierMalformedLosers = [
        canonicalizeConfigPatch({
            messageBackupEnabled: "malformed-canonical-loser",
            message_backup_enabled: true
        }),
        canonicalizeConfigPatch({
            message_backup_enabled: "malformed-alias-loser",
            messageBackupEnabled: false
        })
    ];
    const laterMalformedWinners = [
        canonicalizeConfigPatch({
            message_backup_enabled: true,
            messageBackupEnabled: "malformed-canonical-winner"
        }),
        canonicalizeConfigPatch({
            messageBackupEnabled: false,
            message_backup_enabled: "malformed-alias-winner"
        })
    ];
    const healthyCanonicalized = healthy.map(fixture => ({
        canonical: canonicalizeConfigPatch(fixture.input),
        expected: fixture.expected
    }));

    for (const fixture of healthyCanonicalized) {
        assert.equal(fixture.canonical.messageBackupEnabled, fixture.expected, "the last submitted spelling wins");
        assert.equal(parseConfigSafe(fixture.canonical).success, true, "the effective boolean passes schema validation");
    }
    assert.equal(earlierMalformedLosers[0]?.messageBackupEnabled, true, "a later valid alias replaces malformed canonical input");
    assert.equal(earlierMalformedLosers[1]?.messageBackupEnabled, false, "a later valid canonical replaces malformed alias input");
    for (const canonical of earlierMalformedLosers) {
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            "the established earlier-malformed-loser gap remains accepted"
        );
    }
    assert.equal(
        laterMalformedWinners[0]?.messageBackupEnabled,
        "malformed-canonical-winner",
        "a later malformed canonical value reaches schema validation"
    );
    assert.equal(
        laterMalformedWinners[1]?.messageBackupEnabled,
        "malformed-alias-winner",
        "a later malformed alias value reaches schema validation"
    );
    for (const canonical of laterMalformedWinners) {
        assert.equal(parseConfigSafe(canonical).success, false, "an effective malformed winner is rejected");
    }

    for (const canonical of [
        ...healthyCanonicalized.map(fixture => fixture.canonical),
        ...earlierMalformedLosers,
        ...laterMalformedWinners
    ]) {
        assert.equal(own(canonical, "message_backup_enabled"), true, "the alias tombstone is explicit");
        assert.equal(canonical.message_backup_enabled, undefined, "a successful write retires the alias");
    }
});

test("message-backup destination-type dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        messageBackupDestinationType: "smb",
        message_backup_destination_type: "folder"
    });
    const canonicalLast = canonicalizeConfigPatch({
        message_backup_destination_type: "folder",
        messageBackupDestinationType: "smb"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        messageBackupDestinationType: "ftp",
        message_backup_destination_type: "smb"
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        message_backup_destination_type: "ftp",
        messageBackupDestinationType: "folder"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        message_backup_destination_type: "smb",
        messageBackupDestinationType: "ftp"
    });

    assert.equal(legacyLast.messageBackupDestinationType, "folder", "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.messageBackupDestinationType, "smb", "reversing property order changes the winner");
    assert.equal(
        validAliasWinner.messageBackupDestinationType,
        "smb",
        "a later valid alias still replaces malformed canonical input"
    );
    assert.equal(
        validCanonicalWinner.messageBackupDestinationType,
        "folder",
        "a later valid canonical value still replaces malformed alias input"
    );
    assert.equal(
        malformedCanonicalWinner.messageBackupDestinationType,
        "ftp",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [
        legacyLast,
        canonicalLast,
        validAliasWinner,
        validCanonicalWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "message_backup_destination_type"), true, "the alias tombstone is explicit");
        assert.equal(
            canonical.message_backup_destination_type,
            undefined,
            "a successful write retires the alias"
        );
    }
});

test("message-backup folder-path dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        messageBackupFolderPath: "/canonical/path",
        message_backup_folder_path: "../legacy/path"
    });
    const canonicalLast = canonicalizeConfigPatch({
        message_backup_folder_path: "../legacy/path",
        messageBackupFolderPath: "/canonical/path"
    });
    const emptyAliasWinner = canonicalizeConfigPatch({
        messageBackupFolderPath: "/canonical/path",
        message_backup_folder_path: ""
    });
    const validAliasWinner = canonicalizeConfigPatch({
        messageBackupFolderPath: { path: "malformed" },
        message_backup_folder_path: "~/healthy/legacy"
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        message_backup_folder_path: { path: "malformed" },
        messageBackupFolderPath: "/healthy/canonical"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        message_backup_folder_path: "../healthy/legacy",
        messageBackupFolderPath: { path: "malformed" }
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        messageBackupFolderPath: "/healthy/canonical",
        message_backup_folder_path: { path: "malformed" }
    });

    assert.equal(legacyLast.messageBackupFolderPath, "../legacy/path", "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.messageBackupFolderPath, "/canonical/path", "reversing property order changes the winner");
    assert.equal(emptyAliasWinner.messageBackupFolderPath, "", "an empty-string alias remains a valid clear value");
    assert.equal(
        validAliasWinner.messageBackupFolderPath,
        "~/healthy/legacy",
        "a later valid alias still replaces malformed canonical input"
    );
    assert.equal(
        validCanonicalWinner.messageBackupFolderPath,
        "/healthy/canonical",
        "a later valid canonical value still replaces malformed alias input"
    );
    assert.deepEqual(
        malformedCanonicalWinner.messageBackupFolderPath,
        { path: "malformed" },
        "a later malformed canonical value still reaches schema validation"
    );
    assert.deepEqual(
        malformedAliasWinner.messageBackupFolderPath,
        { path: "malformed" },
        "a later malformed alias value still reaches schema validation"
    );

    for (const canonical of [legacyLast, canonicalLast, emptyAliasWinner, validAliasWinner, validCanonicalWinner]) {
        assert.equal(parseConfigSafe(canonical).success, true, "the effective valid winner passes schema validation");
    }
    for (const canonical of [malformedCanonicalWinner, malformedAliasWinner]) {
        assert.equal(parseConfigSafe(canonical).success, false, "the effective malformed winner is rejected by schema");
    }
    for (const canonical of [
        legacyLast,
        canonicalLast,
        emptyAliasWinner,
        validAliasWinner,
        validCanonicalWinner,
        malformedCanonicalWinner,
        malformedAliasWinner
    ]) {
        assert.equal(own(canonical, "message_backup_folder_path"), true, "the alias tombstone is explicit");
        assert.equal(canonical.message_backup_folder_path, undefined, "a successful write retires the alias");
    }
});

test("message-backup SMB URL patches keep request order without conflating string and address policy", () => {
    const healthy = [
        {
            name: "later alias wins",
            patch: {
                messageBackupSmbUrl: "smb://canonical.example/share",
                message_backup_smb_url: "//legacy.example/share"
            },
            expected: "//legacy.example/share"
        },
        {
            name: "later canonical wins",
            patch: {
                message_backup_smb_url: "//legacy.example/share",
                messageBackupSmbUrl: "SMB://canonical.example/Share/"
            },
            expected: "SMB://canonical.example/Share/"
        },
        {
            name: "empty alias wins",
            patch: {
                messageBackupSmbUrl: "smb://canonical.example/share",
                message_backup_smb_url: ""
            },
            expected: ""
        }
    ] as const;
    const earlierMalformedLosers = [
        canonicalizeConfigPatch({
            messageBackupSmbUrl: { url: "malformed-canonical-loser" },
            message_backup_smb_url: "smb://safe-alias.example/share"
        }),
        canonicalizeConfigPatch({
            message_backup_smb_url: ["malformed-alias-loser"],
            messageBackupSmbUrl: "//safe-canonical.example/share"
        })
    ];
    const earlierUnsafeStringLosers = [
        canonicalizeConfigPatch({
            messageBackupSmbUrl: "smb://user:password@private.example/share",
            message_backup_smb_url: "smb://safe-alias.example/share"
        }),
        canonicalizeConfigPatch({
            message_backup_smb_url: "https://wrong-scheme.example/share?token=private#fragment",
            messageBackupSmbUrl: "//safe-canonical.example/share"
        })
    ];
    const laterMalformedWinners = [
        canonicalizeConfigPatch({
            message_backup_smb_url: "smb://safe-alias.example/share",
            messageBackupSmbUrl: { url: "malformed-canonical-winner" }
        }),
        canonicalizeConfigPatch({
            messageBackupSmbUrl: "smb://safe-canonical.example/share",
            message_backup_smb_url: ["malformed-alias-winner"]
        })
    ];
    const laterUnsafeStringWinners = [
        canonicalizeConfigPatch({
            message_backup_smb_url: "smb://safe-alias.example/share",
            messageBackupSmbUrl: "smb://user:password@private.example/share"
        }),
        canonicalizeConfigPatch({
            messageBackupSmbUrl: "smb://safe-canonical.example/share",
            message_backup_smb_url: "https://wrong-scheme.example/share?token=private#fragment"
        })
    ];
    const healthyCanonicalized = healthy.map(fixture => ({
        name: fixture.name,
        canonical: canonicalizeConfigPatch(fixture.patch),
        expected: fixture.expected
    }));

    for (const fixture of healthyCanonicalized) {
        assert.equal(
            fixture.canonical.messageBackupSmbUrl,
            fixture.expected,
            fixture.name + ": the last submitted spelling wins exactly"
        );
        assert.equal(parseConfigSafe(fixture.canonical).success, true, fixture.name + ": string winner passes schema");
    }
    assert.equal(
        earlierMalformedLosers[0]?.messageBackupSmbUrl,
        "smb://safe-alias.example/share",
        "a later valid alias replaces malformed canonical input"
    );
    assert.equal(
        earlierMalformedLosers[1]?.messageBackupSmbUrl,
        "//safe-canonical.example/share",
        "a later valid canonical replaces malformed alias input"
    );
    for (const canonical of earlierMalformedLosers) {
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            "the established earlier-malformed-loser gap remains accepted"
        );
    }
    assert.equal(
        earlierUnsafeStringLosers[0]?.messageBackupSmbUrl,
        "smb://safe-alias.example/share",
        "a later safe alias replaces an unsafe but string-typed canonical loser"
    );
    assert.equal(
        earlierUnsafeStringLosers[1]?.messageBackupSmbUrl,
        "//safe-canonical.example/share",
        "a later safe canonical replaces an unsafe but string-typed alias loser"
    );
    for (const canonical of earlierUnsafeStringLosers) {
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            "the generic earlier-unsafe-string-loser gap remains outside type validation"
        );
    }
    for (const canonical of laterMalformedWinners) {
        assert.equal(
            parseConfigSafe(canonical).success,
            false,
            "a later nonstring winner reaches strict schema rejection"
        );
    }
    assert.deepEqual(
        laterMalformedWinners.map(canonical => canonical.messageBackupSmbUrl),
        [
            { url: "malformed-canonical-winner" },
            ["malformed-alias-winner"]
        ],
        "both later malformed spellings survive canonicalization for schema validation"
    );
    for (const canonical of laterUnsafeStringWinners) {
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            "an unsafe URL-shaped string remains valid at the storage type boundary"
        );
    }
    assert.deepEqual(
        laterUnsafeStringWinners.map(canonical => canonical.messageBackupSmbUrl),
        [
            "smb://user:password@private.example/share",
            "https://wrong-scheme.example/share?token=private#fragment"
        ],
        "credential-free address rejection remains a later ConfigService responsibility"
    );

    for (const canonical of [
        ...healthyCanonicalized.map(fixture => fixture.canonical),
        ...earlierMalformedLosers,
        ...earlierUnsafeStringLosers,
        ...laterMalformedWinners,
        ...laterUnsafeStringWinners
    ]) {
        assert.equal(own(canonical, "message_backup_smb_url"), true, "the alias tombstone is explicit");
        assert.equal(canonical.message_backup_smb_url, undefined, "a successful write retires the alias");
    }
});

test("message-backup SMB username dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        messageBackupSmbUsername: "canonical-user",
        message_backup_smb_username: "legacy-user"
    });
    const canonicalLast = canonicalizeConfigPatch({
        message_backup_smb_username: "legacy-user",
        messageBackupSmbUsername: "canonical-user"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        messageBackupSmbUsername: { username: "malformed" },
        message_backup_smb_username: "legacy-user"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        message_backup_smb_username: "legacy-user",
        messageBackupSmbUsername: { username: "malformed" }
    });

    assert.equal(legacyLast.messageBackupSmbUsername, "legacy-user", "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.messageBackupSmbUsername, "canonical-user", "reversing property order changes the winner");
    assert.equal(
        validAliasWinner.messageBackupSmbUsername,
        "legacy-user",
        "a later valid alias still replaces malformed input"
    );
    assert.deepEqual(
        malformedCanonicalWinner.messageBackupSmbUsername,
        { username: "malformed" },
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "message_backup_smb_username"), true, "the alias tombstone is explicit");
        assert.equal(canonical.message_backup_smb_username, undefined, "a successful write retires the alias");
    }
});

test("message-backup interval dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        messageBackupInterval: "weekly",
        message_backup_interval: "hourly"
    });
    const canonicalLast = canonicalizeConfigPatch({
        message_backup_interval: "hourly",
        messageBackupInterval: "weekly"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        messageBackupInterval: "monthly",
        message_backup_interval: "hourly"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        message_backup_interval: "hourly",
        messageBackupInterval: "monthly"
    });

    assert.equal(legacyLast.messageBackupInterval, "hourly", "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.messageBackupInterval, "weekly", "reversing property order changes the winner");
    assert.equal(
        validAliasWinner.messageBackupInterval,
        "hourly",
        "a later valid alias still replaces malformed input"
    );
    assert.equal(
        malformedCanonicalWinner.messageBackupInterval,
        "monthly",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "message_backup_interval"), true, "the alias tombstone is explicit");
        assert.equal(canonical.message_backup_interval, undefined, "a successful write retires the alias");
    }
});

test("message-backup retention dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        messageBackupRetainSnapshots: 12,
        message_backup_retain_snapshots: 3
    });
    const canonicalLast = canonicalizeConfigPatch({
        message_backup_retain_snapshots: 3,
        messageBackupRetainSnapshots: 12
    });
    const validAliasWinner = canonicalizeConfigPatch({
        messageBackupRetainSnapshots: 1.5,
        message_backup_retain_snapshots: 3
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        message_backup_retain_snapshots: 0,
        messageBackupRetainSnapshots: 12
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        message_backup_retain_snapshots: 3,
        messageBackupRetainSnapshots: 0
    });

    assert.equal(legacyLast.messageBackupRetainSnapshots, 3, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.messageBackupRetainSnapshots, 12, "reversing property order changes the winner");
    assert.equal(
        validAliasWinner.messageBackupRetainSnapshots,
        3,
        "a later valid alias still replaces malformed canonical input"
    );
    assert.equal(
        validCanonicalWinner.messageBackupRetainSnapshots,
        12,
        "a later valid canonical value still replaces malformed alias input"
    );
    assert.equal(
        malformedCanonicalWinner.messageBackupRetainSnapshots,
        0,
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [
        legacyLast,
        canonicalLast,
        validAliasWinner,
        validCanonicalWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "message_backup_retain_snapshots"), true, "the alias tombstone is explicit");
        assert.equal(
            canonical.message_backup_retain_snapshots,
            undefined,
            "a successful write retires the alias"
        );
    }
});

test("ACME email dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        acmeEmail: "canonical@example.com",
        acme_email: "legacy@example.com"
    });
    const canonicalLast = canonicalizeConfigPatch({
        acme_email: "legacy@example.com",
        acmeEmail: "canonical@example.com"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        acmeEmail: { email: "malformed" },
        acme_email: "legacy@example.com"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        acme_email: "legacy@example.com",
        acmeEmail: { email: "malformed" }
    });

    assert.equal(legacyLast.acmeEmail, "legacy@example.com", "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.acmeEmail, "canonical@example.com", "reversing property order changes the winner");
    assert.equal(validAliasWinner.acmeEmail, "legacy@example.com", "a later valid alias replaces malformed input");
    assert.deepEqual(
        malformedCanonicalWinner.acmeEmail,
        { email: "malformed" },
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "acme_email"), true, "the alias tombstone is explicit");
        assert.equal(canonical.acme_email, undefined, "a successful write retires the alias");
    }
});

test("ACME staging dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({ acmeStaging: true, acme_staging: false });
    const canonicalLast = canonicalizeConfigPatch({ acme_staging: false, acmeStaging: true });
    const validAliasWinner = canonicalizeConfigPatch({ acmeStaging: "malformed", acme_staging: false });
    const malformedCanonicalWinner = canonicalizeConfigPatch({ acme_staging: false, acmeStaging: "malformed" });

    assert.equal(legacyLast.acmeStaging, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.acmeStaging, true, "reversing property order changes the winner");
    assert.equal(validAliasWinner.acmeStaging, false, "a later valid alias replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.acmeStaging,
        "malformed",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "acme_staging"), true, "the alias tombstone is explicit");
        assert.equal(canonical.acme_staging, undefined, "a successful write retires the alias");
    }
});

test("Cloudflare DDNS enabled dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        cloudflareDdnsEnabled: true,
        cloudflare_ddns_enabled: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        cloudflare_ddns_enabled: false,
        cloudflareDdnsEnabled: true
    });
    const validAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsEnabled: "malformed",
        cloudflare_ddns_enabled: false
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_enabled: false,
        cloudflareDdnsEnabled: "malformed"
    });

    assert.equal(legacyLast.cloudflareDdnsEnabled, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.cloudflareDdnsEnabled, true, "reversing property order changes the winner");
    assert.equal(validAliasWinner.cloudflareDdnsEnabled, false, "a later valid alias replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.cloudflareDdnsEnabled,
        "malformed",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "cloudflare_ddns_enabled"), true, "the alias tombstone is explicit");
        assert.equal(canonical.cloudflare_ddns_enabled, undefined, "a successful write retires the alias");
    }
});

test("Cloudflare DDNS record dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        cloudflareDdnsRecord: "canonical.example.com",
        cloudflare_ddns_record: "legacy.example.com"
    });
    const canonicalLast = canonicalizeConfigPatch({
        cloudflare_ddns_record: "legacy.example.com",
        cloudflareDdnsRecord: "canonical.example.com"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsRecord: { record: "malformed" },
        cloudflare_ddns_record: "legacy.example.com"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_record: "legacy.example.com",
        cloudflareDdnsRecord: { record: "malformed" }
    });

    assert.equal(
        legacyLast.cloudflareDdnsRecord,
        "legacy.example.com",
        "the last submitted spelling keeps winning"
    );
    assert.equal(
        canonicalLast.cloudflareDdnsRecord,
        "canonical.example.com",
        "reversing property order changes the winner"
    );
    assert.equal(
        validAliasWinner.cloudflareDdnsRecord,
        "legacy.example.com",
        "a later valid alias replaces malformed input"
    );
    assert.deepEqual(
        malformedCanonicalWinner.cloudflareDdnsRecord,
        { record: "malformed" },
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "cloudflare_ddns_record"), true, "the alias tombstone is explicit");
        assert.equal(canonical.cloudflare_ddns_record, undefined, "a successful write retires the alias");
    }
});

test("Cloudflare DDNS zone dual-key patches retain generic request-order precedence", () => {
    const aliasLast = canonicalizeConfigPatch({
        cloudflareDdnsZone: "canonical.example.com",
        cloudflare_ddns_zone: ""
    });
    const canonicalLast = canonicalizeConfigPatch({
        cloudflare_ddns_zone: "  Legacy.Example.COM.  ",
        cloudflareDdnsZone: "canonical.example.com"
    });
    const validAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsZone: { zone: "malformed" },
        cloudflare_ddns_zone: "  Legacy.Example.COM.  "
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_zone: { zone: "malformed" },
        cloudflareDdnsZone: "canonical.example.com"
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsZone: "canonical.example.com",
        cloudflare_ddns_zone: { zone: "malformed" }
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_zone: "legacy.example.com",
        cloudflareDdnsZone: { zone: "malformed" }
    });

    assert.equal(aliasLast.cloudflareDdnsZone, "", "the later empty alias remains the effective winner");
    assert.equal(
        canonicalLast.cloudflareDdnsZone,
        "canonical.example.com",
        "reversing property order changes the winner"
    );
    assert.equal(
        validAliasWinner.cloudflareDdnsZone,
        "  Legacy.Example.COM.  ",
        "a later valid alias replaces a malformed canonical loser without normalization"
    );
    assert.equal(
        validCanonicalWinner.cloudflareDdnsZone,
        "canonical.example.com",
        "a later valid canonical value replaces a malformed alias loser"
    );
    for (const [name, canonical] of [
        ["later valid alias", validAliasWinner],
        ["later valid canonical", validCanonicalWinner],
        ["later empty alias", aliasLast],
        ["later canonical", canonicalLast]
    ] as const) {
        assert.equal(parseConfigSafe(canonical).success, true, `${name}: effective winner passes schema`);
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.deepEqual(
            canonical.cloudflareDdnsZone,
            { zone: "malformed" },
            `${name}: malformed winner reaches schema validation`
        );
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        aliasLast,
        canonicalLast,
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "cloudflare_ddns_zone"), true, "the alias tombstone is explicit");
        assert.equal(canonical.cloudflare_ddns_zone, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ cloudflare_ddns_zone: undefined });
    assert.equal(own(tombstone, "cloudflareDdnsZone"), true, "an explicit alias deletion reaches canonical storage");
    assert.equal(tombstone.cloudflareDdnsZone, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "cloudflare_ddns_zone"), true, "the alias tombstone is retained");
    assert.equal(tombstone.cloudflare_ddns_zone, undefined, "the alias is retired alongside the deletion");
});

test("Cloudflare DDNS proxied dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        cloudflareDdnsProxied: true,
        cloudflare_ddns_proxied: false
    });
    const canonicalLast = canonicalizeConfigPatch({
        cloudflare_ddns_proxied: false,
        cloudflareDdnsProxied: true
    });
    const validAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsProxied: "malformed",
        cloudflare_ddns_proxied: false
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_proxied: false,
        cloudflareDdnsProxied: "malformed"
    });

    assert.equal(legacyLast.cloudflareDdnsProxied, false, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.cloudflareDdnsProxied, true, "reversing property order changes the winner");
    assert.equal(validAliasWinner.cloudflareDdnsProxied, false, "a later valid alias replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.cloudflareDdnsProxied,
        "malformed",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "cloudflare_ddns_proxied"), true, "the alias tombstone is explicit");
        assert.equal(canonical.cloudflare_ddns_proxied, undefined, "a successful write retires the alias");
    }
});

test("Open Find My startup dual-key patches retain generic request-order precedence", () => {
    const ordered = [
        {
            name: "legacy false last",
            patch: { openFindmyOnStartup: true, open_findmy_on_startup: false },
            expected: false
        },
        {
            name: "canonical true last",
            patch: { open_findmy_on_startup: false, openFindmyOnStartup: true },
            expected: true
        },
        {
            name: "legacy true last",
            patch: { openFindmyOnStartup: false, open_findmy_on_startup: true },
            expected: true
        },
        {
            name: "canonical false last",
            patch: { open_findmy_on_startup: true, openFindmyOnStartup: false },
            expected: false
        }
    ] as const;
    const validAliasWinner = canonicalizeConfigPatch({
        openFindmyOnStartup: "malformed",
        open_findmy_on_startup: false
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        open_findmy_on_startup: false,
        openFindmyOnStartup: "malformed"
    });

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.openFindmyOnStartup, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "open_findmy_on_startup"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.open_findmy_on_startup, undefined, `${fixture.name}: alias is retired`);
    }
    assert.equal(validAliasWinner.openFindmyOnStartup, false, "a later valid alias replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.openFindmyOnStartup,
        "malformed",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "open_findmy_on_startup"), true, "the alias tombstone is explicit");
        assert.equal(canonical.open_findmy_on_startup, undefined, "a successful write retires the alias");
    }
});

test("Cloudflare DDNS interval dual-key patches retain generic request-order precedence", () => {
    const legacyLast = canonicalizeConfigPatch({
        cloudflareDdnsIntervalSeconds: 600,
        cloudflare_ddns_interval_seconds: 60
    });
    const canonicalLast = canonicalizeConfigPatch({
        cloudflare_ddns_interval_seconds: 60,
        cloudflareDdnsIntervalSeconds: 600
    });
    const validAliasWinner = canonicalizeConfigPatch({
        cloudflareDdnsIntervalSeconds: "malformed",
        cloudflare_ddns_interval_seconds: 60
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        cloudflare_ddns_interval_seconds: 60,
        cloudflareDdnsIntervalSeconds: "malformed"
    });

    assert.equal(legacyLast.cloudflareDdnsIntervalSeconds, 60, "the last submitted spelling keeps winning");
    assert.equal(canonicalLast.cloudflareDdnsIntervalSeconds, 600, "reversing property order changes the winner");
    assert.equal(validAliasWinner.cloudflareDdnsIntervalSeconds, 60, "a later valid alias replaces malformed input");
    assert.equal(
        malformedCanonicalWinner.cloudflareDdnsIntervalSeconds,
        "malformed",
        "a later malformed canonical value still reaches schema validation"
    );
    for (const canonical of [legacyLast, canonicalLast, validAliasWinner, malformedCanonicalWinner]) {
        assert.equal(own(canonical, "cloudflare_ddns_interval_seconds"), true, "the alias tombstone is explicit");
        assert.equal(canonical.cloudflare_ddns_interval_seconds, undefined, "a successful write retires the alias");
    }
});

test("RCS discovery dual-key patches retain generic request-order precedence and schema validation", () => {
    const veryLargeMinutes = Number.MAX_SAFE_INTEGER;
    const ordered = [
        {
            name: "alias minimum last",
            patch: { rcsDiscoveryMinutes: 5, rcs_discovery_minutes: 1 },
            expected: 1
        },
        {
            name: "canonical very large integer last",
            patch: { rcs_discovery_minutes: 1, rcsDiscoveryMinutes: veryLargeMinutes },
            expected: veryLargeMinutes
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.rcsDiscoveryMinutes, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "rcs_discovery_minutes"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.rcs_discovery_minutes, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        rcsDiscoveryMinutes: "malformed",
        rcs_discovery_minutes: 1
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        rcs_discovery_minutes: "malformed",
        rcsDiscoveryMinutes: veryLargeMinutes
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        rcsDiscoveryMinutes: 1,
        rcs_discovery_minutes: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        rcs_discovery_minutes: 1,
        rcsDiscoveryMinutes: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, 1],
        ["later valid canonical", validCanonicalWinner, veryLargeMinutes]
    ] as const) {
        assert.equal(canonical.rcsDiscoveryMinutes, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.rcsDiscoveryMinutes, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "rcs_discovery_minutes"), true, "the alias tombstone is explicit");
        assert.equal(canonical.rcs_discovery_minutes, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ rcs_discovery_minutes: undefined });
    assert.equal(own(tombstone, "rcsDiscoveryMinutes"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.rcsDiscoveryMinutes, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "rcs_discovery_minutes"), true, "the alias tombstone is retained");
    assert.equal(tombstone.rcs_discovery_minutes, undefined, "the alias is retired alongside the deletion");
});

test("RCS reconciliation dual-key patches retain generic request-order precedence and schema validation", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { rcsReconcileEnabled: false, rcs_reconcile_enabled: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { rcs_reconcile_enabled: true, rcsReconcileEnabled: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.rcsReconcileEnabled, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "rcs_reconcile_enabled"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.rcs_reconcile_enabled, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        rcsReconcileEnabled: "malformed",
        rcs_reconcile_enabled: true
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        rcs_reconcile_enabled: "malformed",
        rcsReconcileEnabled: false
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        rcsReconcileEnabled: true,
        rcs_reconcile_enabled: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        rcs_reconcile_enabled: false,
        rcsReconcileEnabled: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.rcsReconcileEnabled, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.rcsReconcileEnabled, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "rcs_reconcile_enabled"), true, "the alias tombstone is explicit");
        assert.equal(canonical.rcs_reconcile_enabled, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ rcs_reconcile_enabled: undefined });
    assert.equal(own(tombstone, "rcsReconcileEnabled"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.rcsReconcileEnabled, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "rcs_reconcile_enabled"), true, "the alias tombstone is retained");
    assert.equal(tombstone.rcs_reconcile_enabled, undefined, "the alias is retired alongside the deletion");
});

test("auto-start toggle dual-key patches retain generic request-order precedence and schema validation", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { autoStart: false, auto_start: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { auto_start: true, autoStart: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.autoStart, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "auto_start"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.auto_start, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({ autoStart: "malformed", auto_start: true });
    const validCanonicalWinner = canonicalizeConfigPatch({ auto_start: "malformed", autoStart: false });
    const malformedAliasWinner = canonicalizeConfigPatch({ autoStart: true, auto_start: "malformed" });
    const malformedCanonicalWinner = canonicalizeConfigPatch({ auto_start: false, autoStart: "malformed" });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.autoStart, expected, `${name}: malformed loser is overwritten`);
        assert.equal(parseConfigSafe(canonical).success, true, `${name}: the established validation gap remains`);
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.autoStart, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "auto_start"), true, "the alias tombstone is explicit");
        assert.equal(canonical.auto_start, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ auto_start: undefined });
    assert.equal(own(tombstone, "autoStart"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.autoStart, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "auto_start"), true, "the alias tombstone is retained");
    assert.equal(tombstone.auto_start, undefined, "the alias is retired alongside the deletion");
});

test("auto-start method compatibility preserves request order, legacy coercion, and alias projection", () => {
    const ordered = [
        {
            name: "removed alias last",
            patch: { autoStartMethod: "unset", auto_start_method: "launch-agent" },
            expected: "login-item"
        },
        {
            name: "current canonical last",
            patch: { auto_start_method: "launch-agent", autoStartMethod: "unset" },
            expected: "unset"
        },
        {
            name: "legacy disabled alias last",
            patch: { autoStartMethod: "login-item", auto_start_method: "none" },
            expected: "unset"
        },
        {
            name: "current enabled canonical last",
            patch: { auto_start_method: "none", autoStartMethod: "login-item" },
            expected: "login-item"
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(own(canonical, "auto_start_method"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.auto_start_method, undefined, `${fixture.name}: alias is retired`);
        const parsed = parseConfigSafe(canonical);
        assert.equal(parsed.success, true, `${fixture.name}: canonicalized patch passes schema`);
        assert.equal(parsed.data.autoStartMethod, fixture.expected, `${fixture.name}: last spelling remains effective`);
    }

    for (const value of ["launchd", true, 1, null, { method: "login-item" }]) {
        const parsed = parseConfigSafe(canonicalizeConfigPatch({ auto_start_method: value }));
        assert.equal(parsed.success, true, `${String(value)}: generic canonical coercion remains accepted`);
        assert.equal(parsed.data.autoStartMethod, "unset", `${String(value)}: unknown effective value fails safe`);
        assert.equal(Object.hasOwn(parsed.data, "auto_start_method"), false, "alias tombstone becomes absence");
    }

    const deletion = canonicalizeConfigPatch({ auto_start_method: undefined });
    assert.equal(own(deletion, "autoStartMethod"), true);
    assert.equal(deletion.autoStartMethod, undefined);
    assert.equal(own(deletion, "auto_start_method"), true);
    assert.equal(deletion.auto_start_method, undefined);

    for (const alias of ["unset", "login-item", "none", "launch-agent"] as const) {
        const canonicalFirst = toLegacyConfigResponse({ autoStartMethod: "unset", auto_start_method: alias });
        const aliasFirst = toLegacyConfigResponse({ auto_start_method: alias, autoStartMethod: "unset" });
        assert.equal(canonicalFirst.auto_start_method, alias, `${alias}: alias wins canonical-first projection`);
        assert.equal(aliasFirst.auto_start_method, alias, `${alias}: alias wins alias-first projection`);
    }
});

test("encrypt-communications dual-key patches retain generic request-order precedence and schema validation", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { encryptComs: false, encrypt_coms: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { encrypt_coms: true, encryptComs: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.encryptComs, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "encrypt_coms"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.encrypt_coms, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        encryptComs: "malformed",
        encrypt_coms: true
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        encrypt_coms: "malformed",
        encryptComs: false
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        encryptComs: true,
        encrypt_coms: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        encrypt_coms: false,
        encryptComs: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.encryptComs, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.encryptComs, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "encrypt_coms"), true, "the alias tombstone is explicit");
        assert.equal(canonical.encrypt_coms, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ encrypt_coms: undefined });
    assert.equal(own(tombstone, "encryptComs"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.encryptComs, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "encrypt_coms"), true, "the alias tombstone is retained");
    assert.equal(tombstone.encrypt_coms, undefined, "the alias is retired alongside the deletion");
});

test("canonicalizeConfigPatch maps both tutorial spellings and boolean values", () => {
    const fixtures: Array<readonly [Record<string, unknown>, "complete" | "required"]> = [
        [{ tutorialIsDone: true }, "complete"],
        [{ tutorialIsDone: false }, "required"],
        [{ tutorial_is_done: true }, "complete"],
        [{ tutorial_is_done: false }, "required"]
    ];

    for (const [patch, expected] of fixtures) {
        const canonical = canonicalizeConfigPatch(patch);
        assert.equal(canonical.setupState, expected);
        assertSetupAliasTombstones(canonical);
    }
});

test("explicit setup state wins over tutorial aliases in both property orders", () => {
    const tutorialFirst = canonicalizeConfigPatch({
        tutorialIsDone: false,
        setup_state: "complete"
    });
    const setupFirst = canonicalizeConfigPatch({
        setupState: "required",
        tutorial_is_done: true
    });

    assert.equal(tutorialFirst.setupState, "complete");
    assert.equal(setupFirst.setupState, "required");
    assertSetupAliasTombstones(tutorialFirst);
    assertSetupAliasTombstones(setupFirst);
});

test("canonical setupState wins over setup_state independent of property order", () => {
    const legacyFirst = canonicalizeConfigPatch({ setup_state: "required", setupState: "complete" });
    const canonicalFirst = canonicalizeConfigPatch({ setupState: "required", setup_state: "complete" });

    assert.equal(legacyFirst.setupState, "complete");
    assert.equal(canonicalFirst.setupState, "required");
});

test("canonicalizeConfigPatch preserves invalid setup and tutorial values for schema validation", () => {
    const invalidMarker = { invalid: true };
    const fixtures: Array<readonly [Record<string, unknown>, unknown]> = [
        [{ setupState: "done" }, "done"],
        [{ setup_state: true }, true],
        [{ tutorialIsDone: "true" }, "true"],
        [{ tutorial_is_done: 1 }, 1],
        [{ tutorial_is_done: invalidMarker }, invalidMarker]
    ];

    for (const [patch, expected] of fixtures) {
        const canonical = canonicalizeConfigPatch(patch);
        assert.equal(canonical.setupState, expected);
        assertSetupAliasTombstones(canonical);
    }
});

test("canonicalizeConfigPatch does not mutate its input", () => {
    const nested = Object.freeze({ nested_key: "unchanged" });
    const patch = Object.freeze({
        socket_port: 1234,
        tutorial_is_done: false,
        nested_value: nested
    });
    const before = structuredClone(patch);

    const canonical = canonicalizeConfigPatch(patch);

    assert.deepEqual(patch, before);
    assert.equal(canonical.nested_value, nested, "an unknown physical key keeps its exact spelling");
    assert.equal(own(canonical, "nestedValue"), false, "the explicit map invents no unknown camel alias");
});

test("toLegacyConfigResponse maps public keys without changing nested values or input", () => {
    const nested = { defaultProvider: "fcm" };
    const record = {
        socketPort: 4321,
        serverAddress: "https://example.test",
        tutorialIsDone: true,
        notifications: nested
    };
    const before = structuredClone(record);

    const legacy = toLegacyConfigResponse(record);

    assert.equal(Object.getPrototypeOf(legacy), null);
    assert.deepEqual({ ...legacy }, {
        socket_port: 4321,
        server_address: "https://example.test",
        tutorial_is_done: true,
        notifications: nested
    });
    assert.equal(legacy.notifications, nested, "nested records are outside this boundary");
    assert.deepEqual(record, before);
});

test("toLegacyConfigResponse keeps the explicit socket-port alias winner in either property order", () => {
    for (const alias of [1, 5678, 65_535] as const) {
        const canonicalFirst = toLegacyConfigResponse({ socketPort: 1234, socket_port: alias });
        const legacyFirst = toLegacyConfigResponse({ socket_port: alias, socketPort: 1234 });

        assert.deepEqual({ ...canonicalFirst }, { socket_port: alias });
        assert.deepEqual({ ...legacyFirst }, { socket_port: alias });
    }
});

test("toLegacyConfigResponse keeps logging alias winners independent of property order", () => {
    const specs = [
        { canonical: "persistLogs", alias: "persist_logs" },
        { canonical: "errorLogIngestionEnabled", alias: "error_log_ingestion_enabled" }
    ] as const;

    for (const spec of specs) {
        const canonicalFirst = toLegacyConfigResponse({
            [spec.canonical]: true,
            [spec.alias]: false
        });
        const legacyFirst = toLegacyConfigResponse({
            [spec.alias]: false,
            [spec.canonical]: true
        });
        assert.deepEqual({ ...canonicalFirst }, { [spec.alias]: false }, `${spec.alias}: canonical first`);
        assert.deepEqual({ ...legacyFirst }, { [spec.alias]: false }, `${spec.alias}: alias first`);
    }
});

test("toLegacyConfigResponse keeps the auto-caffeinate alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        autoCaffeinate: true,
        auto_caffeinate: false
    });
    const legacyFirst = toLegacyConfigResponse({
        auto_caffeinate: false,
        autoCaffeinate: true
    });

    assert.deepEqual({ ...canonicalFirst }, { auto_caffeinate: false });
    assert.deepEqual({ ...legacyFirst }, { auto_caffeinate: false });
});

test("toLegacyConfigResponse keeps the message-backup enabled alias winner for either boolean and order", () => {
    for (const alias of [true, false] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            messageBackupEnabled: !alias,
            message_backup_enabled: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            message_backup_enabled: alias,
            messageBackupEnabled: !alias
        });

        assert.deepEqual({ ...canonicalFirst }, { message_backup_enabled: alias });
        assert.deepEqual({ ...legacyFirst }, { message_backup_enabled: alias });
    }
});

test("toLegacyConfigResponse keeps the message-backup destination-type alias winner in either order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        messageBackupDestinationType: "smb",
        message_backup_destination_type: "folder"
    });
    const legacyFirst = toLegacyConfigResponse({
        message_backup_destination_type: "folder",
        messageBackupDestinationType: "smb"
    });

    assert.deepEqual({ ...canonicalFirst }, { message_backup_destination_type: "folder" });
    assert.deepEqual({ ...legacyFirst }, { message_backup_destination_type: "folder" });
});

test("toLegacyConfigResponse keeps the message-backup folder-path alias winner in either order", () => {
    for (const alias of ["", "  ../legacy/蓝色气泡  "] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            messageBackupFolderPath: "/canonical/path",
            message_backup_folder_path: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            message_backup_folder_path: alias,
            messageBackupFolderPath: "/canonical/path"
        });

        assert.deepEqual({ ...canonicalFirst }, { message_backup_folder_path: alias });
        assert.deepEqual({ ...legacyFirst }, { message_backup_folder_path: alias });
    }
});

test("toLegacyConfigResponse keeps a safe explicit message-backup SMB URL alias winner in either order", () => {
    for (const alias of ["", "//legacy-nas.example/Backups/", "SMB://legacy-nas.example:445/共享/"] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            messageBackupSmbUrl: "smb://canonical.example/share",
            message_backup_smb_url: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            message_backup_smb_url: alias,
            messageBackupSmbUrl: "smb://canonical.example/share"
        });

        assert.deepEqual({ ...canonicalFirst }, { message_backup_smb_url: alias });
        assert.deepEqual({ ...legacyFirst }, { message_backup_smb_url: alias });
    }
});

test("toLegacyConfigResponse keeps the message-backup SMB username alias winner in either order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        messageBackupSmbUsername: "canonical-user",
        message_backup_smb_username: "legacy-user"
    });
    const legacyFirst = toLegacyConfigResponse({
        message_backup_smb_username: "legacy-user",
        messageBackupSmbUsername: "canonical-user"
    });

    assert.deepEqual({ ...canonicalFirst }, { message_backup_smb_username: "legacy-user" });
    assert.deepEqual({ ...legacyFirst }, { message_backup_smb_username: "legacy-user" });
});

test("toLegacyConfigResponse keeps the message-backup interval alias winner in either order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        messageBackupInterval: "weekly",
        message_backup_interval: "hourly"
    });
    const legacyFirst = toLegacyConfigResponse({
        message_backup_interval: "hourly",
        messageBackupInterval: "weekly"
    });

    assert.deepEqual({ ...canonicalFirst }, { message_backup_interval: "hourly" });
    assert.deepEqual({ ...legacyFirst }, { message_backup_interval: "hourly" });
});

test("toLegacyConfigResponse keeps the message-backup retention alias winner in either order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        messageBackupRetainSnapshots: 12,
        message_backup_retain_snapshots: 3
    });
    const legacyFirst = toLegacyConfigResponse({
        message_backup_retain_snapshots: 3,
        messageBackupRetainSnapshots: 12
    });

    assert.deepEqual({ ...canonicalFirst }, { message_backup_retain_snapshots: 3 });
    assert.deepEqual({ ...legacyFirst }, { message_backup_retain_snapshots: 3 });
});

test("toLegacyConfigResponse keeps the ACME email alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        acmeEmail: "canonical@example.com",
        acme_email: "legacy@example.com"
    });
    const legacyFirst = toLegacyConfigResponse({
        acme_email: "legacy@example.com",
        acmeEmail: "canonical@example.com"
    });

    assert.deepEqual({ ...canonicalFirst }, { acme_email: "legacy@example.com" });
    assert.deepEqual({ ...legacyFirst }, { acme_email: "legacy@example.com" });
});

test("toLegacyConfigResponse keeps the ACME staging alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({ acmeStaging: true, acme_staging: false });
    const legacyFirst = toLegacyConfigResponse({ acme_staging: false, acmeStaging: true });

    assert.deepEqual({ ...canonicalFirst }, { acme_staging: false });
    assert.deepEqual({ ...legacyFirst }, { acme_staging: false });
});

test("toLegacyConfigResponse keeps the Cloudflare DDNS enabled alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        cloudflareDdnsEnabled: true,
        cloudflare_ddns_enabled: false
    });
    const legacyFirst = toLegacyConfigResponse({
        cloudflare_ddns_enabled: false,
        cloudflareDdnsEnabled: true
    });

    assert.deepEqual({ ...canonicalFirst }, { cloudflare_ddns_enabled: false });
    assert.deepEqual({ ...legacyFirst }, { cloudflare_ddns_enabled: false });
});

test("toLegacyConfigResponse keeps the Cloudflare DDNS record alias winner in either property order", () => {
    for (const alias of ["legacy.example.com", ""] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            cloudflareDdnsRecord: "canonical.example.com",
            cloudflare_ddns_record: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            cloudflare_ddns_record: alias,
            cloudflareDdnsRecord: "canonical.example.com"
        });

        assert.deepEqual({ ...canonicalFirst }, { cloudflare_ddns_record: alias });
        assert.deepEqual({ ...legacyFirst }, { cloudflare_ddns_record: alias });
    }
});

test("toLegacyConfigResponse keeps the Cloudflare DDNS zone alias winner in either property order", () => {
    for (const alias of ["", "  Legacy.Zone.Example.  ", "MiXeD.Example.COM."] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            cloudflareDdnsZone: "canonical.example.com",
            cloudflare_ddns_zone: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            cloudflare_ddns_zone: alias,
            cloudflareDdnsZone: "canonical.example.com"
        });

        assert.deepEqual({ ...canonicalFirst }, { cloudflare_ddns_zone: alias });
        assert.deepEqual({ ...legacyFirst }, { cloudflare_ddns_zone: alias });
    }
});

test("toLegacyConfigResponse keeps the Cloudflare DDNS proxied alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        cloudflareDdnsProxied: true,
        cloudflare_ddns_proxied: false
    });
    const legacyFirst = toLegacyConfigResponse({
        cloudflare_ddns_proxied: false,
        cloudflareDdnsProxied: true
    });

    assert.deepEqual({ ...canonicalFirst }, { cloudflare_ddns_proxied: false });
    assert.deepEqual({ ...legacyFirst }, { cloudflare_ddns_proxied: false });
});

test("toLegacyConfigResponse keeps the Cloudflare DDNS interval alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        cloudflareDdnsIntervalSeconds: 600,
        cloudflare_ddns_interval_seconds: 60
    });
    const legacyFirst = toLegacyConfigResponse({
        cloudflare_ddns_interval_seconds: 60,
        cloudflareDdnsIntervalSeconds: 600
    });

    assert.deepEqual({ ...canonicalFirst }, { cloudflare_ddns_interval_seconds: 60 });
    assert.deepEqual({ ...legacyFirst }, { cloudflare_ddns_interval_seconds: 60 });
});

test("toLegacyConfigResponse keeps the RCS discovery alias winner in either property order", () => {
    for (const alias of [1, Number.MAX_SAFE_INTEGER] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            rcsDiscoveryMinutes: 5,
            rcs_discovery_minutes: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            rcs_discovery_minutes: alias,
            rcsDiscoveryMinutes: 5
        });

        assert.deepEqual({ ...canonicalFirst }, { rcs_discovery_minutes: alias });
        assert.deepEqual({ ...legacyFirst }, { rcs_discovery_minutes: alias });
    }
});

test("toLegacyConfigResponse keeps boolean compatibility alias winners in either property order", () => {
    const specs = [
        { canonical: "rcsReconcileEnabled", alias: "rcs_reconcile_enabled" },
        { canonical: "autoStart", alias: "auto_start" },
        { canonical: "encryptComs", alias: "encrypt_coms" }
    ] as const;

    for (const spec of specs) {
        for (const fixture of [
            { canonical: true, alias: false },
            { canonical: false, alias: true }
        ] as const) {
            const canonicalFirst = toLegacyConfigResponse({
                [spec.canonical]: fixture.canonical,
                [spec.alias]: fixture.alias
            });
            const legacyFirst = toLegacyConfigResponse({
                [spec.alias]: fixture.alias,
                [spec.canonical]: fixture.canonical
            });

            assert.deepEqual({ ...canonicalFirst }, { [spec.alias]: fixture.alias }, `${spec.alias}: canonical first`);
            assert.deepEqual({ ...legacyFirst }, { [spec.alias]: fixture.alias }, `${spec.alias}: alias first`);
        }
    }
});

test("toLegacyConfigResponse keeps the Open Find My startup alias winner in either property order", () => {
    for (const fixture of [
        { canonical: true, alias: false },
        { canonical: false, alias: true }
    ] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            openFindmyOnStartup: fixture.canonical,
            open_findmy_on_startup: fixture.alias
        });
        const legacyFirst = toLegacyConfigResponse({
            open_findmy_on_startup: fixture.alias,
            openFindmyOnStartup: fixture.canonical
        });

        assert.deepEqual({ ...canonicalFirst }, { open_findmy_on_startup: fixture.alias });
        assert.deepEqual({ ...legacyFirst }, { open_findmy_on_startup: fixture.alias });
    }
});

test("toLegacyConfigResponse keeps the Hide Dock alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({ hideDockIcon: true, hide_dock_icon: false });
    const legacyFirst = toLegacyConfigResponse({ hide_dock_icon: false, hideDockIcon: true });

    assert.deepEqual({ ...canonicalFirst }, { hide_dock_icon: false });
    assert.deepEqual({ ...legacyFirst }, { hide_dock_icon: false });
});

test("toLegacyConfigResponse keeps the Auto Lock alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({ autoLockMac: true, auto_lock_mac: false });
    const legacyFirst = toLegacyConfigResponse({ auto_lock_mac: false, autoLockMac: true });

    assert.deepEqual({ ...canonicalFirst }, { auto_lock_mac: false });
    assert.deepEqual({ ...legacyFirst }, { auto_lock_mac: false });
});

test("toLegacyConfigResponse keeps the custom-certificate alias winner in either property order", () => {
    const canonicalFirst = toLegacyConfigResponse({
        useCustomCertificate: true,
        use_custom_certificate: false
    });
    const legacyFirst = toLegacyConfigResponse({
        use_custom_certificate: false,
        useCustomCertificate: true
    });

    assert.deepEqual({ ...canonicalFirst }, { use_custom_certificate: false });
    assert.deepEqual({ ...legacyFirst }, { use_custom_certificate: false });
});

test("toLegacyConfigResponse reports the defined canonical proxy winner in either order", () => {
    const fixtures = [
        { proxyService: "Zrok", proxy_service: "lan-url" },
        { proxy_service: "lan-url", proxyService: "Zrok" },
        { proxyService: null, proxy_service: "lan-url" },
        { proxy_service: "lan-url", proxyService: null }
    ];

    assert.deepEqual(
        fixtures.map(record => ({ ...toLegacyConfigResponse(record) })),
        [
            { proxy_service: "Zrok" },
            { proxy_service: "Zrok" },
            { proxy_service: null },
            { proxy_service: null }
        ]
    );
    assert.deepEqual(
        { ...toLegacyConfigResponse({ proxyService: undefined, proxy_service: "lan-url" }) },
        { proxy_service: "lan-url" },
        "an internal canonical tombstone does not shadow the legacy fallback"
    );
});

test("canonical output cannot be prototype-polluted by an own __proto__ key", () => {
    const patch = JSON.parse(
        '{"__proto__":{"configCompatibilityPolluted":true},"socket_port":2468}'
    ) as Record<string, unknown>;

    const canonical = canonicalizeConfigPatch(patch);
    const legacy = toLegacyConfigResponse(patch);

    for (const converted of [canonical, legacy]) {
        assert.equal(Object.getPrototypeOf(converted), null);
        assert.equal(own(converted, "__proto__"), true, "the unknown physical key remains an own leaf");
        assert.deepEqual(converted.__proto__, { configCompatibilityPolluted: true });
    }
    assert.equal(canonical.socketPort, 2468);
    assert.equal(canonical.socket_port, undefined);
    assert.equal(legacy.socket_port, 2468);
    assert.equal(
        (Object.prototype as Record<string, unknown>).configCompatibilityPolluted,
        undefined
    );
    assert.equal(({} as Record<string, unknown>).configCompatibilityPolluted, undefined);
});

test("server-address dual-key patches retain generic request-order precedence and schema validation", () => {
    const ordered = [
        {
            name: "historical FTP alias last",
            patch: {
                serverAddress: "https://canonical.example.test",
                server_address: "ftp://legacy.example.test/archive"
            },
            expected: "ftp://legacy.example.test/archive"
        },
        {
            name: "canonical URL last",
            patch: {
                server_address: "ftp://legacy.example.test/archive",
                serverAddress: "https://canonical.example.test"
            },
            expected: "https://canonical.example.test"
        },
        {
            name: "empty alias last",
            patch: { serverAddress: "https://canonical.example.test", server_address: "" },
            expected: ""
        },
        {
            name: "whitespace canonical last",
            patch: { server_address: "https://legacy.example.test", serverAddress: "   " },
            expected: "   "
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.serverAddress, fixture.expected, `${fixture.name}: last spelling wins exactly`);
        assert.equal(own(canonical, "server_address"), true, `${fixture.name}: alias tombstone is explicit`);
        assert.equal(canonical.server_address, undefined, `${fixture.name}: successful write retires the alias`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${fixture.name}: storage schema does not impose secure-URL policy`
        );
    }

    const validAliasWinner = canonicalizeConfigPatch({
        serverAddress: { url: "malformed" },
        server_address: "https://user:password@legacy.example.test/private"
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        server_address: { url: "malformed" },
        serverAddress: "control\u0000\naddress"
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        serverAddress: "https://canonical.example.test",
        server_address: { url: "malformed" }
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        server_address: "https://legacy.example.test",
        serverAddress: 42
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, "https://user:password@legacy.example.test/private"],
        ["later valid canonical", validCanonicalWinner, "control\u0000\naddress"]
    ] as const) {
        assert.equal(canonical.serverAddress, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established generic malformed-loser gap remains`
        );
    }
    for (const [name, canonical, expected] of [
        ["later malformed alias", malformedAliasWinner, { url: "malformed" }],
        ["later malformed canonical", malformedCanonicalWinner, 42]
    ] as const) {
        assert.deepEqual(canonical.serverAddress, expected, `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: defined non-string winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "server_address"), true, "the alias tombstone is explicit");
        assert.equal(canonical.server_address, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ server_address: undefined });
    assert.equal(own(tombstone, "serverAddress"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.serverAddress, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "server_address"), true, "the alias tombstone is retained");
    assert.equal(tombstone.server_address, undefined, "the alias is retired alongside the deletion");
});

test("toLegacyConfigResponse keeps the exact server-address alias winner in either property order", () => {
    for (const alias of [
        "",
        "   ",
        "https://user:password@legacy.example.test/private",
        "ftp://legacy.example.test/archive",
        "control\u0000\naddress"
    ] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            serverAddress: "https://canonical.example.test",
            server_address: alias
        });
        const legacyFirst = toLegacyConfigResponse({
            server_address: alias,
            serverAddress: "https://canonical.example.test"
        });

        assert.deepEqual({ ...canonicalFirst }, { server_address: alias });
        assert.deepEqual({ ...legacyFirst }, { server_address: alias });
    }
});

test("Messages Private API dual-key patches retain generic request order and legacy projection", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { enablePrivateApi: false, enable_private_api: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { enable_private_api: true, enablePrivateApi: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.enablePrivateApi, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "enable_private_api"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.enable_private_api, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        enablePrivateApi: "malformed",
        enable_private_api: true
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        enable_private_api: "malformed",
        enablePrivateApi: false
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        enablePrivateApi: true,
        enable_private_api: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        enable_private_api: false,
        enablePrivateApi: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.enablePrivateApi, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.enablePrivateApi, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "enable_private_api"), true, "the alias tombstone is explicit");
        assert.equal(canonical.enable_private_api, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ enable_private_api: undefined });
    assert.equal(own(tombstone, "enablePrivateApi"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.enablePrivateApi, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "enable_private_api"), true, "the alias tombstone is retained");
    assert.equal(tombstone.enable_private_api, undefined, "the alias is retired alongside the deletion");

    for (const value of [true, false] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            enablePrivateApi: !value,
            enable_private_api: value
        });
        const aliasFirst = toLegacyConfigResponse({
            enable_private_api: value,
            enablePrivateApi: !value
        });
        assert.equal(canonicalFirst.enable_private_api, value, `${value}: alias wins canonical-first projection`);
        assert.equal(aliasFirst.enable_private_api, value, `${value}: alias wins alias-first projection`);
    }
});

test("tunnel-provider patches retain generic request order and exact legacy projection", () => {
    const ordered = [
        {
            name: "current alias last",
            patch: { tunnelProvider: "none", tunnel_provider: "zrok" },
            expectedPatch: "zrok",
            expectedParsed: "zrok"
        },
        {
            name: "current canonical last",
            patch: { tunnel_provider: "zrok", tunnelProvider: "lan" },
            expectedPatch: "lan",
            expectedParsed: "lan"
        },
        {
            name: "retired cloudflare alias last",
            patch: { tunnelProvider: "zrok", tunnel_provider: "cloudflare" },
            expectedPatch: "cloudflare",
            expectedParsed: "none"
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.tunnelProvider, fixture.expectedPatch, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "tunnel_provider"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.tunnel_provider, undefined, `${fixture.name}: alias is retired`);
        const parsed = parseConfigSafe(canonical);
        assert.equal(parsed.success, true, `${fixture.name}: effective winner passes compatibility parsing`);
        if (parsed.success) {
            assert.equal(parsed.data.tunnelProvider, fixture.expectedParsed, `${fixture.name}: parsed canonical value`);
        }
    }

    const validAliasWinner = canonicalizeConfigPatch({
        tunnelProvider: "wireguard",
        tunnel_provider: "zrok"
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        tunnel_provider: "wireguard",
        tunnelProvider: "lan"
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        tunnelProvider: "zrok",
        tunnel_provider: "wireguard"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        tunnel_provider: "lan",
        tunnelProvider: "wireguard"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, "zrok"],
        ["later valid canonical", validCanonicalWinner, "lan"]
    ] as const) {
        assert.equal(canonical.tunnelProvider, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established generic malformed-loser gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tunnelProvider, "wireguard", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "tunnel_provider"), true, "the alias tombstone is explicit");
        assert.equal(canonical.tunnel_provider, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ tunnel_provider: undefined });
    assert.equal(own(tombstone, "tunnelProvider"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.tunnelProvider, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "tunnel_provider"), true, "the alias tombstone is retained");
    assert.equal(tombstone.tunnel_provider, undefined, "the alias is retired alongside the deletion");

    for (const value of ["cloudflare", "zrok", "lan", "none"] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            tunnelProvider: "none",
            tunnel_provider: value
        });
        const aliasFirst = toLegacyConfigResponse({
            tunnel_provider: value,
            tunnelProvider: "none"
        });
        assert.equal(canonicalFirst.tunnel_provider, value, `${value}: explicit alias wins canonical-first`);
        assert.equal(aliasFirst.tunnel_provider, value, `${value}: explicit alias wins alias-first`);
    }
});

test("TLS enablement patches retain generic request order and projection-only alias behavior", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { tlsEnabled: false, tls_enabled: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { tls_enabled: true, tlsEnabled: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.tlsEnabled, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "tls_enabled"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.tls_enabled, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        tlsEnabled: "malformed",
        tls_enabled: true
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        tls_enabled: "malformed",
        tlsEnabled: false
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        tlsEnabled: true,
        tls_enabled: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        tls_enabled: false,
        tlsEnabled: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.tlsEnabled, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tlsEnabled, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "tls_enabled"), true, "the alias tombstone is explicit");
        assert.equal(canonical.tls_enabled, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ tls_enabled: undefined });
    assert.equal(own(tombstone, "tlsEnabled"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.tlsEnabled, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "tls_enabled"), true, "the alias tombstone is retained");
    assert.equal(tombstone.tls_enabled, undefined, "the alias is retired alongside the deletion");

    for (const value of [true, false] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            tlsEnabled: !value,
            tls_enabled: value
        });
        const aliasFirst = toLegacyConfigResponse({
            tls_enabled: value,
            tlsEnabled: !value
        });
        assert.equal(canonicalFirst.tls_enabled, value, `${value}: explicit alias wins canonical-first`);
        assert.equal(aliasFirst.tls_enabled, value, `${value}: explicit alias wins alias-first`);
    }
});

test("TLS-port patches retain generic request order and projection-only alias behavior", () => {
    const ordered = [
        {
            name: "alias last",
            patch: { tlsPort: 8443, tls_port: 9443 },
            expected: 9443
        },
        {
            name: "canonical last",
            patch: { tls_port: 9443, tlsPort: 8443 },
            expected: 8443
        },
        {
            name: "lower-bound alias last",
            patch: { tlsPort: 65_535, tls_port: 1 },
            expected: 1
        },
        {
            name: "upper-bound canonical last",
            patch: { tls_port: 1, tlsPort: 65_535 },
            expected: 65_535
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.tlsPort, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "tls_port"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.tls_port, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        tlsPort: "malformed",
        tls_port: 8443
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        tls_port: "malformed",
        tlsPort: 8443
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        tlsPort: 8443,
        tls_port: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        tls_port: 8443,
        tlsPort: "malformed"
    });

    for (const [name, canonical] of [
        ["later valid alias", validAliasWinner],
        ["later valid canonical", validCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tlsPort, 8443, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tlsPort, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "tls_port"), true, "the alias tombstone is explicit");
        assert.equal(canonical.tls_port, undefined, "the write retires the alias");
    }

    for (const value of [0, 65_536, 8443.5, Number.NaN, Number.POSITIVE_INFINITY] as const) {
        const canonical = canonicalizeConfigPatch({ tls_port: value });
        assert.equal(canonical.tlsPort, value, `${String(value)}: malformed value reaches the schema`);
        assert.equal(parseConfigSafe(canonical).success, false, `${String(value)}: malformed winner is rejected`);
    }

    const tombstone = canonicalizeConfigPatch({ tls_port: undefined });
    assert.equal(own(tombstone, "tlsPort"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.tlsPort, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "tls_port"), true, "the alias tombstone is retained");
    assert.equal(tombstone.tls_port, undefined, "the alias is retired alongside the deletion");

    const canonicalOnly = toLegacyConfigResponse({ tlsPort: 8443 });
    assert.equal(canonicalOnly.tls_port, 8443, "canonical-only state projects to the dashboard spelling");
    const aliasOnly = toLegacyConfigResponse({ tls_port: 9443 });
    assert.equal(aliasOnly.tls_port, 9443, "alias-only state remains byte-exact in dashboard projection");

    for (const value of [1, 8443, 65_535] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            tlsPort: value === 8443 ? 9443 : 8443,
            tls_port: value
        });
        const aliasFirst = toLegacyConfigResponse({
            tls_port: value,
            tlsPort: value === 8443 ? 9443 : 8443
        });
        assert.equal(canonicalFirst.tls_port, value, `${value}: explicit alias wins canonical-first`);
        assert.equal(aliasFirst.tls_port, value, `${value}: explicit alias wins alias-first`);
    }
});

test("TLS-mode patches retain generic request order and projection-only alias behavior", () => {
    const ordered = [
        {
            name: "alias last",
            patch: { tlsMode: "custom", tls_mode: "letsencrypt" },
            expected: "letsencrypt"
        },
        {
            name: "canonical last",
            patch: { tls_mode: "letsencrypt", tlsMode: "custom" },
            expected: "custom"
        },
        {
            name: "default alias last",
            patch: { tlsMode: "custom", tls_mode: "self-signed" },
            expected: "self-signed"
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.tlsMode, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "tls_mode"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.tls_mode, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        tlsMode: "malformed",
        tls_mode: "custom"
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        tls_mode: "malformed",
        tlsMode: "custom"
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        tlsMode: "custom",
        tls_mode: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        tls_mode: "custom",
        tlsMode: "malformed"
    });

    for (const [name, canonical] of [
        ["later valid alias", validAliasWinner],
        ["later valid canonical", validCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tlsMode, "custom", `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.tlsMode, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "tls_mode"), true, "the alias tombstone is explicit");
        assert.equal(canonical.tls_mode, undefined, "the write retires the alias");
    }

    for (const value of ["Self-signed", "lets-encrypt", "CUSTOM", 1, null] as const) {
        const canonical = canonicalizeConfigPatch({ tls_mode: value });
        assert.equal(canonical.tlsMode, value, `${String(value)}: malformed value reaches the schema`);
        assert.equal(parseConfigSafe(canonical).success, false, `${String(value)}: malformed winner is rejected`);
    }

    const tombstone = canonicalizeConfigPatch({ tls_mode: undefined });
    assert.equal(own(tombstone, "tlsMode"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.tlsMode, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "tls_mode"), true, "the alias tombstone is retained");
    assert.equal(tombstone.tls_mode, undefined, "the alias is retired alongside the deletion");

    const canonicalOnly = toLegacyConfigResponse({ tlsMode: "custom" });
    assert.equal(canonicalOnly.tls_mode, "custom", "canonical-only state projects to the dashboard spelling");
    const aliasOnly = toLegacyConfigResponse({ tls_mode: "letsencrypt" });
    assert.equal(aliasOnly.tls_mode, "letsencrypt", "alias-only state remains exact in dashboard projection");

    for (const value of ["self-signed", "letsencrypt", "custom"] as const) {
        const other = value === "custom" ? "self-signed" : "custom";
        const canonicalFirst = toLegacyConfigResponse({
            tlsMode: other,
            tls_mode: value
        });
        const aliasFirst = toLegacyConfigResponse({
            tls_mode: value,
            tlsMode: other
        });
        assert.equal(canonicalFirst.tls_mode, value, `${value}: explicit alias wins canonical-first`);
        assert.equal(aliasFirst.tls_mode, value, `${value}: explicit alias wins alias-first`);
    }
});

test("TLS certificate-path patches stay independent, exact, ordered, and projection-only", () => {
    const leaves = [
        {
            label: "certificate",
            canonicalKey: "tlsCertPath",
            aliasKey: "tls_cert_path",
            canonicalValue: "  ./certificates/Current Cert.pem  ",
            aliasValue: "/Volumes/Legacy Certificates/cert.pem"
        },
        {
            label: "private key",
            canonicalKey: "tlsKeyPath",
            aliasKey: "tls_key_path",
            canonicalValue: "../keys/Current Key.pem\n",
            aliasValue: "  /Volumes/Legacy Keys/key.pem  "
        }
    ] as const;

    for (const leaf of leaves) {
        const aliasLast = canonicalizeConfigPatch({
            [leaf.canonicalKey]: leaf.canonicalValue,
            [leaf.aliasKey]: leaf.aliasValue
        });
        const canonicalLast = canonicalizeConfigPatch({
            [leaf.aliasKey]: leaf.aliasValue,
            [leaf.canonicalKey]: leaf.canonicalValue
        });
        assert.equal(aliasLast[leaf.canonicalKey], leaf.aliasValue, `${leaf.label}: later alias wins exactly`);
        assert.equal(canonicalLast[leaf.canonicalKey], leaf.canonicalValue, `${leaf.label}: later canonical wins exactly`);

        const validAliasWinner = canonicalizeConfigPatch({
            [leaf.canonicalKey]: { malformed: true },
            [leaf.aliasKey]: leaf.aliasValue
        });
        const validCanonicalWinner = canonicalizeConfigPatch({
            [leaf.aliasKey]: { malformed: true },
            [leaf.canonicalKey]: leaf.canonicalValue
        });
        const malformedAliasWinner = canonicalizeConfigPatch({
            [leaf.canonicalKey]: leaf.canonicalValue,
            [leaf.aliasKey]: { malformed: true }
        });
        const malformedCanonicalWinner = canonicalizeConfigPatch({
            [leaf.aliasKey]: leaf.aliasValue,
            [leaf.canonicalKey]: { malformed: true }
        });

        for (const [name, canonical, expected] of [
            ["later valid alias", validAliasWinner, leaf.aliasValue],
            ["later valid canonical", validCanonicalWinner, leaf.canonicalValue]
        ] as const) {
            assert.equal(canonical[leaf.canonicalKey], expected, `${leaf.label}: ${name} stays exact`);
            assert.equal(
                parseConfigSafe(canonical).success,
                true,
                `${leaf.label}: ${name} keeps the established malformed-loser validation gap`
            );
        }
        for (const [name, canonical] of [
            ["later malformed alias", malformedAliasWinner],
            ["later malformed canonical", malformedCanonicalWinner]
        ] as const) {
            assert.deepEqual(
                canonical[leaf.canonicalKey],
                { malformed: true },
                `${leaf.label}: ${name} reaches the parser`
            );
            assert.equal(parseConfigSafe(canonical).success, false, `${leaf.label}: ${name} is rejected`);
        }

        for (const canonical of [
            aliasLast,
            canonicalLast,
            validAliasWinner,
            validCanonicalWinner,
            malformedAliasWinner,
            malformedCanonicalWinner
        ]) {
            assert.equal(own(canonical, leaf.aliasKey), true, `${leaf.label}: alias tombstone is explicit`);
            assert.equal(canonical[leaf.aliasKey], undefined, `${leaf.label}: alias is retired`);
        }

        for (const value of [false, 1, null, { path: leaf.aliasValue }, [leaf.aliasValue]]) {
            const canonical = canonicalizeConfigPatch({ [leaf.aliasKey]: value });
            assert.equal(canonical[leaf.canonicalKey], value, `${leaf.label}: malformed winner reaches the schema`);
            assert.equal(parseConfigSafe(canonical).success, false, `${leaf.label}: malformed winner is rejected`);
        }

        const tombstone = canonicalizeConfigPatch({ [leaf.aliasKey]: undefined });
        assert.equal(own(tombstone, leaf.canonicalKey), true, `${leaf.label}: alias deletion reaches canonical storage`);
        assert.equal(tombstone[leaf.canonicalKey], undefined, `${leaf.label}: canonical deletion stays explicit`);
        assert.equal(own(tombstone, leaf.aliasKey), true, `${leaf.label}: alias deletion remains explicit`);
        assert.equal(tombstone[leaf.aliasKey], undefined, `${leaf.label}: alias deletion retires the alias`);

        const canonicalOnly = toLegacyConfigResponse({ [leaf.canonicalKey]: leaf.canonicalValue });
        assert.equal(
            canonicalOnly[leaf.aliasKey],
            leaf.canonicalValue,
            `${leaf.label}: canonical state projects without normalizing the path`
        );
        const aliasOnly = toLegacyConfigResponse({ [leaf.aliasKey]: leaf.aliasValue });
        assert.equal(aliasOnly[leaf.aliasKey], leaf.aliasValue, `${leaf.label}: alias-only projection stays exact`);
        for (const projected of [
            toLegacyConfigResponse({
                [leaf.canonicalKey]: leaf.canonicalValue,
                [leaf.aliasKey]: leaf.aliasValue
            }),
            toLegacyConfigResponse({
                [leaf.aliasKey]: leaf.aliasValue,
                [leaf.canonicalKey]: leaf.canonicalValue
            })
        ]) {
            assert.equal(
                projected[leaf.aliasKey],
                leaf.aliasValue,
                `${leaf.label}: an explicit projection leaf wins independent of property order`
            );
        }
    }

    for (const patch of [
        { tlsCertPath: "  certificate-only.pem  " },
        { tlsKeyPath: "" },
        { tls_cert_path: "" },
        { tls_key_path: "  key-only.pem  " }
    ]) {
        const canonical = canonicalizeConfigPatch(patch);
        assert.equal(parseConfigSafe(canonical).success, true, "each exact string leaf is valid without its pair");
    }
});

test("FaceTime Private API dual-key patches retain generic request order and legacy projection", () => {
    const ordered = [
        {
            name: "enabled alias last",
            patch: { enableFtPrivateApi: false, enable_ft_private_api: true },
            expected: true
        },
        {
            name: "disabled canonical last",
            patch: { enable_ft_private_api: true, enableFtPrivateApi: false },
            expected: false
        }
    ] as const;

    for (const fixture of ordered) {
        const canonical = canonicalizeConfigPatch(fixture.patch);
        assert.equal(canonical.enableFtPrivateApi, fixture.expected, `${fixture.name}: last spelling wins`);
        assert.equal(own(canonical, "enable_ft_private_api"), true, `${fixture.name}: tombstone is explicit`);
        assert.equal(canonical.enable_ft_private_api, undefined, `${fixture.name}: alias is retired`);
        assert.equal(parseConfigSafe(canonical).success, true, `${fixture.name}: effective winner passes schema`);
    }

    const validAliasWinner = canonicalizeConfigPatch({
        enableFtPrivateApi: "malformed",
        enable_ft_private_api: true
    });
    const validCanonicalWinner = canonicalizeConfigPatch({
        enable_ft_private_api: "malformed",
        enableFtPrivateApi: false
    });
    const malformedAliasWinner = canonicalizeConfigPatch({
        enableFtPrivateApi: true,
        enable_ft_private_api: "malformed"
    });
    const malformedCanonicalWinner = canonicalizeConfigPatch({
        enable_ft_private_api: false,
        enableFtPrivateApi: "malformed"
    });

    for (const [name, canonical, expected] of [
        ["later valid alias", validAliasWinner, true],
        ["later valid canonical", validCanonicalWinner, false]
    ] as const) {
        assert.equal(canonical.enableFtPrivateApi, expected, `${name}: malformed loser is overwritten`);
        assert.equal(
            parseConfigSafe(canonical).success,
            true,
            `${name}: the established malformed-loser validation gap remains`
        );
    }
    for (const [name, canonical] of [
        ["later malformed alias", malformedAliasWinner],
        ["later malformed canonical", malformedCanonicalWinner]
    ] as const) {
        assert.equal(canonical.enableFtPrivateApi, "malformed", `${name}: malformed winner reaches the parser`);
        assert.equal(parseConfigSafe(canonical).success, false, `${name}: malformed winner is rejected`);
    }
    for (const canonical of [
        validAliasWinner,
        validCanonicalWinner,
        malformedAliasWinner,
        malformedCanonicalWinner
    ]) {
        assert.equal(own(canonical, "enable_ft_private_api"), true, "the alias tombstone is explicit");
        assert.equal(canonical.enable_ft_private_api, undefined, "the write retires the alias");
    }

    const tombstone = canonicalizeConfigPatch({ enable_ft_private_api: undefined });
    assert.equal(own(tombstone, "enableFtPrivateApi"), true, "an alias deletion reaches canonical storage");
    assert.equal(tombstone.enableFtPrivateApi, undefined, "the deletion remains an explicit tombstone");
    assert.equal(own(tombstone, "enable_ft_private_api"), true, "the alias tombstone is retained");
    assert.equal(tombstone.enable_ft_private_api, undefined, "the alias is retired alongside the deletion");

    for (const value of [true, false] as const) {
        const canonicalFirst = toLegacyConfigResponse({
            enableFtPrivateApi: !value,
            enable_ft_private_api: value
        });
        const aliasFirst = toLegacyConfigResponse({
            enable_ft_private_api: value,
            enableFtPrivateApi: !value
        });
        assert.equal(canonicalFirst.enable_ft_private_api, value, `${value}: alias wins canonical-first projection`);
        assert.equal(aliasFirst.enable_ft_private_api, value, `${value}: alias wins alias-first projection`);
    }
});

test("ARCH-04 product-independent alias patches retain generic order, tombstones, and projection", () => {
    const fixtures: ReadonlyArray<{
        label: string;
        canonicalKey: "tlsDomain" | "rcsEnabled" | "rcsPingMinutes";
        aliasKey: "tls_domain" | "rcs_enabled" | "rcs_ping_minutes";
        canonicalValue: string | boolean | number;
        aliasValue: string | boolean | number;
        malformedValue: unknown;
    }> = [
        {
            label: "TLS domain",
            canonicalKey: "tlsDomain",
            aliasKey: "tls_domain",
            canonicalValue: "canonical.example.test",
            aliasValue: "  Legacy.Example.TEST\n",
            malformedValue: { domain: "legacy.example.test" }
        },
        {
            label: "RCS enablement",
            canonicalKey: "rcsEnabled",
            aliasKey: "rcs_enabled",
            canonicalValue: true,
            aliasValue: false,
            malformedValue: "true"
        },
        {
            label: "RCS ping cadence",
            canonicalKey: "rcsPingMinutes",
            aliasKey: "rcs_ping_minutes",
            canonicalValue: 30,
            aliasValue: 120,
            malformedValue: 240
        }
    ];

    for (const fixture of fixtures) {
        const aliasLast = canonicalizeConfigPatch({
            [fixture.canonicalKey]: fixture.canonicalValue,
            [fixture.aliasKey]: fixture.aliasValue
        });
        const canonicalLast = canonicalizeConfigPatch({
            [fixture.aliasKey]: fixture.aliasValue,
            [fixture.canonicalKey]: fixture.canonicalValue
        });
        assert.equal(aliasLast[fixture.canonicalKey], fixture.aliasValue, `${fixture.label}: later alias wins`);
        assert.equal(
            canonicalLast[fixture.canonicalKey],
            fixture.canonicalValue,
            `${fixture.label}: later canonical wins`
        );

        const validAliasWinner = canonicalizeConfigPatch({
            [fixture.canonicalKey]: fixture.malformedValue,
            [fixture.aliasKey]: fixture.aliasValue
        });
        const validCanonicalWinner = canonicalizeConfigPatch({
            [fixture.aliasKey]: fixture.malformedValue,
            [fixture.canonicalKey]: fixture.canonicalValue
        });
        const malformedAliasWinner = canonicalizeConfigPatch({
            [fixture.canonicalKey]: fixture.canonicalValue,
            [fixture.aliasKey]: fixture.malformedValue
        });
        const malformedCanonicalWinner = canonicalizeConfigPatch({
            [fixture.aliasKey]: fixture.aliasValue,
            [fixture.canonicalKey]: fixture.malformedValue
        });

        for (const [name, patch] of [
            ["later valid alias", validAliasWinner],
            ["later valid canonical", validCanonicalWinner]
        ] as const) {
            assert.equal(
                parseConfigSafe(patch).success,
                true,
                `${fixture.label}: ${name} preserves the established malformed-loser gap`
            );
        }
        for (const [name, patch] of [
            ["later malformed alias", malformedAliasWinner],
            ["later malformed canonical", malformedCanonicalWinner]
        ] as const) {
            assert.equal(parseConfigSafe(patch).success, false, `${fixture.label}: ${name} rejects atomically`);
        }

        for (const patch of [
            aliasLast,
            canonicalLast,
            validAliasWinner,
            validCanonicalWinner,
            malformedAliasWinner,
            malformedCanonicalWinner
        ]) {
            assert.equal(own(patch, fixture.aliasKey), true, `${fixture.label}: alias tombstone is explicit`);
            assert.equal(patch[fixture.aliasKey], undefined, `${fixture.label}: alias is retired`);
        }

        const deletion = canonicalizeConfigPatch({ [fixture.aliasKey]: undefined });
        assert.equal(own(deletion, fixture.canonicalKey), true, `${fixture.label}: deletion reaches canonical storage`);
        assert.equal(deletion[fixture.canonicalKey], undefined, `${fixture.label}: canonical tombstone is explicit`);
        assert.equal(own(deletion, fixture.aliasKey), true, `${fixture.label}: alias tombstone remains explicit`);
        assert.equal(deletion[fixture.aliasKey], undefined, `${fixture.label}: alias deletion retires its leaf`);

        const canonicalOnly = toLegacyConfigResponse({ [fixture.canonicalKey]: fixture.canonicalValue });
        assert.equal(
            canonicalOnly[fixture.aliasKey],
            fixture.canonicalValue,
            `${fixture.label}: canonical state projects to the legacy key`
        );
        for (const projected of [
            toLegacyConfigResponse({
                [fixture.canonicalKey]: fixture.canonicalValue,
                [fixture.aliasKey]: fixture.aliasValue
            }),
            toLegacyConfigResponse({
                [fixture.aliasKey]: fixture.aliasValue,
                [fixture.canonicalKey]: fixture.canonicalValue
            })
        ]) {
            assert.equal(
                projected[fixture.aliasKey],
                fixture.aliasValue,
                `${fixture.label}: explicit alias wins projection independent of property order`
            );
        }
    }
});

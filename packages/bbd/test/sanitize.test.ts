import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeConfig } from "../src/config/sanitize";
import { type Config, DEFAULT_CONFIG, parseConfig } from "../src/config/configSchema";

test("sanitizeConfig strips every plaintext credential (audit S3/S7)", () => {
    const current = parseConfig({
        password: "super-secret",
        cloudflareDdnsApiToken: "cf-token",
        cloudflare_ddns_api_token: "cf-token-snake",
        messageBackupSmbPassword: "smb-secret",
        serverAddress: "https://example.com",
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                serviceAccount: { project_id: "p", client_email: "e", private_key: "PEM" },
                oauthClientId: "public-client-id.apps.googleusercontent.com",
                oauthClientSecret: "oauth-secret"
            },
            webpush: { enabled: true, vapidPublicKey: "PUB", vapidPrivateKey: "PRIV" }
        }
    });
    // Forge an old/corrupt source object so the public projection remains defense in depth even
    // though current parsing and writes reject these retired credential names.
    const config = {
        ...current,
        zrokToken: "zrok-secret-camel",
        zrok_token: "zrok-secret"
    } as Config;

    const safe = sanitizeConfig(config) as Record<string, any>;

    // Top-level secrets gone.
    assert.equal(safe.password, undefined);
    assert.equal(safe.cloudflareDdnsApiToken, undefined);
    assert.equal(safe.cloudflare_ddns_api_token, undefined);
    assert.equal(safe.messageBackupSmbPassword, undefined);
    assert.equal(safe.zrokToken, undefined);
    assert.equal(safe.zrok_token, undefined);
    // Nested secrets gone.
    assert.equal(safe.notifications.fcm.serviceAccount, undefined);
    assert.equal(safe.notifications.fcm.oauthClientSecret, undefined);
    assert.equal(safe.notifications.webpush.vapidPrivateKey, undefined);

    // Non-secret fields preserved (incl. the public OAuth client id and VAPID public key).
    assert.equal(safe.serverAddress, "https://example.com");
    assert.equal(safe.notifications.fcm.enabled, true);
    assert.equal(safe.notifications.fcm.oauthClientId, "public-client-id.apps.googleusercontent.com");
    assert.equal(safe.notifications.webpush.vapidPublicKey, "PUB");
});

test("sanitizeConfig preserves the reviewed current and legacy dashboard fields", () => {
    const passthroughAliases: Array<readonly [string, string, unknown]> = [
        ["proxyService", "proxy_service", "lan-url"],
        ["startMinimized", "start_minimized", true],
        ["startViaTerminal", "start_via_terminal", true],
        ["useCustomCertificate", "use_custom_certificate", true],
        ["facetimeCalling", "facetime_calling", true],
        ["hideDockIcon", "hide_dock_icon", true]
    ];
    const input: Record<string, unknown> = {};
    for (const [canonical, legacy, value] of passthroughAliases) {
        input[canonical] = value;
        input[legacy] = value;
    }

    const safe = sanitizeConfig(parseConfig(input));

    // Every persisted compatibility field used by the dashboard/shell remains public. Proxy is the
    // reviewed exception: a defined canonical value retires its healthy shadow alias, while other
    // compatibility pairs remain available under both spellings.
    for (const [canonical, legacy, value] of passthroughAliases) {
        assert.deepEqual(safe[canonical], value, `${canonical} should be public`);
        if (canonical === "proxyService") {
            assert.equal(Object.hasOwn(safe, legacy), false, `${legacy} should be retired by canonical proxy state`);
        } else {
            assert.deepEqual(safe[legacy], value, `${legacy} should remain backward compatible`);
        }
    }

    const legacyProxyOnly = sanitizeConfig(parseConfig({ proxy_service: "Dynamic DNS" }));
    assert.equal(legacyProxyOnly.proxy_service, "Dynamic DNS", "an alias-only legacy row remains public");
    assert.equal(Object.hasOwn(legacyProxyOnly, "proxyService"), false);

    // The non-secret typed settings consumed by the UI/API are still projected. Defaults are
    // sufficient here: this assertion guards the response shape, not ConfigSchema validation.
    for (const key of [
        "configSchemaVersion",
        "setupState",
        "socketPort",
        "serverAddress",
        "autoCaffeinate",
        "autoStartMethod",
        "enablePrivateApi",
        "enableFtPrivateApi",
        "encryptComs",
        "tunnelProvider",
        "cloudflareDdnsEnabled",
        "cloudflareDdnsRecord",
        "cloudflareDdnsZone",
        "cloudflareDdnsProxied",
        "cloudflareDdnsIntervalSeconds",
        "tlsEnabled",
        "tlsPort",
        "tlsMode",
        "tlsCertPath",
        "tlsKeyPath",
        "tlsDomain",
        "acmeEmail",
        "acmeStaging",
        "rcsEnabled",
        "rcsPingMinutes",
        "rcsReconcileEnabled",
        "rcsDiscoveryMinutes",
        "openFindmyOnStartup",
        "messageBackupEnabled",
        "messageBackupDestinationType",
        "messageBackupFolderPath",
        "messageBackupSmbUrl",
        "messageBackupSmbUsername",
        "messageBackupInterval",
        "messageBackupRetainSnapshots",
        "persistLogs",
        "errorLogIngestionEnabled"
    ]) {
        assert.ok(Object.prototype.hasOwnProperty.call(safe, key), `${key} should be public`);
    }
});

test("sanitizeConfig never projects retired runtime identity, Zrok or Auto Lock config fields", () => {
    const retiredFields = {
        computerId: "PRIVATE_RETIRED_COMPUTER_CANARY",
        computer_id: "PRIVATE_RETIRED_COMPUTER_ALIAS_CANARY",
        detectedImessage: "PRIVATE_RETIRED_ACCOUNT_CANARY@example.test",
        detected_imessage: "PRIVATE_RETIRED_ACCOUNT_ALIAS_CANARY@example.test",
        zrokReserveTunnel: "PRIVATE_RETIRED_ZROK_RESERVE_CANARY",
        zrok_reserve_tunnel: "PRIVATE_RETIRED_ZROK_RESERVE_ALIAS_CANARY",
        zrokReservedName: "PRIVATE_RETIRED_ZROK_NAME_CANARY",
        zrok_reserved_name: "PRIVATE_RETIRED_ZROK_NAME_ALIAS_CANARY",
        autoLockMac: "PRIVATE_RETIRED_AUTO_LOCK_CANARY",
        auto_lock_mac: "PRIVATE_RETIRED_AUTO_LOCK_ALIAS_CANARY"
    };
    const safe = sanitizeConfig({
        ...parseConfig({}),
        ...retiredFields
    } as Config);

    for (const key of Object.keys(retiredFields)) {
        assert.equal(Object.hasOwn(safe, key), false, `${key} must not be public configuration`);
    }
    for (const value of Object.values(retiredFields)) {
        assert.equal(JSON.stringify(safe).includes(value), false, "retired values must not be reflected");
    }
});

test("sanitizeConfig derives both tutorial compatibility fields from authoritative setupState", () => {
    const completeWithStaleFalseAliases = parseConfig({
        ...DEFAULT_CONFIG,
        setupState: "complete",
        tutorialIsDone: false,
        tutorial_is_done: false
    });
    const requiredWithStaleTrueAliases = parseConfig({
        ...DEFAULT_CONFIG,
        setupState: "required",
        tutorialIsDone: true,
        tutorial_is_done: true
    });

    const complete = sanitizeConfig(completeWithStaleFalseAliases);
    assert.equal(complete.configSchemaVersion, 1);
    assert.equal(complete.setupState, "complete");
    assert.equal(complete.tutorialIsDone, true);
    assert.equal(complete.tutorial_is_done, true);

    const required = sanitizeConfig(requiredWithStaleTrueAliases);
    assert.equal(required.configSchemaVersion, 1);
    assert.equal(required.setupState, "required");
    assert.equal(required.tutorialIsDone, false);
    assert.equal(required.tutorial_is_done, false);
});

test("sanitizeConfig excludes unknown top-level, nested, and misleadingly named fields by default", () => {
    const base = parseConfig({
        serverAddress: "https://example.test",
        notifications: {
            defaultProvider: "fcm",
            fcm: { enabled: true, oauthClientId: "public-client" },
            webpush: { enabled: true, vapidPublicKey: "PUBLIC", vapidSubject: "mailto:owner@example.test" }
        }
    });
    const configWithCanaries = {
        ...base,
        futureProviderCredential: "UNKNOWN_TOP_LEVEL_SECRET",
        // This looks harmless on purpose: safety must not depend on secret-ish key names.
        displayName: "MISLEADING_NAME_SECRET",
        notifications: {
            ...base.notifications,
            legacyProvider: { credential: "UNKNOWN_NOTIFICATION_SECRET" },
            fcm: {
                ...base.notifications.fcm,
                futureCredential: "UNKNOWN_NESTED_SECRET",
                displayLabel: "MISLEADING_NESTED_NAME_SECRET"
            },
            webpush: {
                ...base.notifications.webpush,
                legacyPrivateMaterial: "UNKNOWN_WEBPUSH_SECRET"
            }
        }
    } as typeof base;

    const safe = sanitizeConfig(configWithCanaries);
    const serialized = JSON.stringify(safe);

    assert.equal(safe.futureProviderCredential, undefined);
    assert.equal(safe.displayName, undefined);
    const notifications = safe.notifications as Record<string, unknown>;
    assert.equal(notifications.legacyProvider, undefined);
    assert.equal((notifications.fcm as Record<string, unknown>).futureCredential, undefined);
    assert.equal((notifications.fcm as Record<string, unknown>).displayLabel, undefined);
    assert.equal((notifications.webpush as Record<string, unknown>).legacyPrivateMaterial, undefined);
    for (const canary of [
        "UNKNOWN_TOP_LEVEL_SECRET",
        "MISLEADING_NAME_SECRET",
        "UNKNOWN_NOTIFICATION_SECRET",
        "UNKNOWN_NESTED_SECRET",
        "MISLEADING_NESTED_NAME_SECRET",
        "UNKNOWN_WEBPUSH_SECRET"
    ]) {
        assert.ok(!serialized.includes(canary), `${canary} must not cross the public config boundary`);
    }

    // Positive controls: reviewed nested public metadata still crosses the boundary.
    assert.equal((notifications.fcm as Record<string, unknown>).oauthClientId, "public-client");
    assert.equal((notifications.webpush as Record<string, unknown>).vapidPublicKey, "PUBLIC");
});

test("sanitizeConfig leaves out a stored notifications object that it cannot rebuild", () => {
    // notifications is both a stored field and a response field, but the stored object also holds the
    // notification secrets, so it must never be copied whole. Forge one without webpush so the rebuild
    // from the nested allowlists cannot finish.
    const config = {
        ...parseConfig({}),
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                serviceAccount: "UNREBUILT_FCM_SERVICE_ACCOUNT_CANARY",
                oauthClientSecret: "UNREBUILT_FCM_OAUTH_SECRET_CANARY"
            }
        }
    } as Config;

    const safe = sanitizeConfig(config);

    assert.equal(Object.hasOwn(safe, "notifications"), false, "the notifications object is left out");
    for (const canary of ["UNREBUILT_FCM_SERVICE_ACCOUNT_CANARY", "UNREBUILT_FCM_OAUTH_SECRET_CANARY"]) {
        assert.ok(!JSON.stringify(safe).includes(canary), `${canary} must not cross the public config boundary`);
    }
});

/**
 * Pure key-shape compatibility helpers shared by legacy admin surfaces.
 *
 * Current daemon configuration is camelCase. The dashboard's legacy wire contract is snake_case.
 * Keep that translation here so schema validation and storage can use one canonical shape.
 */

import { CONFIG_PATCH_KEY_FAMILIES } from "@bluebubbles/admin-contract";

type ConfigRecord = Readonly<Record<string, unknown>>;
type ConfigPatchKeyFamily = (typeof CONFIG_PATCH_KEY_FAMILIES)[number];

const SETUP_KEYS = new Set(["setupState", "setup_state"]);
const TUTORIAL_KEYS = new Set(["tutorialIsDone", "tutorial_is_done"]);
const PROXY_SERVICE_KEYS = new Set(["proxyService", "proxy_service"]);

const hasOwn = (record: ConfigRecord, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key);

const createSafeRecord = (): Record<string, unknown> =>
    Object.create(null) as Record<string, unknown>;

/** Exact physical-key lookup. Unknown persisted keys remain byte-for-byte outside this adapter. */
const CONFIG_PATCH_FAMILY_BY_KEY = new Map<string, ConfigPatchKeyFamily>();
for (const family of CONFIG_PATCH_KEY_FAMILIES) {
    CONFIG_PATCH_FAMILY_BY_KEY.set(family.canonical, family);
    if (family.alias !== null) CONFIG_PATCH_FAMILY_BY_KEY.set(family.alias, family);
}

/**
 * Convert a legacy top-level config patch to the daemon's canonical camelCase shape.
 *
 * Invalid values are deliberately preserved so the config schema remains the authority that
 * accepts or rejects them. Undefined aliases are tombstones for shallow in-memory merges; JSON
 * persistence omits them on the next successful write.
 */
export function canonicalizeConfigPatch(patch: ConfigRecord): Record<string, unknown> {
    const canonical = createSafeRecord();

    for (const [key, value] of Object.entries(patch)) {
        if (SETUP_KEYS.has(key) || TUTORIAL_KEYS.has(key) || PROXY_SERVICE_KEYS.has(key)) continue;

        const family = CONFIG_PATCH_FAMILY_BY_KEY.get(key);
        if (!family) {
            // The public 100-key contract rejects unknown writes before this helper. Preserve an
            // unexpected physical key for direct/internal callers without inventing authority for
            // a differently-cased spelling.
            canonical[key] = value;
            continue;
        }

        canonical[family.canonical] = value;
        if (family.alias !== null) canonical[family.alias] = undefined;
    }

    const hasCanonicalProxyService = hasOwn(patch, "proxyService");
    const hasLegacyProxyService = hasOwn(patch, "proxy_service");
    if (hasCanonicalProxyService || hasLegacyProxyService) {
        // Canonical wins independent of request property order. When both spellings are supplied,
        // retain the legacy value through schema validation so a malformed losing value still
        // rejects the entire patch; ConfigSchema removes the healthy shadow after validation.
        canonical.proxyService = hasCanonicalProxyService ? patch.proxyService : patch.proxy_service;
        canonical.proxy_service = hasCanonicalProxyService && hasLegacyProxyService
            ? patch.proxy_service
            : undefined;
    }

    const hasCanonicalSetup = hasOwn(patch, "setupState");
    const hasLegacySetup = hasOwn(patch, "setup_state");
    const hasCanonicalTutorial = hasOwn(patch, "tutorialIsDone");
    const hasLegacyTutorial = hasOwn(patch, "tutorial_is_done");
    const hasSetupCompatibilityKey =
        hasCanonicalSetup || hasLegacySetup || hasCanonicalTutorial || hasLegacyTutorial;

    if (hasSetupCompatibilityKey) {
        if (hasCanonicalSetup || hasLegacySetup) {
            // Current spelling wins over its legacy alias. Either explicit setup spelling wins
            // over tutorial aliases, independent of request property order.
            canonical.setupState = hasCanonicalSetup ? patch.setupState : patch.setup_state;
        } else {
            const tutorialValue = hasCanonicalTutorial ? patch.tutorialIsDone : patch.tutorial_is_done;
            canonical.setupState =
                typeof tutorialValue === "boolean"
                    ? tutorialValue
                        ? "complete"
                        : "required"
                    : tutorialValue;
        }

        canonical.setup_state = undefined;
        canonical.tutorialIsDone = undefined;
        canonical.tutorial_is_done = undefined;
    }

    return canonical;
}

/**
 * Convert a sanitized public config record to the dashboard's legacy snake_case response shape.
 *
 * A sanitized record can temporarily contain both spellings when loading an older database. The
 * defined canonical proxy field is the one reviewed exception: it wins so listener state and the
 * legacy dashboard cannot disagree. Other collisions retain the established already-snake
 * precedence independent of property order.
 */
export function toLegacyConfigResponse(record: ConfigRecord): Record<string, unknown> {
    const legacy = createSafeRecord();
    const explicitLegacyKeys = new Set<string>();
    for (const key of Object.keys(record)) {
        const family = CONFIG_PATCH_FAMILY_BY_KEY.get(key);
        if (family && family.alias !== null && key === family.alias) {
            explicitLegacyKeys.add(family.alias);
        }
    }
    const hasDefinedCanonicalProxyService =
        hasOwn(record, "proxyService") && record.proxyService !== undefined;
    if (hasDefinedCanonicalProxyService) explicitLegacyKeys.delete("proxy_service");

    for (const [key, value] of Object.entries(record)) {
        if (key === "proxyService" && value === undefined) continue;
        if (key === "proxy_service" && hasDefinedCanonicalProxyService) continue;
        const family = CONFIG_PATCH_FAMILY_BY_KEY.get(key);
        const legacyKey = family?.alias ?? key;
        if (
            family &&
            family.alias !== null &&
            key === family.canonical &&
            explicitLegacyKeys.has(family.alias)
        ) continue;
        legacy[legacyKey] = value;
    }

    return legacy;
}

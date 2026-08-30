import {
    ADMIN_CAPABILITY_DEFINITIONS,
    liveValidationForCapabilityStatus,
    requiredRuntimeUnavailableReasonForCapability,
    staticUnavailableReasonForCapability,
    type AdminCapabilityDeploymentMode,
    type AdminCapabilityEntry,
    type AdminCapabilityId,
    type AdminCapabilityMatrixResult,
    type AdminCapabilityUnavailableReason
} from "@bluebubbles/admin-contract/capabilities";

export interface AdminCapabilityRuntimeFacts {
    platform: string;
    architecture: string;
    deploymentMode: AdminCapabilityDeploymentMode;
    primaryListener: "loopback" | "all_interfaces";
    localAdminAvailable: boolean;
    readPathAvailable: boolean;
    privateApiAvailable: boolean;
    rcsAvailable: boolean;
    zrokAvailable: boolean;
    autoStartAvailable: boolean;
}

const runtimeArchitecture = (
    architecture: string
): AdminCapabilityMatrixResult["runtime"]["architecture"] =>
    architecture === "arm64" || architecture === "x64" ? architecture : "other";

const capabilityDependencyAvailable = (
    id: AdminCapabilityId,
    facts: AdminCapabilityRuntimeFacts
): boolean => {
    switch (id) {
        case "messaging.imessage.read":
            return facts.readPathAvailable;
        case "messaging.imessage.private_api":
            return facts.privateApiAvailable;
        case "messaging.rcs":
            return facts.rcsAvailable;
        case "findmy.key_import":
        case "remote_access.lan":
            return facts.localAdminAvailable;
        case "remote_access.zrok":
            return facts.zrokAvailable;
        case "system.auto_start":
            return facts.localAdminAvailable && facts.autoStartAvailable;
        case "deployment.headless":
            return facts.deploymentMode === "headless";
        default:
            return true;
    }
};

const unavailableReason = (
    definition: (typeof ADMIN_CAPABILITY_DEFINITIONS)[number],
    facts: AdminCapabilityRuntimeFacts
): AdminCapabilityUnavailableReason | null => {
    const architecture = runtimeArchitecture(facts.architecture);
    const staticReason = staticUnavailableReasonForCapability(definition, {
        platform: facts.platform === "darwin" ? "darwin" : "other",
        architecture,
        deploymentMode: facts.deploymentMode
    });
    if (staticReason) return staticReason;
    const requiredRuntimeReason = requiredRuntimeUnavailableReasonForCapability(
        definition.id,
        facts
    );
    if (requiredRuntimeReason) return requiredRuntimeReason;
    if (!capabilityDependencyAvailable(definition.id, facts)) {
        if (
            definition.id === "findmy.key_import" ||
            definition.id === "remote_access.lan" ||
            definition.id === "system.auto_start"
        ) {
            return facts.localAdminAvailable ? "runtime_dependency" : "local_admin_required";
        }
        return "runtime_dependency";
    }
    return null;
};

/** Build one immutable snapshot from the shared catalog and current daemon-owned facts. */
export function buildAdminCapabilityMatrix(
    facts: AdminCapabilityRuntimeFacts
) {
    const capabilities = ADMIN_CAPABILITY_DEFINITIONS.map(definition => {
        const reason = unavailableReason(definition, facts);
        const shared = {
            ...definition,
            transports: [...definition.transports],
            listeners: [...definition.listeners],
            architectures: [...definition.architectures],
            modes: [...definition.modes],
            liveValidation: liveValidationForCapabilityStatus(definition.status)
        };
        if (reason === null) {
            return {
                ...shared,
                availability: "available",
                unavailableReason: null
            } satisfies AdminCapabilityEntry;
        }
        return {
            ...shared,
            availability: "unavailable",
            unavailableReason: reason
        } satisfies AdminCapabilityEntry;
    });

    return {
        schemaVersion: 1,
        runtime: {
            platform: facts.platform === "darwin" ? "darwin" : "other",
            architecture: runtimeArchitecture(facts.architecture),
            deploymentMode: facts.deploymentMode,
            primaryListener: facts.primaryListener,
            localAdminAvailable: facts.localAdminAvailable
        },
        capabilities
    } satisfies AdminCapabilityMatrixResult;
}

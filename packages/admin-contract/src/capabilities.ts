/**
 * Browser-safe product capability vocabulary. Static maturity and scope live here so the daemon,
 * dashboard, and documentation can refer to one stable set of identifiers. Runtime availability is
 * deliberately absent from this catalog: the daemon adds it from the current process/build facts.
 */

export const ADMIN_CAPABILITY_STATUS_VALUES = Object.freeze([
    "implemented",
    "experimental",
    "live_verified",
    "unsupported",
    "deferred"
] as const);
export type AdminCapabilityStatus = (typeof ADMIN_CAPABILITY_STATUS_VALUES)[number];

export const ADMIN_CAPABILITY_LIVE_VALIDATION_VALUES = Object.freeze([
    "pending",
    "verified",
    "not_applicable"
] as const);
export type AdminCapabilityLiveValidation =
    (typeof ADMIN_CAPABILITY_LIVE_VALIDATION_VALUES)[number];

export const ADMIN_CAPABILITY_TRANSPORT_VALUES = Object.freeze([
    "rest",
    "socket",
    "electron_bridge",
    "daemon_process"
] as const);
export type AdminCapabilityTransport = (typeof ADMIN_CAPABILITY_TRANSPORT_VALUES)[number];

export const ADMIN_CAPABILITY_LISTENER_VALUES = Object.freeze([
    "local_primary",
    "public_api"
] as const);
export type AdminCapabilityListener = (typeof ADMIN_CAPABILITY_LISTENER_VALUES)[number];

export const ADMIN_CAPABILITY_ARCHITECTURE_VALUES = Object.freeze(["arm64", "x64"] as const);
export type AdminCapabilityArchitecture =
    (typeof ADMIN_CAPABILITY_ARCHITECTURE_VALUES)[number];

export const ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES = Object.freeze([
    "packaged",
    "electron_development",
    "headless"
] as const);
export type AdminCapabilityDeploymentMode =
    (typeof ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES)[number];

export const ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES = Object.freeze([
    "unsupported_platform",
    "unsupported_architecture",
    "deployment_mode",
    "local_admin_required",
    "runtime_dependency",
    "unsupported",
    "deferred"
] as const);
export type AdminCapabilityUnavailableReason =
    (typeof ADMIN_CAPABILITY_UNAVAILABLE_REASON_VALUES)[number];

export interface AdminCapabilityDefinitionShape {
    id: string;
    label: string;
    description: string;
    status: AdminCapabilityStatus;
    transports: readonly AdminCapabilityTransport[];
    listeners: readonly AdminCapabilityListener[];
    architectures: readonly AdminCapabilityArchitecture[];
    modes: readonly AdminCapabilityDeploymentMode[];
}

const ALL_MODES = ADMIN_CAPABILITY_DEPLOYMENT_MODE_VALUES;
const ELECTRON_MODES = Object.freeze(["packaged", "electron_development"] as const);
const PACKAGED_ONLY = Object.freeze(["packaged"] as const);
const LOCAL_AND_PUBLIC = ADMIN_CAPABILITY_LISTENER_VALUES;
const LOCAL_ONLY = Object.freeze(["local_primary"] as const);
const ARM64_ONLY = Object.freeze(["arm64"] as const);

/** Ordered catalog; the order is part of the versioned wire contract. */
export const ADMIN_CAPABILITY_DEFINITIONS = Object.freeze([
    {
        id: "messaging.imessage.read",
        label: "iMessage reads and events",
        description: "Read chats and messages and receive authenticated message events.",
        status: "implemented",
        transports: Object.freeze(["rest", "socket"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "messaging.imessage.private_api",
        label: "Legacy all-purpose iMessage Private API",
        description:
            "The legacy all-purpose mutation mode is retired. Reviewed Messages features are advertised separately in server info.",
        status: "unsupported",
        transports: Object.freeze(["rest", "socket", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ELECTRON_MODES
    },
    {
        id: "messaging.rcs",
        label: "RCS messaging",
        description: "Pair and communicate through the supervised Google Messages sidecar.",
        status: "experimental",
        transports: Object.freeze(["rest", "socket", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "contacts.read",
        label: "Contacts",
        description: "Read the local macOS contacts database through authenticated APIs.",
        status: "implemented",
        transports: Object.freeze(["rest"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "findmy.read",
        label: "Find My reads",
        description: "Read Find My devices, items, and people from local macOS data.",
        status: "implemented",
        transports: Object.freeze(["rest", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "findmy.key_import",
        label: "Find My key import",
        description: "Choose and import local Find My decryption keys through the desktop bridge.",
        status: "implemented",
        transports: Object.freeze(["rest", "electron_bridge"] as const),
        listeners: LOCAL_ONLY,
        architectures: ARM64_ONLY,
        modes: ELECTRON_MODES
    },
    {
        id: "notifications.delivery",
        label: "Push notifications",
        description: "Deliver notifications through FCM or Web Push.",
        status: "implemented",
        transports: Object.freeze(["rest", "socket", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "scheduling.messages",
        label: "Scheduled messages",
        description: "Create, update, cancel, and dispatch daemon-owned scheduled messages.",
        status: "implemented",
        transports: Object.freeze(["rest", "socket", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "webhooks.delivery",
        label: "Webhook delivery",
        description: "Publish reviewed server events to configured HTTPS webhook endpoints.",
        status: "implemented",
        transports: Object.freeze(["rest", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "backup.messages",
        label: "Message backups",
        description: "Create and retain local folder or SMB message backup snapshots.",
        status: "implemented",
        transports: Object.freeze(["rest", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "remote_access.lan",
        label: "LAN access",
        description: "Activate an authenticated LAN address from the local admin dashboard.",
        status: "implemented",
        transports: Object.freeze(["rest", "electron_bridge"] as const),
        listeners: LOCAL_ONLY,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "remote_access.tls",
        label: "Built-in TLS listener",
        description: "Serve authenticated API and socket traffic through the API-only TLS listener.",
        status: "implemented",
        transports: Object.freeze(["rest", "socket", "electron_bridge"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "remote_access.zrok",
        label: "Zrok remote access",
        description: "Expose the restricted API-only listener through a supervised Zrok process.",
        status: "implemented",
        transports: Object.freeze(["rest", "socket", "electron_bridge", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "system.auto_start",
        label: "Auto Start",
        description: "Reconcile the desktop app's per-user startup file for the next login.",
        status: "implemented",
        transports: Object.freeze(["rest", "electron_bridge", "daemon_process"] as const),
        listeners: LOCAL_ONLY,
        architectures: ARM64_ONLY,
        modes: PACKAGED_ONLY
    },
    {
        id: "system.keep_awake",
        label: "Keep awake",
        description: "Hold a supervised macOS power assertion while the configured service is active.",
        status: "implemented",
        transports: Object.freeze(["rest", "electron_bridge", "daemon_process"] as const),
        listeners: LOCAL_ONLY,
        architectures: ARM64_ONLY,
        modes: ALL_MODES
    },
    {
        id: "deployment.headless",
        label: "Headless daemon deployment",
        description: "Run the daemon without the Electron desktop shell.",
        status: "experimental",
        transports: Object.freeze(["rest", "socket", "daemon_process"] as const),
        listeners: LOCAL_AND_PUBLIC,
        architectures: ARM64_ONLY,
        modes: Object.freeze(["headless"] as const)
    },
    {
        id: "release.x64",
        label: "Intel/x64 distribution",
        description: "Build and distribute a supported Intel/x64 product artifact.",
        status: "unsupported",
        transports: Object.freeze([] as const),
        listeners: Object.freeze([] as const),
        architectures: Object.freeze(["x64"] as const),
        modes: Object.freeze(["packaged", "headless"] as const)
    },
    {
        id: "release.auto_update",
        label: "Automatic application updates",
        description: "Download and install signed application updates from the desktop app.",
        status: "deferred",
        transports: Object.freeze([] as const),
        listeners: Object.freeze([] as const),
        architectures: ARM64_ONLY,
        modes: Object.freeze(["packaged"] as const)
    }
] as const satisfies readonly AdminCapabilityDefinitionShape[]);

export type AdminCapabilityId = (typeof ADMIN_CAPABILITY_DEFINITIONS)[number]["id"];
export type AdminCapabilityDefinition = (typeof ADMIN_CAPABILITY_DEFINITIONS)[number];

export const liveValidationForCapabilityStatus = (
    status: AdminCapabilityStatus
): AdminCapabilityLiveValidation => {
    if (status === "live_verified") return "verified";
    if (status === "unsupported" || status === "deferred") return "not_applicable";
    return "pending";
};

export type AdminCapabilityEntry = AdminCapabilityDefinitionShape & {
    id: AdminCapabilityId;
    liveValidation: AdminCapabilityLiveValidation;
} & (
    | { availability: "available"; unavailableReason: null }
    | {
        availability: "unavailable";
        unavailableReason: AdminCapabilityUnavailableReason;
    }
);

export interface AdminCapabilityRuntime {
    platform: "darwin" | "other";
    architecture: "arm64" | "x64" | "other";
    deploymentMode: AdminCapabilityDeploymentMode;
    primaryListener: "loopback" | "all_interfaces";
    localAdminAvailable: boolean;
}

/** Availability rules that depend only on shared catalog scope and public runtime identity. */
export const staticUnavailableReasonForCapability = (
    definition: AdminCapabilityDefinitionShape,
    runtime: Pick<AdminCapabilityRuntime, "platform" | "architecture" | "deploymentMode">
): AdminCapabilityUnavailableReason | null => {
    if (definition.status === "unsupported") return "unsupported";
    if (definition.status === "deferred") return "deferred";
    if (runtime.platform !== "darwin") return "unsupported_platform";
    if (
        runtime.architecture === "other" ||
        !definition.architectures.includes(runtime.architecture)
    ) {
        return "unsupported_architecture";
    }
    if (!definition.modes.includes(runtime.deploymentMode)) return "deployment_mode";
    return null;
};

/** Runtime facts in the public matrix that deterministically require unavailability. */
export const requiredRuntimeUnavailableReasonForCapability = (
    id: AdminCapabilityId,
    runtime: Pick<AdminCapabilityRuntime, "localAdminAvailable">
): AdminCapabilityUnavailableReason | null => {
    if (runtime.localAdminAvailable) return null;
    switch (id) {
        case "findmy.key_import":
        case "remote_access.lan":
        case "system.auto_start":
            return "local_admin_required";
        default:
            return null;
    }
};

/**
 * Dynamic reasons that are semantically possible after static platform/architecture/mode scope
 * succeeds. Keeping this small rule browser-safe lets both contract validators reject impossible
 * combinations without learning daemon-only dependency details.
 */
export const isAllowedDynamicUnavailableReasonForCapability = (
    id: AdminCapabilityId,
    runtime: Pick<AdminCapabilityRuntime, "localAdminAvailable">,
    reason: AdminCapabilityUnavailableReason
): boolean => {
    switch (id) {
        case "messaging.imessage.read":
        case "messaging.imessage.private_api":
        case "messaging.rcs":
        case "remote_access.zrok":
            return reason === "runtime_dependency";
        case "findmy.key_import":
        case "remote_access.lan":
            return !runtime.localAdminAvailable && reason === "local_admin_required";
        case "system.auto_start":
            return reason === (
                runtime.localAdminAvailable ? "runtime_dependency" : "local_admin_required"
            );
        default:
            return false;
    }
};

export interface AdminCapabilityMatrixResult {
    schemaVersion: 1;
    runtime: AdminCapabilityRuntime;
    capabilities: readonly AdminCapabilityEntry[];
}

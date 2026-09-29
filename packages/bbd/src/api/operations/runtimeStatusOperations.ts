import { z } from "zod";
import {
    AdminDashboardOperations,
    AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE,
    KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE,
    KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE,
    PERMISSIONS_SUCCESS_FIXTURE,
    PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    RUNTIME_IDENTITY_DETECTED_FIXTURE,
    TLS_RUNTIME_STATUS_FALLBACK_FIXTURE,
    type AutoStartRuntimeStatus,
    type KeepAwakeRuntimeStatus,
    type PermissionsResult,
    type PrivateApiRequirementsResult,
    type PrivateApiStatus,
    type RuntimeIdentityResult,
    type TlsRuntimeStatus
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { ConfigStore } from "../../data/config-db/ConfigStore";
import type { MacPermissions } from "../../host-platform/MacPermissions";
import type { AutoStartMethod } from "../../host-platform/autoStart";
import type { ChatReader } from "../../data/imessage/ChatReader";

const EmptyInputSchema = z.object({}).strict();

export interface RuntimeStatusSnapshotReader {
    runtimeIdentity(): RuntimeIdentityResult;
    permissions(): PermissionsResult;
    privateApiRequirements(): PrivateApiRequirementsResult;
    privateApiStatus(): PrivateApiStatus;
}
export interface RuntimeStatusSnapshotDeps {
    hostname: () => string;
    chatReader: Pick<ChatReader, "detectImessageAccount">;
    configStore: Pick<ConfigStore, "getConfig">;
    permissions: Pick<MacPermissions, "list">;
}

/** Build one source of live host truth for first-class routes and retained compatibility reads. */
export function createRuntimeStatusSnapshotService(
    deps: RuntimeStatusSnapshotDeps
): RuntimeStatusSnapshotReader {
    return {
        runtimeIdentity: () => ({
            computerId: deps.hostname(),
            imessageAccount: deps.chatReader.detectImessageAccount()
        }),
        permissions: () => deps.permissions.list(),
        privateApiStatus: () => {
            const config = deps.configStore.getConfig();
            return {
                available: false,
                connected: false,
                enabled: config.enablePrivateApi,
                unavailable_reason: "trusted_helper_unavailable",
                ft_available: false,
                ft_connected: false,
                ft_enabled: config.enableFtPrivateApi,
                ft_unavailable_reason: "trusted_helper_unavailable"
            };
        },
        privateApiRequirements: (): PrivateApiRequirementsResult => [
            {
                name: "Broad iMessage mutation helper available",
                pass: false,
                solution:
                    "Only isolated availability, one-to-one plain new-chat, and existing-chat JPEG/PNG/PDF attachment upload have separate admission gates; all other helper mutation commands remain disconnected."
            },
            {
                name: "Broad Private API mutation mode enabled",
                pass: false,
                solution:
                    "The retired mutation mode cannot be enabled; an older saved toggle has no mutation target and may be turned off."
            },
            {
                name: "Mutation helper connected to Messages",
                pass: false,
                solution:
                    "Broad helper injection remains retired even when the separate Messages helper is connected for availability, one-to-one new-chat, or existing-chat attachment upload."
            }
        ]
    };
}

export interface RuntimeStatusOperationDeps {
    snapshots: RuntimeStatusSnapshotReader;
}

export interface TlsRuntimeStatusReader {
    status(): TlsRuntimeStatus;
}

export interface TlsStatusOperationDeps {
    tls: TlsRuntimeStatusReader;
}

export interface KeepAwakeRuntimeReader {
    status(): KeepAwakeRuntimeStatus;
    reconcile(): Promise<KeepAwakeRuntimeStatus>;
}

export interface KeepAwakeOperationDeps {
    keepAwake: KeepAwakeRuntimeReader;
}

export interface AutoStartRuntimeReconciler {
    apply(method: AutoStartMethod): Promise<void>;
    status(): AutoStartRuntimeStatus;
}

export interface AutoStartOperationDeps {
    autoStart: AutoStartRuntimeReconciler;
    configuredMethod(): AutoStartMethod;
}

/** Ordinary password-authenticated runtime status reads used by the dashboard. */
export function buildRuntimeStatusOperations(deps: RuntimeStatusOperationDeps): Operation[] {
    const runtimeIdentity = AdminDashboardOperations.getRuntimeIdentity;
    const permissions = AdminDashboardOperations.getPermissions;
    const privateApiRequirements = AdminDashboardOperations.getPrivateApiRequirements;
    const privateApiStatus = AdminDashboardOperations.getPrivateApiStatus;
    return [
        defineContractOperation({
            name: runtimeIdentity.name,
            method: runtimeIdentity.method,
            path: runtimeIdentity.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: runtimeIdentity.outputSchema,
            summary: "Current hostname and iMessage account detection",
            examples: [{ name: "detected-account", input: {}, output: RUNTIME_IDENTITY_DETECTED_FIXTURE }],
            handler: () => deps.snapshots.runtimeIdentity()
        }),
        defineContractOperation({
            name: permissions.name,
            method: permissions.method,
            path: permissions.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: permissions.outputSchema,
            summary: "Current macOS permission checks",
            examples: [{ name: "permission-snapshot", input: {}, output: PERMISSIONS_SUCCESS_FIXTURE }],
            handler: () => deps.snapshots.permissions()
        }),
        defineContractOperation({
            name: privateApiRequirements.name,
            method: privateApiRequirements.method,
            path: privateApiRequirements.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: privateApiRequirements.outputSchema,
            summary: "Current Private API requirements",
            examples: [{
                name: "helper-unavailable",
                input: {},
                output: PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE
            }],
            handler: () => deps.snapshots.privateApiRequirements()
        }),
        defineContractOperation({
            name: privateApiStatus.name,
            method: privateApiStatus.method,
            path: privateApiStatus.path,
            auth: true,
            deviceScopes: ["server:read"],
            input: EmptyInputSchema,
            outputSchema: privateApiStatus.outputSchema,
            summary: "Current Messages and FaceTime Private API status",
            examples: [{ name: "helper-unavailable", input: {}, output: PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE }],
            handler: () => deps.snapshots.privateApiStatus()
        })
    ];
}

/** Register only after the live TLS listener owner exists; the handler reads its accepted snapshot. */
export function buildTlsStatusOperations(deps: TlsStatusOperationDeps): Operation[] {
    const status = AdminDashboardOperations.getTlsStatus;
    return [
        defineContractOperation({
            name: status.name,
            method: status.method,
            path: status.path,
            auth: true,
            deviceScopes: ["server:read"],
            input: EmptyInputSchema,
            outputSchema: status.outputSchema,
            summary: "Current configured and effective HTTPS listener status",
            examples: [{ name: "self-signed-fallback", input: {}, output: TLS_RUNTIME_STATUS_FALLBACK_FIXTURE }],
            handler: () => deps.tls.status()
        })
    ];
}

/** Register only after the singleton keep-awake supervisor exists. */
export function buildKeepAwakeOperations(deps: KeepAwakeOperationDeps): Operation[] {
    const status = AdminDashboardOperations.getKeepAwakeStatus;
    const reconcile = AdminDashboardOperations.reconcileKeepAwake;
    return [
        defineContractOperation({
            name: status.name,
            method: status.method,
            path: status.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: status.outputSchema,
            summary: "Current configured and supervised macOS keep-awake status",
            examples: [{ name: "disabled", input: {}, output: KEEP_AWAKE_RUNTIME_STATUS_DISABLED_FIXTURE }],
            handler: () => deps.keepAwake.status()
        }),
        defineContractOperation({
            name: reconcile.name,
            method: reconcile.method,
            path: reconcile.path,
            auth: true,
            adminOnly: true,
            input: reconcile.inputSchema,
            outputSchema: reconcile.outputSchema,
            summary: "Reconcile the macOS keep-awake supervisor with saved configuration",
            examples: [{ name: "running", input: {}, output: KEEP_AWAKE_RUNTIME_STATUS_RUNNING_FIXTURE }],
            handler: () => deps.keepAwake.reconcile()
        })
    ];
}

/** Register only after the singleton Auto Start reconciler and canonical config authority exist. */
export function buildAutoStartOperations(deps: AutoStartOperationDeps): Operation[] {
    const status = AdminDashboardOperations.getAutoStartStatus;
    const reconcile = AdminDashboardOperations.reconcileAutoStart;
    return [
        defineContractOperation({
            name: status.name,
            method: status.method,
            path: status.path,
            auth: true,
            input: EmptyInputSchema,
            outputSchema: status.outputSchema,
            summary: "Latest in-process Auto Start reconciliation outcome",
            examples: [{ name: "disabled-next-login", input: {}, output: AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE }],
            handler: () => deps.autoStart.status()
        }),
        defineContractOperation({
            name: reconcile.name,
            method: reconcile.method,
            path: reconcile.path,
            auth: true,
            adminOnly: true,
            input: reconcile.inputSchema,
            outputSchema: reconcile.outputSchema,
            summary: "Reconcile Auto Start with the canonical saved method",
            examples: [{ name: "disabled-next-login", input: {}, output: AUTO_START_RUNTIME_STATUS_DISABLED_FIXTURE }],
            handler: async () => {
                const method = deps.configuredMethod();
                await deps.autoStart.apply(method);
                return deps.autoStart.status();
            }
        })
    ];
}

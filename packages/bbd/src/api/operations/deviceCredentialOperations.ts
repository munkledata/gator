import {
    AdminDashboardOperations,
    RevokeDeviceCredentialResultSchema,
    type IssueDeviceCredentialInput,
    type RevokeDeviceCredentialInput
} from "@bluebubbles/admin-contract";
import { z } from "zod";
import type { AuthenticatedSocketHub } from "../composeAuthenticatedSocketHub";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { Logger } from "../../core/logger";
import type { ConfigStore } from "../../data/config-db/ConfigStore";
import { DeviceCredentialCapacityError, type DeviceCredentialStore } from "../../data/config-db/DeviceCredentialStore";

const NO_INPUT = z.object({}).strict();
const DEVICE_CREDENTIAL_LIMIT_MESSAGE =
    "active device credential limit reached; revoke an existing credential before issuing another";
const DEVICE_CREDENTIAL_LIMIT_ERROR = {
    status: 409,
    description: "The installation already has the maximum number of active device credentials.",
    type: "device_credential_limit",
    retryable: false,
    exampleMessage: DEVICE_CREDENTIAL_LIMIT_MESSAGE,
    fallbackMessage: DEVICE_CREDENTIAL_LIMIT_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_CREDENTIAL_NOT_FOUND_MESSAGE = "device credential was not found";
const DEVICE_CREDENTIAL_NOT_FOUND_ERROR = {
    status: 404,
    description: "The requested device credential does not exist.",
    type: "device_credential_not_found",
    retryable: false,
    exampleMessage: DEVICE_CREDENTIAL_NOT_FOUND_MESSAGE,
    fallbackMessage: DEVICE_CREDENTIAL_NOT_FOUND_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_MESSAGE = "current-device revocation requires a scoped device credential";
const DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_ERROR = {
    status: 403,
    description: "A non-device principal tried to revoke a current scoped device credential.",
    type: "device_credential_self_revoke_required",
    retryable: false,
    exampleMessage: DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_MESSAGE,
    fallbackMessage: DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_MESSAGE
} as const satisfies OperationErrorContract;

class DeviceCredentialLimitOperationError extends Error {
    readonly status = DEVICE_CREDENTIAL_LIMIT_ERROR.status;
    readonly type = DEVICE_CREDENTIAL_LIMIT_ERROR.type;

    constructor() {
        super(DEVICE_CREDENTIAL_LIMIT_MESSAGE);
        this.name = "DeviceCredentialLimitOperationError";
    }
}

class DeviceCredentialNotFoundError extends Error {
    readonly status = DEVICE_CREDENTIAL_NOT_FOUND_ERROR.status;
    readonly type = DEVICE_CREDENTIAL_NOT_FOUND_ERROR.type;

    constructor() {
        super(DEVICE_CREDENTIAL_NOT_FOUND_MESSAGE);
        this.name = "DeviceCredentialNotFoundError";
    }
}

class DeviceCredentialSelfRevokeRequiredError extends Error {
    readonly status = DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_ERROR.status;
    readonly type = DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_ERROR.type;

    constructor() {
        super(DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_MESSAGE);
        this.name = "DeviceCredentialSelfRevokeRequiredError";
    }
}

export interface DeviceCredentialOperationDeps {
    store: Pick<DeviceCredentialStore, "list" | "issue" | "revoke">;
    configStore: Pick<ConfigStore, "removeDevice">;
    sockets: Pick<AuthenticatedSocketHub, "disconnectDeviceCredential">;
    logger: Pick<Logger, "warn">;
}

/** Local-dashboard management plus the narrow current-device self-revocation operation. */
export function buildDeviceCredentialOperations(deps: DeviceCredentialOperationDeps): Operation[] {
    const list = AdminDashboardOperations.listDeviceCredentials;
    const issue = AdminDashboardOperations.issueDeviceCredential;
    const revoke = AdminDashboardOperations.revokeDeviceCredential;
    return [
        defineContractOperation({
            ...list,
            auth: true,
            adminOnly: true,
            input: NO_INPUT,
            summary: "List scoped device credentials without their bearer verifiers",
            handler: () => ({ credentials: deps.store.list() })
        }),
        defineContractOperation({
            ...issue,
            auth: true,
            adminOnly: true,
            input: issue.inputSchema,
            errors: [DEVICE_CREDENTIAL_LIMIT_ERROR],
            summary: "Issue one scoped device bearer after local-admin approval",
            handler: (_context, input: IssueDeviceCredentialInput) => {
                try {
                    return deps.store.issue(input.name, input.scopes);
                } catch (error) {
                    if (error instanceof DeviceCredentialCapacityError) {
                        throw new DeviceCredentialLimitOperationError();
                    }
                    throw error;
                }
            }
        }),
        defineContractOperation({
            ...revoke,
            auth: true,
            adminOnly: true,
            input: revoke.inputSchema,
            errors: [DEVICE_CREDENTIAL_NOT_FOUND_ERROR],
            summary: "Revoke one device bearer and stop its socket and push authorities",
            handler: async (_context, input: RevokeDeviceCredentialInput) => {
                const result = deps.store.revoke(input.id);
                if (!result) throw new DeviceCredentialNotFoundError();

                deps.sockets.disconnectDeviceCredential(result.credential.id);
                let deviceRemoved = false;
                try {
                    await deps.configStore.removeDevice(result.credential.deviceId);
                    deviceRemoved = true;
                } catch {
                    // The credential row remains authoritative: notification fanout checks it and
                    // suppresses this device even if physical push-row cleanup must be retried.
                    deps.logger.warn("device credential revoked; push registration cleanup incomplete");
                }
                return {
                    revoked: result.revoked,
                    deviceId: result.credential.deviceId,
                    deviceRemoved
                };
            }
        }),
        defineContractOperation({
            name: "revoke-current-device-credential",
            method: "POST",
            path: "/api/v1/device-credentials/revoke-self",
            restOnly: true,
            auth: true,
            deviceScopes: ["push:self"],
            allowRevokedDeviceCredential: true,
            input: NO_INPUT,
            outputSchema: RevokeDeviceCredentialResultSchema,
            errors: [DEVICE_CREDENTIAL_SELF_REVOKE_REQUIRED_ERROR],
            examples: [
                {
                    name: "revoked-current-device",
                    input: {},
                    output: {
                        revoked: true,
                        deviceId: "00000000-0000-4000-8000-000000000002",
                        deviceRemoved: true
                    }
                }
            ],
            summary: "Revoke the authenticated scoped bearer and remove only its bound push device",
            handler: async context => {
                const principal = context.principal;
                if (principal?.kind !== "device") {
                    throw new DeviceCredentialSelfRevokeRequiredError();
                }

                const result = deps.store.revoke(principal.credentialId);
                if (result === null || result.credential.deviceId !== principal.deviceId) {
                    // Authentication and scope authorization both re-read this exact durable row
                    // before the handler. A missing or rebound row is therefore an integrity fault,
                    // never permission to revoke or remove a caller-selected replacement.
                    throw new Error("authenticated device credential changed during self-revocation");
                }

                deps.sockets.disconnectDeviceCredential(principal.credentialId);
                let deviceRemoved = false;
                try {
                    await deps.configStore.removeDevice(principal.deviceId);
                    deviceRemoved = true;
                } catch {
                    // Revocation is the authority boundary. A retained physical push row cannot
                    // receive managed fanout and local cleanup can be retried by an administrator.
                    deps.logger.warn("device credential self-revoked; push registration cleanup incomplete");
                }
                return {
                    revoked: result.revoked,
                    deviceId: principal.deviceId,
                    deviceRemoved
                };
            }
        })
    ];
}

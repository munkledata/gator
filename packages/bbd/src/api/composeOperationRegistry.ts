import { withDeviceScopes, type Operation } from "./Operation";
import { buildActionOperations, type ActionOperationDeps } from "./operations/actionOperations";
import { buildCoreOperations, type CoreOperationDeps } from "./operations/coreOperations";
import { buildHandleOperations, type HandleOperationDeps } from "./operations/handleOperations";
import { buildIcloudOperations, type IcloudOperationDeps } from "./operations/icloudOperations";
import { buildIMessageAccountOperations, type IMessageAccountOperationDeps } from "./operations/imessageAccountOperations";
import { buildIMessageAliasOperations, type IMessageAliasOperationDeps } from "./operations/imessageAliasOperations";
import { buildReadOperations, type ReadOperationDeps } from "./operations/readOperations";
import { buildRecoveryOperations, withRepairSnapshotPageFence } from "./operations/recoveryOperations";
import { OperationRegistry } from "./registry";
import type { RepairSnapshotFence } from "../recovery/RepairSnapshotFence";
import { buildMessageStateOperations, type MessageStateOperationDeps } from "./operations/messageStateOperations";

export interface OperationRegistryCompositionOptions {
    downloadGrantOperations: readonly Operation[];
    urlPreviewOperations: readonly Operation[];
    core: CoreOperationDeps;
    diagnosticOperations: readonly Operation[];
    deviceCredentialOperations: readonly Operation[];
    alertOperations: readonly Operation[];
    runtimeStatusOperations: readonly Operation[];
    read: ReadOperationDeps;
    repairSnapshotFence: RepairSnapshotFence;
    messageState?: MessageStateOperationDeps;
    statsOperations: readonly Operation[];
    // The RCS cache is required here, unlike in the operations' own deps: without it RCS text and
    // new-chat sends would quietly use the long tmp id again, new chats would not be cached, and
    // every test would still pass.
    action: ActionOperationDeps & Required<Pick<ActionOperationDeps, "rcsCache">>;
    handle: HandleOperationDeps;
    icloud: IcloudOperationDeps;
    imessageAccount: IMessageAccountOperationDeps;
    imessageAlias: IMessageAliasOperationDeps;
    contactOperations: readonly Operation[];
    faceTimeOperations: readonly Operation[];
    findMyOperations: readonly Operation[];
}

/**
 * Builds the initial API operation surface in registration order and returns the same live
 * registry that later-composed subsystems extend at their existing composition points.
 */
export function composeOperationRegistry(options: OperationRegistryCompositionOptions): OperationRegistry {
    return (
        new OperationRegistry()
            // One mint route covers both message media and contact avatars. Requiring both scopes is
            // conservative for deliberately reduced credentials; the normal client profile has both.
            .registerAll(withDeviceScopes(options.downloadGrantOperations, ["messages:read", "personal-data:read"]))
            .registerAll(buildCoreOperations(options.core))
            .registerAll(options.urlPreviewOperations)
            .registerAll(options.deviceCredentialOperations)
            .registerAll(options.diagnosticOperations)
            .registerAll(options.alertOperations)
            .registerAll(options.runtimeStatusOperations)
            .registerAll(
                withDeviceScopes(
                    withRepairSnapshotPageFence(buildReadOperations(options.read), options.repairSnapshotFence),
                    ["messages:read"]
                )
            )
            .registerAll(withDeviceScopes(buildRecoveryOperations(options.repairSnapshotFence), ["messages:read"]))
            .registerAll(options.messageState ? buildMessageStateOperations(options.messageState) : [])
            .registerAll(withDeviceScopes(options.statsOperations, ["messages:read"]))
            .registerAll(withDeviceScopes(buildActionOperations(options.action), ["messages:write"]))
            .registerAll(withDeviceScopes(buildHandleOperations(options.handle), ["messages:read"]))
            .registerAll(withDeviceScopes(buildIcloudOperations(options.icloud), ["messages:write"]))
            .registerAll(buildIMessageAccountOperations(options.imessageAccount))
            .registerAll(buildIMessageAliasOperations(options.imessageAlias))
            .registerAll(withDeviceScopes(options.contactOperations, ["personal-data:read"]))
            .registerAll(withDeviceScopes(options.faceTimeOperations, ["messages:write"]))
            .registerAll(withDeviceScopes(options.findMyOperations, ["personal-data:read"]))
    );
}

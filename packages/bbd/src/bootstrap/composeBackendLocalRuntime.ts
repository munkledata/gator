import os from "node:os";
import {
    composeShellSettings,
    type ShellSettingsComposition,
    type ShellSettingsCompositionOptions
} from "../host-platform/composeShellSettings";
import {
    composeSendIdempotency,
    type SendIdempotencyComposition,
    type SendIdempotencyCompositionOptions
} from "../messaging/composeSendIdempotency";
import { composeRuntimeStatus, type RuntimeStatusComposition } from "../api/composeRuntimeStatus";
import type { FindMyKeyImporter, FindMyKeyStatusReader } from "../api/operations/findmyOperations";
import {
    composeContacts,
    type ContactsComposition,
    type ContactsPermissions,
    type ContactsSource
} from "../contacts/composeContacts";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { composeFindMy, type FindMyComposition, type FindMyCompositionOptions } from "../findmy/composeFindMy";
import type { PrivateApiRuntimeComposition } from "../private-api/composePrivateApiRuntime";
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";
import type { BackendReadModelComposition } from "./composeBackendReadModel";

export interface BackendLocalRuntimeOptions {
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: ShellSettingsCompositionOptions["configBus"];
    readShellSettingsChanged: ShellSettingsCompositionOptions["getOnChanged"];
    sendIdempotencyDirectory: SendIdempotencyCompositionOptions["directory"];
    sendIdempotencyTtlMs: SendIdempotencyCompositionOptions["ttlMs"];
    registerEagerResource: (resource: BackendCompositionResource) => void;
    privateApi: Pick<PrivateApiRuntimeComposition, "messagesTransport" | "imessageAvailabilityStatus">;
    chatReader: BackendReadModelComposition["chatReader"];
    logger: Logger;
    findMyKeysDirectory: string;
    privateTemporaryDirectory: string;
    contactsSource: ContactsSource | undefined;
    contactsPermissions: ContactsPermissions | undefined;
    findMyKeyStatusReader: FindMyKeyStatusReader | undefined;
    findMyKeyImporter: FindMyKeyImporter | undefined;
    findMyRunner?: FindMyCompositionOptions["runner"];
    findMyCachePaths?: FindMyCompositionOptions["cachePaths"];
}

export interface BackendLocalRuntimeComposition {
    shellSettings: ShellSettingsComposition;
    sendIdempotencyRuntime: SendIdempotencyComposition;
    sendIdempotency: SendIdempotencyComposition["send"];
    scheduledSendIdempotency: SendIdempotencyComposition["scheduled"];
    contacts: ContactsComposition;
    runtimeStatus: RuntimeStatusComposition;
    findMy: FindMyComposition;
}

/** Compose shell settings, durable send reservations, Contacts, live runtime status, then Find My, in order. */
export function composeBackendLocalRuntime(options: BackendLocalRuntimeOptions): BackendLocalRuntimeComposition {
    const shellSettings = composeShellSettings({
        configStore: options.configStore,
        configBus: options.configBus,
        getOnChanged: options.readShellSettingsChanged
    });

    const sendIdempotencyRuntime = composeSendIdempotency({
        directory: options.sendIdempotencyDirectory,
        ttlMs: options.sendIdempotencyTtlMs,
        logger: options.logger
    });
    const sendIdempotency = sendIdempotencyRuntime.send;
    const scheduledSendIdempotency = sendIdempotencyRuntime.scheduled;
    options.registerEagerResource({
        name: sendIdempotencyRuntime.service.name,
        close: sendIdempotencyRuntime.close
    });

    const contacts = composeContacts({
        source: options.contactsSource,
        permissions: options.contactsPermissions,
        logger: options.logger
    });

    // Runtime status uses the same permissions object as Contacts, so it is composed after Contacts.
    const runtimeStatus = composeRuntimeStatus({
        hostname: () => os.hostname(),
        chatReader: options.chatReader,
        configStore: options.configStore,
        permissions: contacts.permissions,
        messagesHelperStatus: options.privateApi.imessageAvailabilityStatus
    });

    const findMy = composeFindMy({
        transport: options.privateApi.messagesTransport,
        configStore: options.configStore,
        logger: options.logger,
        keyDirectory: options.findMyKeysDirectory,
        privateTemporaryDirectory: options.privateTemporaryDirectory,
        keyStatusReader: options.findMyKeyStatusReader,
        keyImporter: options.findMyKeyImporter,
        runner: options.findMyRunner,
        cachePaths: options.findMyCachePaths
    });

    return {
        shellSettings,
        sendIdempotencyRuntime,
        sendIdempotency,
        scheduledSendIdempotency,
        contacts,
        runtimeStatus,
        findMy
    };
}

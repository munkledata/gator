import os from "node:os";
import { composeRuntimeStatus, type RuntimeStatusComposition } from "../api/composeRuntimeStatus";
import { type FindMyKeyImporter, type FindMyKeyStatusReader } from "../api/operations/findmyOperations";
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
import type { BackendReadModelComposition } from "./composeBackendReadModel";

export interface BackendLocalCapabilitiesOptions {
    privateApi: Pick<PrivateApiRuntimeComposition, "messagesTransport" | "imessageAvailabilityStatus">;
    chatReader: BackendReadModelComposition["chatReader"];
    configStore: Pick<ConfigStore, "getConfig">;
    logger: Logger;
    findMyKeysDirectory: string;
    privateTemporaryDirectory: string;
    readContactsSource: () => ContactsSource | undefined;
    readContactsPermissions: () => ContactsPermissions | undefined;
    readFindMyKeyStatusReader: () => FindMyKeyStatusReader | undefined;
    readFindMyKeyImporter: () => FindMyKeyImporter | undefined;
    findMyRunner?: FindMyCompositionOptions["runner"];
    findMyCachePaths?: FindMyCompositionOptions["cachePaths"];
}

export interface BackendLocalCapabilitiesComposition {
    contacts: ContactsComposition;
    runtimeStatus: RuntimeStatusComposition;
    findMy: FindMyComposition;
}

/** Compose local Contacts, live runtime status, then Find My with their shared authorities. */
export function composeBackendLocalCapabilities(
    options: BackendLocalCapabilitiesOptions
): BackendLocalCapabilitiesComposition {
    const contacts = composeContacts({
        source: options.readContactsSource(),
        permissions: options.readContactsPermissions(),
        logger: options.logger
    });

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
        keyStatusReader: options.readFindMyKeyStatusReader(),
        keyImporter: options.readFindMyKeyImporter(),
        runner: options.findMyRunner,
        cachePaths: options.findMyCachePaths
    });

    return { contacts, runtimeStatus, findMy };
}

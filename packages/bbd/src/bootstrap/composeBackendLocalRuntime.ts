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
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";
import {
    composeBackendLocalCapabilities,
    type BackendLocalCapabilitiesComposition,
    type BackendLocalCapabilitiesOptions
} from "./composeBackendLocalCapabilities";

export interface BackendLocalRuntimeOptions {
    configStore: ShellSettingsCompositionOptions["configStore"] & BackendLocalCapabilitiesOptions["configStore"];
    configBus: ShellSettingsCompositionOptions["configBus"];
    readShellSettingsChanged: ShellSettingsCompositionOptions["getOnChanged"];
    sendIdempotencyDirectory: SendIdempotencyCompositionOptions["directory"];
    readSendIdempotencyTtlMs: () => SendIdempotencyCompositionOptions["ttlMs"];
    registerEagerResource: (resource: BackendCompositionResource) => void;
    privateApi: BackendLocalCapabilitiesOptions["privateApi"];
    chatReader: BackendLocalCapabilitiesOptions["chatReader"];
    logger: BackendLocalCapabilitiesOptions["logger"];
    findMyKeysDirectory: BackendLocalCapabilitiesOptions["findMyKeysDirectory"];
    privateTemporaryDirectory: BackendLocalCapabilitiesOptions["privateTemporaryDirectory"];
    readContactsSource: BackendLocalCapabilitiesOptions["readContactsSource"];
    readContactsPermissions: BackendLocalCapabilitiesOptions["readContactsPermissions"];
    readFindMyKeyStatusReader: BackendLocalCapabilitiesOptions["readFindMyKeyStatusReader"];
    readFindMyKeyImporter: BackendLocalCapabilitiesOptions["readFindMyKeyImporter"];
    findMyRunner?: BackendLocalCapabilitiesOptions["findMyRunner"];
    findMyCachePaths?: BackendLocalCapabilitiesOptions["findMyCachePaths"];
}

export interface BackendLocalRuntimeComposition {
    shellSettings: ShellSettingsComposition;
    sendIdempotencyRuntime: SendIdempotencyComposition;
    sendIdempotency: SendIdempotencyComposition["send"];
    scheduledSendIdempotency: SendIdempotencyComposition["scheduled"];
    localCapabilities: BackendLocalCapabilitiesComposition;
    contacts: BackendLocalCapabilitiesComposition["contacts"];
    runtimeStatus: BackendLocalCapabilitiesComposition["runtimeStatus"];
    findMy: BackendLocalCapabilitiesComposition["findMy"];
}

/** Compose local shell settings, durable send reservations, then local capabilities in order. */
export function composeBackendLocalRuntime(options: BackendLocalRuntimeOptions): BackendLocalRuntimeComposition {
    const shellSettings = composeShellSettings({
        configStore: options.configStore,
        configBus: options.configBus,
        getOnChanged: options.readShellSettingsChanged
    });

    const sendIdempotencyRuntime = composeSendIdempotency({
        directory: options.sendIdempotencyDirectory,
        ttlMs: options.readSendIdempotencyTtlMs(),
        logger: options.logger
    });
    const sendIdempotency = sendIdempotencyRuntime.send;
    const scheduledSendIdempotency = sendIdempotencyRuntime.scheduled;
    options.registerEagerResource({
        name: sendIdempotencyRuntime.service.name,
        close: sendIdempotencyRuntime.close
    });

    const localCapabilities = composeBackendLocalCapabilities({
        privateApi: options.privateApi,
        chatReader: options.chatReader,
        configStore: options.configStore,
        logger: options.logger,
        findMyKeysDirectory: options.findMyKeysDirectory,
        privateTemporaryDirectory: options.privateTemporaryDirectory,
        readContactsSource: options.readContactsSource,
        readContactsPermissions: options.readContactsPermissions,
        readFindMyKeyStatusReader: options.readFindMyKeyStatusReader,
        readFindMyKeyImporter: options.readFindMyKeyImporter,
        findMyRunner: options.findMyRunner,
        findMyCachePaths: options.findMyCachePaths
    });
    const { contacts, runtimeStatus, findMy } = localCapabilities;

    return {
        shellSettings,
        sendIdempotencyRuntime,
        sendIdempotency,
        scheduledSendIdempotency,
        localCapabilities,
        contacts,
        runtimeStatus,
        findMy
    };
}

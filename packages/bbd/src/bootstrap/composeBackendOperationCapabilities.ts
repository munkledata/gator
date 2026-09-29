import type { Logger } from "../core/logger";
import {
    composeFaceTime,
    type FaceTimeComposition,
    type FaceTimeCompositionOptions
} from "../facetime/composeFaceTime";
import {
    composeCloudflareDdns,
    type CloudflareDdnsComposition,
    type CloudflareDdnsCompositionOptions
} from "../networking/composeCloudflareDdns";
import { composeRcsCache, type RcsCacheComposition } from "../rcs/composeRcsCache";
import {
    composeRcsOutbound,
    type RcsOutboundComposition,
    type RcsOutboundCompositionOptions
} from "../rcs/composeRcsOutbound";
import { RcsPhoneEpochGate } from "../rcs/RcsPhoneEpochGate";
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";
import {
    composeBackendDiagnostics,
    type BackendDiagnosticsComposition,
    type BackendDiagnosticsOptions
} from "./composeBackendDiagnostics";

export interface BackendOperationCapabilitiesOptions {
    userDataDirectory: string;
    registerEagerResource: (resource: BackendCompositionResource) => void;
    logBuffer: BackendDiagnosticsOptions["logBuffer"];
    fileLogSink: BackendDiagnosticsOptions["fileLogSink"];
    configStore: BackendDiagnosticsOptions["configStore"] & CloudflareDdnsCompositionOptions["configStore"];
    emitToAuthed: RcsOutboundCompositionOptions["emitToAuthed"];
    webhook: RcsOutboundCompositionOptions["webhook"];
    notify: RcsOutboundCompositionOptions["notify"];
    logger: Logger;
    readCloudflareDdnsFetch: () => CloudflareDdnsCompositionOptions["fetch"];
    faceTimeLinkCreator: FaceTimeCompositionOptions["linkCreator"];
    faceTimeCallStarter: FaceTimeCompositionOptions["callStarter"];
    faceTimeCallAnswerer: FaceTimeCompositionOptions["callAnswerer"];
    faceTimeCallLeaver: FaceTimeCompositionOptions["callLeaver"];
    faceTimeIdempotency: FaceTimeCompositionOptions["idempotency"];
}

export interface BackendOperationCapabilitiesComposition {
    rcsCacheRuntime: RcsCacheComposition;
    rcsCache: RcsCacheComposition["cache"];
    diagnostics: BackendDiagnosticsComposition;
    errorReports: BackendDiagnosticsComposition["errorReports"];
    alerts: BackendDiagnosticsComposition["alerts"];
    rcsEnabled: () => boolean;
    rcsDataEnabled: () => boolean;
    rcsPhoneEpochGate: RcsPhoneEpochGate;
    rcsOutbound: RcsOutboundComposition;
    rcsSender: RcsOutboundComposition["sender"];
    emitRcsSendError: RcsOutboundComposition["emitSendError"];
    ddns: CloudflareDdnsComposition;
    faceTime: FaceTimeComposition;
}

/** Compose the ordered capability owners required before the API operation registry. */
export function composeBackendOperationCapabilities(
    options: BackendOperationCapabilitiesOptions
): BackendOperationCapabilitiesComposition {
    // The RCS read path owns a dedicated rcs.db beside config.db. Register emergency cleanup
    // immediately after its eager open, before constructing any later capability.
    const rcsCacheRuntime = composeRcsCache({ directory: options.userDataDirectory });
    const rcsCache = rcsCacheRuntime.cache;
    const rcsPhoneEpochGate = new RcsPhoneEpochGate();
    options.registerEagerResource({
        name: rcsCacheRuntime.service.name,
        close: rcsCacheRuntime.close
    });

    const diagnostics = composeBackendDiagnostics({
        userDataDirectory: options.userDataDirectory,
        logBuffer: options.logBuffer,
        fileLogSink: options.fileLogSink,
        configStore: options.configStore
    });
    const { errorReports, alerts } = diagnostics;

    // Keep this as a live gate: stored opt-in is re-read for every read/send/runtime decision.
    const rcsEnabled = (): boolean => Boolean(options.configStore.getConfig().rcsEnabled);
    const rcsDataEnabled = (): boolean => rcsEnabled() && rcsPhoneEpochGate.isReady();
    const rcsOutbound = composeRcsOutbound({
        enabled: rcsEnabled,
        identityReady: () => rcsPhoneEpochGate.isReady(),
        emitToAuthed: options.emitToAuthed,
        webhook: options.webhook,
        notify: options.notify,
        logger: options.logger
    });
    const rcsSender = rcsOutbound.sender;
    const emitRcsSendError = rcsOutbound.emitSendError;

    // Read the optional process-owned fetch seam only at DDNS's established construction point.
    const ddns = composeCloudflareDdns({
        configStore: options.configStore,
        logger: options.logger,
        fetch: options.readCloudflareDdnsFetch()
    });
    const faceTime = composeFaceTime({
        linkCreator: options.faceTimeLinkCreator,
        callStarter: options.faceTimeCallStarter,
        callAnswerer: options.faceTimeCallAnswerer,
        callLeaver: options.faceTimeCallLeaver,
        idempotency: options.faceTimeIdempotency
    });

    return {
        rcsCacheRuntime,
        rcsCache,
        diagnostics,
        errorReports,
        alerts,
        rcsEnabled,
        rcsDataEnabled,
        rcsPhoneEpochGate,
        rcsOutbound,
        rcsSender,
        emitRcsSendError,
        ddns,
        faceTime
    };
}

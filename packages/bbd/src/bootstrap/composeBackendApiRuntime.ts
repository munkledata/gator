import path from "node:path";
import {
    composeApiRoutes,
    type ApiRoutesCompositionOptions
} from "../api/composeApiRoutes";
import {
    composePrimaryHttpListener,
    type PrimaryHttpListenerComposition,
    type PrimaryHttpListenerOptions
} from "../api/composePrimaryHttpListener";
import { composeTlsApiListener } from "../api/composeTlsApiListener";
import type { TunnelApiListenerComposition } from "../api/composeTunnelApiListener";
import {
    composeTls,
    type TlsComposition,
    type TlsCompositionOptions
} from "../networking/composeTls";

export interface BackendApiRuntimeOptions {
    registry: ApiRoutesCompositionOptions["registry"];
    logger: ApiRoutesCompositionOptions["logger"];
    auth: ApiRoutesCompositionOptions["auth"];
    downloadGrants: ApiRoutesCompositionOptions["downloadGrants"];
    attachmentReads: ApiRoutesCompositionOptions["attachmentReads"];
    attachmentWrites: ApiRoutesCompositionOptions["attachmentWrites"];
    attachmentWriteOptions: ApiRoutesCompositionOptions["attachmentWriteOptions"];
    rcsMedia: ApiRoutesCompositionOptions["rcsMedia"];
    contacts: ApiRoutesCompositionOptions["contacts"];
    chatBackgrounds: ApiRoutesCompositionOptions["chatBackgrounds"];
    firebaseSetup: ApiRoutesCompositionOptions["firebaseSetup"];
    version: string;
    readStaticUiDirectory: ApiRoutesCompositionOptions["staticUiDirectory"];
    tunnelApi: Pick<TunnelApiListenerComposition, "attachRoutes">;
    port: number;
    host: string;
    bodyLimit: number;
    connectionTimeout: number;
    requestTimeout: number;
    keepAliveTimeout: number;
    frameworkErrors: PrimaryHttpListenerOptions["frameworkErrors"];
    sockets: PrimaryHttpListenerOptions["sockets"];
    userDataDirectory: string;
    privateTemporaryDirectory: string;
    configStore: TlsCompositionOptions["configStore"];
    configService: TlsCompositionOptions["configService"];
    /** Config events from Let's Encrypt issuance; production sends them only to the dashboard's socket. */
    emitConfig: TlsCompositionOptions["emit"];
}

export interface BackendApiRuntimeComposition {
    primaryHttp: PrimaryHttpListenerComposition;
    tls: TlsComposition;
}

/** Compose shared routes, attach listeners, then compose and register the TLS lifecycle. */
export function composeBackendApiRuntime(
    options: BackendApiRuntimeOptions
): BackendApiRuntimeComposition {
    const routes = composeApiRoutes({
        registry: options.registry,
        logger: options.logger,
        auth: options.auth,
        downloadGrants: options.downloadGrants,
        attachmentReads: options.attachmentReads,
        attachmentWrites: options.attachmentWrites,
        attachmentWriteOptions: options.attachmentWriteOptions,
        rcsMedia: options.rcsMedia,
        contacts: options.contacts,
        chatBackgrounds: options.chatBackgrounds,
        firebaseSetup: options.firebaseSetup,
        version: options.version,
        staticUiDirectory: options.readStaticUiDirectory
    });
    options.tunnelApi.attachRoutes(routes);

    const primaryHttp = composePrimaryHttpListener({
        port: options.port,
        host: options.host,
        bodyLimit: options.bodyLimit,
        connectionTimeout: options.connectionTimeout,
        requestTimeout: options.requestTimeout,
        keepAliveTimeout: options.keepAliveTimeout,
        frameworkErrors: options.frameworkErrors,
        routes,
        registry: options.registry,
        auth: options.auth,
        sockets: options.sockets,
        logger: options.logger
    });

    const tlsApiListener = composeTlsApiListener({
        bodyLimit: options.bodyLimit,
        connectionTimeout: options.connectionTimeout,
        requestTimeout: options.requestTimeout,
        keepAliveTimeout: options.keepAliveTimeout,
        frameworkErrors: options.frameworkErrors,
        routes,
        registry: options.registry,
        auth: options.auth,
        sockets: options.sockets,
        logger: options.logger
    });

    const tls = composeTls({
        certsDir: path.join(options.userDataDirectory, "certs"),
        privateTemporaryDirectory: options.privateTemporaryDirectory,
        configStore: options.configStore,
        configService: options.configService,
        emit: options.emitConfig,
        logger: options.logger,
        createListener: tlsApiListener.createListener
    });
    options.registry.registerAll(tls.operations);

    return { primaryHttp, tls };
}

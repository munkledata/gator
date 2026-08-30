import path from "node:path";
import { randomBytes } from "node:crypto";
import type { HelperReinjectionCoordinator } from "../api/operations/adminOperations";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { AppleScriptFallback } from "../messaging/appleScriptFallback";
import { MessageSender, type AttachmentStager } from "../messaging/MessageSender";
import { OsascriptRunner } from "../messaging/OsascriptRunner";
import {
    FramedUdsTransport,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import { PrivateApiArtifactOwnership } from "./PrivateApiArtifactOwnership";

export interface PrivateApiRuntimeCompositionOptions {
    messagesContainer: string;
    faceTimeContainer: string;
    /** Gator-private root for fixed-role ownership receipts; never a shared Apple container. */
    privateApiOwnershipReceiptRoot: string;
    configStore: Pick<ConfigStore, "getConfig">;
    attachmentStager: AttachmentStager;
    logger: Logger;
}

export interface PrivateApiRuntimeComposition {
    messagesTransport: PrivateApiTransport;
    faceTimeTransport: PrivateApiTransport;
    sender: MessageSender;
    helperReinjection: HelperReinjectionCoordinator;
    services: {
        messagesTransport: Service;
        faceTimeTransport: Service;
        injector: Service;
    };
}

const privateApiHelperDirectory = (containerDir: string): string =>
    path.join(containerDir, "Library", "Application Support", "bluebubbles-helper");

function classifyRetiredTransportHealth(
    label: "Messages" | "FaceTime",
    enabled: boolean
): HealthStatus {
    if (!enabled) {
        return {
            ok: true,
            detail: `${label} private API helper is retired and disabled`,
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    return {
        ok: false,
        detail: `${label} private API helper is retired; turn off the saved setting`,
        classification: { state: "unhealthy", requirement: "required" }
    };
}

function classifyRetiredInjectorHealth(enabled: boolean): HealthStatus {
    if (enabled) {
        return {
            ok: false,
            detail: "Private API helper injection is retired; turn off the saved setting",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }
    return {
        ok: true,
        detail: "Private API helper injection is retired and disabled",
        classification: { state: "healthy", requirement: "optional" }
    };
}

/** Own the helper transports, injection control, send fallback, and their lifecycle adapters. */
export function composePrivateApiRuntime(
    options: PrivateApiRuntimeCompositionOptions
): PrivateApiRuntimeComposition {
    const messagesSocketPath = path.join(options.messagesContainer, "bb-pa.sock");
    const messagesHandshakePath = path.join(
        privateApiHelperDirectory(options.messagesContainer),
        "handshake.json"
    );
    const faceTimeSocketPath = path.join(options.faceTimeContainer, "bb-pa-ft.sock");
    const faceTimeHandshakePath = path.join(
        privateApiHelperDirectory(options.faceTimeContainer),
        "handshake-ft.json"
    );
    const messagesTransport = new FramedUdsTransport({
        socketPath: messagesSocketPath,
        secret: randomBytes(24).toString("hex"),
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: options.privateApiOwnershipReceiptRoot,
            role: "messages",
            socketPath: messagesSocketPath,
            handshakeFilePath: messagesHandshakePath
        }),
        logger: options.logger
    });
    const faceTimeTransport = new FramedUdsTransport({
        socketPath: faceTimeSocketPath,
        secret: randomBytes(24).toString("hex"),
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: options.privateApiOwnershipReceiptRoot,
            role: "facetime",
            socketPath: faceTimeSocketPath,
            handshakeFilePath: faceTimeHandshakePath
        }),
        logger: options.logger
    });

    // SEC-13: no production injector is constructed. Keep only the response shape used by older
    // clients so a reinject request fails closed without touching Messages or FaceTime.
    const helperControl: HelperReinjectionCoordinator = {
        reinject: async () => ({
            success: false,
            injected: [],
            skipped: [],
            unavailable_reason: "trusted_helper_unavailable"
        })
    };

    const sender = new MessageSender(
        messagesTransport,
        new AppleScriptFallback(new OsascriptRunner(), options.logger),
        options.logger,
        options.attachmentStager
    );

    return {
        messagesTransport,
        faceTimeTransport,
        sender,
        helperReinjection: helperControl,
        services: {
            messagesTransport: {
                name: "private-api",
                // Do not publish a handshake or bind a socket for a retired helper. This also
                // prevents a separately injected opaque dylib from restoring Private API effects.
                start: () => Promise.resolve(),
                stop: () => messagesTransport.stop(),
                health: () => classifyRetiredTransportHealth(
                    "Messages",
                    options.configStore.getConfig().enablePrivateApi
                )
            },
            faceTimeTransport: {
                name: "private-api-ft",
                start: () => Promise.resolve(),
                stop: () => faceTimeTransport.stop(),
                health: () => classifyRetiredTransportHealth(
                    "FaceTime",
                    options.configStore.getConfig().enableFtPrivateApi
                )
            },
            injector: {
                name: "helper-injector",
                start: () => Promise.resolve(),
                stop: () => Promise.resolve(),
                health: () => {
                    const config = options.configStore.getConfig();
                    return classifyRetiredInjectorHealth(
                        config.enablePrivateApi || config.enableFtPrivateApi
                    );
                }
            }
        }
    };
}

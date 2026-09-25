import path from "node:path";
import { randomBytes } from "node:crypto";
import type { HelperReinjectionCoordinator } from "../api/operations/adminOperations";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { HelperInjector, MacHelperProcessRunner, type HelperProcessRunner } from "../host-platform/HelperInjector";
import { AppleScriptFallback, type AppleScriptRunner } from "../messaging/appleScriptFallback";
import { MessageSender, type AttachmentStager } from "../messaging/MessageSender";
import { OsascriptRunner } from "../messaging/OsascriptRunner";
import {
    FramedUdsTransport,
    PrivateApiTransportError,
    type EventHandler,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "./PrivateApiTransport";
import { PrivateApiArtifactOwnership } from "./PrivateApiArtifactOwnership";
import { HelperIMessageAvailabilityReader, type IMessageAvailabilityReader } from "./IMessageAvailabilityReader";
import { HelperIMessageNewChatCreator } from "./IMessageNewChatCreator";
import { HelperIMessageAttachmentUploader } from "./IMessageAttachmentUploader";
import { HelperIMessageVoiceUploader } from "./IMessageVoiceUploader";
import { HelperIMessageReactionSender } from "./IMessageReactionSender";
import { HelperIMessageAccountStatusReader, type IMessageAccountStatusReader } from "./IMessageAccountStatusReader";
import { HelperIMessageAliasChanger, type IMessageAliasChanger } from "./IMessageAliasChanger";
import { HelperIMessageReadStateSender, type IMessageReadStateSender } from "./IMessageReadStateSender";
import { HelperIMessageTypingSender, type IMessageTypingSender } from "./IMessageTypingSender";
import { IMessageTypingEventSource } from "./IMessageTypingEventSource";

export interface VerifiedMessagesHelper {
    /** Exact absolute path admitted by Electron's immutable native-manifest generation. */
    path: string;
    /** Digest returned by that same strict helper verification. */
    sha256: string;
}

export interface IMessageAvailabilityRuntimeStatus {
    artifactAvailable: boolean;
    listening: boolean;
    connected: boolean;
}

export interface PrivateApiRuntimeCompositionOptions {
    messagesContainer: string;
    faceTimeContainer: string;
    /** Gator-private root for fixed-role ownership receipts; never a shared Apple container. */
    privateApiOwnershipReceiptRoot: string;
    configStore: Pick<ConfigStore, "getConfig">;
    attachmentStager: AttachmentStager;
    attachmentStagingDirectory?: string;
    /** Omitted outside the Electron trust boundary; a path without its verified digest is unusable. */
    verifiedMessagesHelper?: VerifiedMessagesHelper;
    /** Test-only OS process seam. Production always uses the real macOS runner. */
    helperProcessRunner?: HelperProcessRunner;
    /** Default-off admission gate. A verified helper alone never enables message creation. */
    enableIMessageNewChat?: boolean;
    /** Default-off source gate; requires a newly reviewed helper artifact before activation. */
    enableIMessageAttachmentUpload?: boolean;
    /** Default-off voice gate; requires a separately reviewed M4A-capable helper artifact. */
    enableIMessageVoiceUpload?: boolean;
    /** Default-off PDF sub-gate; enable only with a verified PDF-capable helper artifact. */
    enableIMessagePdfAttachmentUpload?: boolean;
    /** Default-off caption sub-gate; enable only with a verified caption-capable helper artifact. */
    enableIMessageAttachmentCaptionUpload?: boolean;
    /** Default-off classic-tapback gate; requires a reviewed narrow-reaction helper artifact. */
    enableIMessageReactions?: boolean;
    /** Default-off scheduler gate; borrows only the already admitted narrow file command. */
    enableIMessageScheduledAttachment?: boolean;
    /** Default-off admission gate for the fixed, read-only account-status helper command. */
    enableIMessageAccountStatus?: boolean;
    /** Default-off admission gate for the fixed, vetted send-from-alias mutation. */
    enableIMessageAliasChange?: boolean;
    /** Default-off admission gate for existing one-to-one iMessage typing start/stop. */
    enableIMessageTyping?: boolean;
    /** Default-off admission gate for existing one-to-one iMessage read/unread state. */
    enableIMessageReadState?: boolean;
    appleScriptRunner?: AppleScriptRunner;
    logger: Logger;
}

export interface PrivateApiRuntimeComposition {
    messagesTransport: PrivateApiTransport;
    faceTimeTransport: PrivateApiTransport;
    sender: MessageSender;
    imessageAvailability: IMessageAvailabilityReader;
    imessageAccountStatus: IMessageAccountStatusReader;
    imessageAliasChanger: IMessageAliasChanger;
    imessageReadStateSender: IMessageReadStateSender;
    imessageTypingSender: IMessageTypingSender;
    /** Only the normalized, gated typing event; not the raw availability transport. */
    imessageTypingEvents: Pick<PrivateApiTransport, "onEvent">;
    imessageAvailabilityStatus(): IMessageAvailabilityRuntimeStatus;
    supportsIMessageAccountStatus(): boolean;
    supportsIMessageAliasChange(): boolean;
    supportsIMessageReadState(): boolean;
    supportsIMessageTyping(): boolean;
    supportsIMessageNewChat(): boolean;
    supportsIMessageAttachmentUpload(): boolean;
    supportsIMessageVoiceUpload(): boolean;
    supportsIMessagePdfAttachmentUpload(): boolean;
    supportsIMessageAttachmentCaptionUpload(): boolean;
    supportsIMessageReactions(): boolean;
    supportsIMessageScheduledAttachment(): boolean;
    helperReinjection: HelperReinjectionCoordinator;
    services: {
        messagesTransport: Service;
        faceTimeTransport: Service;
        injector: Service;
    };
}

const privateApiHelperDirectory = (containerDir: string): string =>
    path.join(containerDir, "Library", "Application Support", "bluebubbles-helper");

const DISABLED_MUTATION_MESSAGE = "Private API mutations are unavailable";

/** A closed transport view retained for mutation/event consumers while the read-only slice is live. */
class DisabledPrivateApiTransport implements PrivateApiTransport {
    send(_request: TransportRequest, _timeoutMs?: number): Promise<TransportResponse> {
        return Promise.reject(new PrivateApiTransportError("not_dispatched", DISABLED_MUTATION_MESSAGE));
    }

    isConnected(): boolean {
        return false;
    }

    onEvent(_handler: EventHandler): void {
        // Helper-originated events are deliberately outside this read-only slice.
    }

    stop(): Promise<void> {
        return Promise.resolve();
    }
}

function classifyAvailabilityTransportHealth(status: IMessageAvailabilityRuntimeStatus): HealthStatus {
    if (!status.artifactAvailable) {
        return {
            ok: true,
            detail: "Read-only iMessage availability helper is not available in this deployment",
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    if (!status.listening) {
        return {
            ok: false,
            detail: "Read-only iMessage availability listener is not active",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    if (!status.connected) {
        return {
            ok: false,
            detail: "Read-only iMessage availability helper is waiting to authenticate",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    return {
        ok: true,
        detail: "Read-only iMessage availability helper is authenticated",
        classification: { state: "healthy", requirement: "optional" }
    };
}

function classifyInjectorHealth(
    artifactAvailable: boolean,
    messagesLoopOwned: boolean,
    stopTimedOut: boolean
): HealthStatus {
    if (!artifactAvailable) {
        return {
            ok: true,
            detail: "Read-only Messages helper injection is unavailable",
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    if (!messagesLoopOwned || stopTimedOut) {
        return {
            ok: false,
            detail: "Read-only Messages helper injection is not supervised",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    return {
        ok: true,
        detail: "Read-only Messages helper injection is supervised",
        classification: { state: "healthy", requirement: "optional" }
    };
}

/** Own the helper transports, injection control, send fallback, and their lifecycle adapters. */
export function composePrivateApiRuntime(options: PrivateApiRuntimeCompositionOptions): PrivateApiRuntimeComposition {
    const messagesSocketPath = path.join(options.messagesContainer, "bb-pa.sock");
    const messagesHandshakePath = path.join(privateApiHelperDirectory(options.messagesContainer), "handshake.json");
    const availabilitySecret = randomBytes(24).toString("hex");
    const availabilityTransport = new FramedUdsTransport({
        socketPath: messagesSocketPath,
        secret: availabilitySecret,
        expectedProcess: "messages",
        rendezvousPublication: "socket-only",
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: options.privateApiOwnershipReceiptRoot,
            role: "messages",
            socketPath: messagesSocketPath,
            handshakeFilePath: messagesHandshakePath
        }),
        logger: options.logger
    });
    const messagesTransport = new DisabledPrivateApiTransport();
    const faceTimeTransport = new DisabledPrivateApiTransport();

    const candidate = options.verifiedMessagesHelper;
    const verifiedCandidate =
        candidate !== undefined &&
        path.isAbsolute(candidate.path) &&
        path.resolve(candidate.path) === candidate.path &&
        /^[0-9a-f]{64}$/.test(candidate.sha256)
            ? candidate
            : undefined;
    const injector = new HelperInjector({
        targets: verifiedCandidate
            ? [
                  {
                      appName: "Messages",
                      dylibPath: verifiedCandidate.path,
                      expectedSha256: verifiedCandidate.sha256,
                      secret: availabilitySecret,
                      socketPath: messagesSocketPath,
                      // This narrowly admitted read-only capability is automatic. The retired broad
                      // enablePrivateApi preference continues to authorize nothing.
                      isEnabled: () => true
                  }
              ]
            : [],
        runner: options.helperProcessRunner ?? new MacHelperProcessRunner(),
        logger: options.logger
    });
    const artifactAvailable = verifiedCandidate !== undefined && injector.isAvailable("Messages");
    const imessageAvailability = new HelperIMessageAvailabilityReader(availabilityTransport);
    const accountStatusEnabled = options.enableIMessageAccountStatus === true && artifactAvailable;
    const imessageAccountStatus = new HelperIMessageAccountStatusReader(availabilityTransport, accountStatusEnabled);
    const aliasChangeEnabled = options.enableIMessageAliasChange === true && artifactAvailable;
    const imessageAliasChanger = new HelperIMessageAliasChanger(availabilityTransport, aliasChangeEnabled);
    const readStateEnabled = options.enableIMessageReadState === true && artifactAvailable;
    const imessageReadStateSender = new HelperIMessageReadStateSender(availabilityTransport, readStateEnabled);
    const typingEnabled = options.enableIMessageTyping === true && artifactAvailable;
    const imessageTypingSender = new HelperIMessageTypingSender(availabilityTransport, typingEnabled);
    const imessageTypingEvents = new IMessageTypingEventSource(availabilityTransport, typingEnabled);
    const newChatEnabled = options.enableIMessageNewChat === true && artifactAvailable;
    const newChatCreator = newChatEnabled ? new HelperIMessageNewChatCreator(availabilityTransport) : undefined;
    const stagingDirectory = options.attachmentStagingDirectory;
    const attachmentEnabled =
        options.enableIMessageAttachmentUpload === true &&
        artifactAvailable &&
        typeof stagingDirectory === "string" &&
        path.isAbsolute(stagingDirectory) &&
        path.resolve(stagingDirectory) === stagingDirectory;
    const pdfAttachmentEnabled = attachmentEnabled && options.enableIMessagePdfAttachmentUpload === true;
    const voiceEnabled =
        options.enableIMessageVoiceUpload === true &&
        artifactAvailable &&
        typeof stagingDirectory === "string" &&
        path.isAbsolute(stagingDirectory) &&
        path.resolve(stagingDirectory) === stagingDirectory;
    const captionAttachmentEnabled = attachmentEnabled && options.enableIMessageAttachmentCaptionUpload === true;
    const reactionEnabled = options.enableIMessageReactions === true && artifactAvailable;
    const narrowAttachmentUploader =
        attachmentEnabled && stagingDirectory
            ? new HelperIMessageAttachmentUploader(availabilityTransport, stagingDirectory, captionAttachmentEnabled)
            : undefined;
    const narrowReactionSender = reactionEnabled ? new HelperIMessageReactionSender(availabilityTransport) : undefined;
    const narrowVoiceUploader =
        voiceEnabled && stagingDirectory
            ? new HelperIMessageVoiceUploader(availabilityTransport, stagingDirectory)
            : undefined;
    const imessageAvailabilityStatus = (): IMessageAvailabilityRuntimeStatus => {
        const transport = availabilityTransport.status();
        return {
            artifactAvailable,
            listening: artifactAvailable && transport.listening,
            connected: artifactAvailable && transport.connected
        };
    };

    // The legacy broad reinject control remains closed. Lifecycle startup alone owns the narrowly
    // admitted read-only Messages helper; no public/admin command can inject it or FaceTime.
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
        new AppleScriptFallback(options.appleScriptRunner ?? new OsascriptRunner(), options.logger),
        options.logger,
        options.attachmentStager,
        newChatCreator,
        narrowAttachmentUploader,
        narrowReactionSender,
        narrowVoiceUploader
    );

    return {
        messagesTransport,
        faceTimeTransport,
        sender,
        imessageAvailability,
        imessageAccountStatus,
        imessageAliasChanger,
        imessageReadStateSender,
        imessageTypingSender,
        imessageTypingEvents,
        imessageAvailabilityStatus,
        supportsIMessageAccountStatus: () => imessageAccountStatus.isConnected(),
        supportsIMessageAliasChange: () => imessageAliasChanger.isConnected(),
        supportsIMessageReadState: () => imessageReadStateSender.isConnected(),
        supportsIMessageTyping: () => imessageTypingSender.isConnected(),
        supportsIMessageNewChat: () => newChatEnabled && availabilityTransport.isConnected(),
        supportsIMessageAttachmentUpload: () => attachmentEnabled && availabilityTransport.isConnected(),
        supportsIMessageVoiceUpload: () => voiceEnabled && availabilityTransport.isConnected(),
        supportsIMessagePdfAttachmentUpload: () => pdfAttachmentEnabled && availabilityTransport.isConnected(),
        supportsIMessageAttachmentCaptionUpload: () => captionAttachmentEnabled && availabilityTransport.isConnected(),
        supportsIMessageReactions: () => reactionEnabled && availabilityTransport.isConnected(),
        supportsIMessageScheduledAttachment: () =>
            options.enableIMessageScheduledAttachment === true &&
            attachmentEnabled &&
            availabilityTransport.isConnected(),
        helperReinjection: helperControl,
        services: {
            messagesTransport: {
                name: "imessage-availability-helper",
                start: () => (artifactAvailable ? availabilityTransport.start() : Promise.resolve()),
                stop: () => availabilityTransport.stop(),
                health: () => classifyAvailabilityTransportHealth(imessageAvailabilityStatus())
            },
            faceTimeTransport: {
                name: "private-api-ft",
                start: () => Promise.resolve(),
                stop: () => faceTimeTransport.stop(),
                health: () => ({
                    ok: true,
                    detail: "FaceTime private API helper is retired and disabled",
                    classification: { state: "healthy", requirement: "optional" }
                })
            },
            injector: {
                name: "imessage-availability-injector",
                start: () => (artifactAvailable ? injector.start() : Promise.resolve()),
                stop: () => injector.stop(),
                health: () => {
                    const status = injector.status();
                    return classifyInjectorHealth(artifactAvailable, status.messagesLoopOwned, status.stopTimedOut);
                }
            }
        }
    };
}

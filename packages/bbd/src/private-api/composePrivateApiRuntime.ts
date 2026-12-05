import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import { formatSafeErrorMetadata } from "../core/safeError";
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
import { PrivateApiArtifactOwnership, PrivateApiArtifactOwnershipConflictError } from "./PrivateApiArtifactOwnership";
import { HelperIMessageAvailabilityReader, type IMessageAvailabilityReader } from "./IMessageAvailabilityReader";
import { HelperIMessageNewChatCreator } from "./IMessageNewChatCreator";
import { HelperIMessageAttachmentUploader } from "./IMessageAttachmentUploader";
import { HelperIMessageVoiceUploader } from "./IMessageVoiceUploader";
import { HelperIMessageReactionSender } from "./IMessageReactionSender";
import { HelperIMessageContactSender } from "./IMessageContactSender";
import { HelperIMessageReplySender } from "./IMessageReplySender";
import { HelperIMessageLocationSender } from "./IMessageLocationSender";
import { HelperIMessageAccountStatusReader, type IMessageAccountStatusReader } from "./IMessageAccountStatusReader";
import { HelperIMessageAliasChanger, type IMessageAliasChanger } from "./IMessageAliasChanger";
import { HelperIMessageReadStateSender, type IMessageReadStateSender } from "./IMessageReadStateSender";
import { HelperIMessageTypingSender, type IMessageTypingSender } from "./IMessageTypingSender";
import { IMessageAliasEventSource } from "./IMessageAliasEventSource";
import { IMessageTypingEventSource } from "./IMessageTypingEventSource";
import { HelperIMessageEditSender, type IMessageEditSender } from "./IMessageEditSender";
import { HelperIMessageUnsendSender, type IMessageUnsendSender } from "./IMessageUnsendSender";
import { HelperIMessageRemoteDeleteSender, type IMessageRemoteDeleteSender } from "./IMessageRemoteDeleteSender";
import { HelperIMessageEffectSender, type IMessageEffectSender } from "./IMessageEffectSender";
import { HelperIMessageMentionSender, type IMessageMentionSender } from "./IMessageMentionSender";
import { HelperIMessageFormattedSender, type IMessageFormattedSender } from "./IMessageFormattedSender";
import { HelperIMessageTextSender, type IMessageTextSender } from "./IMessageTextSender";
import { HelperIMessageGroupRenameSender, type IMessageGroupRenameSender } from "./IMessageGroupRenameSender";
import { HelperIMessageGroupPhotoSender, type IMessageGroupPhotoSender } from "./IMessageGroupPhotoSender";
import {
    HelperIMessageGroupParticipantAdder,
    type IMessageGroupParticipantAdder
} from "./IMessageGroupParticipantAdder";
import {
    HelperIMessageGroupParticipantRemover,
    type IMessageGroupParticipantRemover
} from "./IMessageGroupParticipantRemover";
import { HelperIMessageGroupLeaver, type IMessageGroupLeaver } from "./IMessageGroupLeaver";
import {
    HelperFaceTimeCallAnswerer,
    HelperFaceTimeCallLeaver,
    type FaceTimeCallAnswerer,
    type FaceTimeCallLeaver
} from "./FaceTimeCallController";
import { HelperFaceTimeCallStarter, type FaceTimeCallStarter } from "./FaceTimeCallStarter";
import { HelperFaceTimeLinkCreator, type FaceTimeLinkCreator } from "./FaceTimeLinkCreator";
import {
    createIMessageRestoredFeatureGate,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";
import type { IMessageRestoredSenders } from "./IMessageRestoredSenders";
import { HelperIMessageTapbackSender } from "./IMessageTapbackSender";
import { HelperIMessagePartReplySender } from "./IMessagePartReplySender";
import { HelperIMessageGroupEditSender } from "./IMessageGroupEditSender";
import { HelperIMessageGroupUnsendSender } from "./IMessageGroupUnsendSender";
import { HelperIMessageGroupEffectSender } from "./IMessageGroupEffectSender";
import { HelperIMessageGroupFormattedSender } from "./IMessageGroupFormattedSender";
import { HelperIMessageGroupReadStateSender } from "./IMessageGroupReadStateSender";
import { HelperIMessageGroupContactSender } from "./IMessageGroupContactSender";
import { HelperIMessageGroupLocationSender } from "./IMessageGroupLocationSender";
import { HelperIMessageAttachmentsSender } from "./IMessageAttachmentsSender";
import { HelperIMessageSubjectSender } from "./IMessageSubjectSender";
import { HelperIMessageGroupNameClearSender } from "./IMessageGroupNameClearSender";
import { HelperIMessageGroupCreateSender } from "./IMessageGroupCreateSender";
import type { IMessageGroupTargetReader } from "./IMessageGroupTargetGuard";

export interface VerifiedMessagesHelper {
    /** Exact absolute path admitted by Electron's immutable native-manifest generation. */
    path: string;
    /** Digest returned by that same strict helper verification. */
    sha256: string;
}

export interface VerifiedFaceTimeNarrowHelper {
    /** Exact absolute path admitted by Electron's future immutable narrow FaceTime helper entry. */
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
    /** Where Gator versions before 2.0.52 kept ownership receipts; only their leftovers are removed. */
    privateApiOwnershipReceiptRoot: string;
    attachmentStager: AttachmentStager;
    attachmentStagingDirectory?: string;
    /** Omitted outside the Electron trust boundary; a path without its verified digest is unusable. */
    verifiedMessagesHelper?: VerifiedMessagesHelper;
    /** Omitted until a distinct, strictly verified FaceTime helper artifact is packaged. */
    verifiedFaceTimeNarrowHelper?: VerifiedFaceTimeNarrowHelper;
    /** Test-only OS process seam. Production always uses the real macOS runner. */
    helperProcessRunner?: HelperProcessRunner;
    /**
     * Test-only retry timing, for a helper listener that could not start and for a helper that
     * keeps crashing at launch. Production waits 30 s, 2 min, then 10 min before each retry.
     */
    helperListenerRetryDelaysMs?: readonly number[];
    // There is no per-command switch for the narrow iMessage commands. Each one works only while the
    // verified helper is connected (file sends also need the exact staging folder), and the transport
    // refuses any action that HELPER_ACTIONS_BY_ROLE does not list.
    /** Default-off source gate for the dedicated plain FaceTime-link command. */
    enableFaceTimeLinkCreation?: boolean;
    /** Default-off source gate for the dedicated one-target FaceTime call-start command. */
    enableFaceTimeCallStart?: boolean;
    /** Default-off source gate for answering one exact FaceTime call. */
    enableFaceTimeCallAnswer?: boolean;
    /** Default-off source gate for leaving one exact FaceTime call. */
    enableFaceTimeCallLeave?: boolean;
    /**
     * FP-006 owner setting (`imessageRestoredFeaturesEnabled`, default false), read on every check.
     * Omitted means off. It has no effect unless the admitted helper is a listed FP-006 build.
     */
    imessageRestoredFeaturesEnabled?: () => boolean;
    /** Test seam only; production uses FP006_MESSAGES_HELPER_SHA256S. */
    fp006HelperSha256s?: ReadonlySet<string>;
    /**
     * Read-only chat.db access for the M1 group-target guard on the Messages socket. Omitted means
     * every group command is refused before dispatch (see IMessageGroupTargetGuard.ts).
     */
    imessageGroupTargetReader?: IMessageGroupTargetReader;
    appleScriptRunner?: AppleScriptRunner;
    logger: Logger;
}

export interface PrivateApiRuntimeComposition {
    messagesTransport: PrivateApiTransport;
    sender: MessageSender;
    imessageAvailability: IMessageAvailabilityReader;
    imessageAccountStatus: IMessageAccountStatusReader;
    imessageAliasChanger: IMessageAliasChanger;
    imessageReadStateSender: IMessageReadStateSender;
    imessageEditSender: IMessageEditSender;
    imessageUnsendSender: IMessageUnsendSender;
    imessageRemoteDeleteSender: IMessageRemoteDeleteSender;
    imessageEffectSender: IMessageEffectSender;
    imessageMentionSender: IMessageMentionSender;
    imessageFormattedSender: IMessageFormattedSender;
    imessageTextSender: IMessageTextSender;
    imessageGroupRenameSender: IMessageGroupRenameSender;
    imessageGroupPhotoSender: IMessageGroupPhotoSender;
    imessageGroupParticipantAdder: IMessageGroupParticipantAdder;
    imessageGroupParticipantRemover: IMessageGroupParticipantRemover;
    imessageGroupLeaver: IMessageGroupLeaver;
    /** FP-006 senders and their gate; every feature is off unless the gate says otherwise. */
    imessageRestored: IMessageRestoredSenders;
    imessageRestoredFeatures: IMessageRestoredFeatureGate;
    supportsIMessageRestoredFeature(feature: IMessageRestoredFeature): boolean;
    faceTimeLinkCreator: FaceTimeLinkCreator;
    faceTimeCallStarter: FaceTimeCallStarter;
    faceTimeCallAnswerer: FaceTimeCallAnswerer;
    faceTimeCallLeaver: FaceTimeCallLeaver;
    imessageTypingSender: IMessageTypingSender;
    /** Only the normalized, gated typing event; not the raw availability transport. */
    imessageTypingEvents: Pick<PrivateApiTransport, "onEvent">;
    /** The helper's report that Apple deregistered iMessage addresses on this Mac. */
    imessageAliasEvents: Pick<IMessageAliasEventSource, "onAliasesRemoved">;
    imessageAvailabilityStatus(): IMessageAvailabilityRuntimeStatus;
    supportsIMessageAccountStatus(): boolean;
    supportsIMessageAliasChange(): boolean;
    supportsIMessageReadState(): boolean;
    supportsIMessageEdit(): boolean;
    supportsIMessageUnsend(): boolean;
    supportsIMessageRemoteDelete(): boolean;
    supportsIMessageEffects(): boolean;
    supportsIMessageMentions(): boolean;
    supportsIMessageFormattedMessages(): boolean;
    supportsIMessagePlainText(): boolean;
    supportsIMessageGroupRename(): boolean;
    supportsIMessageGroupPhoto(): boolean;
    supportsIMessageGroupParticipantAdd(): boolean;
    supportsIMessageGroupParticipantRemove(): boolean;
    supportsIMessageGroupLeave(): boolean;
    supportsIMessageTyping(): boolean;
    supportsIMessageNewChat(): boolean;
    supportsIMessageAttachmentUpload(): boolean;
    supportsIMessageVoiceUpload(): boolean;
    supportsIMessagePdfAttachmentUpload(): boolean;
    supportsIMessageAttachmentCaptionUpload(): boolean;
    supportsIMessageReactions(): boolean;
    supportsIMessageScheduledAttachment(): boolean;
    supportsIMessageContact(): boolean;
    supportsIMessageReplies(): boolean;
    supportsIMessageLocation(): boolean;
    supportsFaceTimeLinkCreation(): boolean;
    supportsFaceTimeCallStart(): boolean;
    supportsFaceTimeCallAnswer(): boolean;
    supportsFaceTimeCallLeave(): boolean;
    services: {
        messagesTransport: Service;
        faceTimeNarrowTransport: Service;
        injector: Service;
    };
}

const privateApiHelperDirectory = (containerDir: string): string =>
    path.join(containerDir, "Library", "Application Support", "bluebubbles-helper");

const DISABLED_MUTATION_MESSAGE = "Private API mutations are unavailable";

/** A closed transport view retained for MessageSender and Find My while the read-only slice is live. */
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

function classifyAvailabilityTransportHealth(
    status: IMessageAvailabilityRuntimeStatus,
    disabledReason: string | undefined
): HealthStatus {
    if (!status.artifactAvailable) {
        return {
            ok: true,
            detail: "Read-only iMessage availability helper is not available in this deployment",
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    if (disabledReason !== undefined) {
        return {
            ok: false,
            detail: `Read-only iMessage availability helper is off: ${disabledReason}`,
            classification: { state: "degraded", requirement: "optional" }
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

function classifyInjectorHealth(options: {
    messagesArtifactAvailable: boolean;
    faceTimeArtifactAvailable: boolean;
    messagesLoopOwned: boolean;
    faceTimeLoopOwned: boolean;
    stopTimedOut: boolean;
}): HealthStatus {
    if (!options.messagesArtifactAvailable && !options.faceTimeArtifactAvailable) {
        return {
            ok: true,
            detail: "Private API helper injection is unavailable",
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    if (
        options.stopTimedOut ||
        (options.messagesArtifactAvailable && !options.messagesLoopOwned) ||
        (options.faceTimeArtifactAvailable && !options.faceTimeLoopOwned)
    ) {
        return {
            ok: false,
            detail: "An admitted Private API helper injection is not supervised",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    return {
        ok: true,
        detail: "Every admitted Private API helper injection is supervised",
        classification: { state: "healthy", requirement: "optional" }
    };
}

function classifyFaceTimeNarrowTransportHealth(
    artifactAvailable: boolean,
    transport: { listening: boolean; connected: boolean },
    disabledReason: string | undefined
): HealthStatus {
    if (!artifactAvailable) {
        return {
            ok: true,
            detail: "Dedicated narrow FaceTime helper is unavailable in this deployment",
            classification: { state: "healthy", requirement: "optional" }
        };
    }
    if (disabledReason !== undefined) {
        return {
            ok: false,
            detail: `Dedicated narrow FaceTime helper is off: ${disabledReason}`,
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    if (!transport.listening) {
        return {
            ok: false,
            detail: "Dedicated narrow FaceTime helper listener is not active",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    if (!transport.connected) {
        return {
            ok: false,
            detail: "Dedicated narrow FaceTime helper is waiting to authenticate",
            classification: { state: "degraded", requirement: "optional" }
        };
    }
    return {
        ok: true,
        detail: "Dedicated narrow FaceTime helper is authenticated",
        classification: { state: "healthy", requirement: "optional" }
    };
}

const LEFTOVER_HELPER_FILES_REASON =
    "the helper socket path is held by another process or by a file that is not a socket";
const HELPER_LISTENER_FAILED_REASON = "the helper listener could not be started";
/**
 * Waits before each retry of a helper listener that could not start, and of a helper that crashed
 * five times in a row at launch: 30 s, 2 min, then 10 min.
 */
const HELPER_LISTENER_RETRY_DELAYS_MS: readonly number[] = [30_000, 2 * 60_000, 10 * 60_000];
/** Fixed manual recovery for the give-up log line; never a runtime-derived path. */
const LEFTOVER_HELPER_FILES_RECOVERY = {
    Messages:
        "quit Gator, delete bb-pa.sock (and Library/Application Support/bluebubbles-helper/handshake.json, " +
        "if present) inside ~/Library/Containers/com.apple.MobileSMS/Data, then reopen Gator",
    FaceTime:
        "quit Gator, delete bb-pa-ft.sock (and Library/Application Support/bluebubbles-helper/handshake-ft.json, " +
        "if present) inside ~/Library/Containers/com.apple.FaceTime/Data, then reopen Gator"
} as const;

/**
 * One optional helper listener whose start failure never stops the whole server. On failure only
 * this helper is off: its injector target launches only while this listener is up, and health
 * reports the fixed reason. Gator then tries the start again after each retry delay, which is safe
 * because a start deletes only a stale socket file and connects to a live one just long enough to
 * learn that it is live. Only the first failure, a recovery, and the final give-up are logged.
 */
class OptionalHelperListener {
    readonly #helper: "Messages" | "FaceTime";
    readonly #transport: FramedUdsTransport;
    readonly #logger: Logger;
    readonly #retryDelaysMs: readonly number[];
    /** Called when a retry succeeds, to launch the helper the injector skipped while this was down. */
    readonly #onRecovered: () => Promise<void>;
    #disabledReason: string | undefined;
    #retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Bumped by every start() and stop(), so an attempt left over from an earlier run is ignored. */
    #run = 0;

    constructor(
        helper: "Messages" | "FaceTime",
        transport: FramedUdsTransport,
        logger: Logger,
        retryDelaysMs: readonly number[],
        onRecovered: () => Promise<void>
    ) {
        this.#helper = helper;
        this.#transport = transport;
        this.#logger = logger;
        this.#retryDelaysMs = retryDelaysMs;
        this.#onRecovered = onRecovered;
    }

    /** Why this helper is off after a failed start; undefined while it is up or not yet started. */
    get disabledReason(): string | undefined {
        return this.#disabledReason;
    }

    async start(): Promise<void> {
        this.#cancelRetry();
        this.#disabledReason = undefined;
        await this.#attempt(this.#run, 0);
    }

    stop(): Promise<void> {
        this.#cancelRetry();
        return this.#transport.stop();
    }

    /** Clear a pending retry, and make an attempt that is still running ignore its result. */
    #cancelRetry(): void {
        clearTimeout(this.#retryTimer);
        this.#retryTimer = undefined;
        this.#run++;
    }

    async #attempt(run: number, retriesDone: number): Promise<void> {
        try {
            await this.#transport.start();
        } catch (error) {
            if (run === this.#run) this.#handleFailure(run, retriesDone, error);
            return;
        }
        if (run !== this.#run || this.#disabledReason === undefined) return;
        this.#disabledReason = undefined;
        this.#log("info", () => `${this.#helper} helper recovered: its listener started after an earlier failure`);
        try {
            await this.#onRecovered();
        } catch (error) {
            this.#log(
                "warn",
                () => `${this.#helper} helper launch after recovery failed; ${formatSafeErrorMetadata(error)}`
            );
        }
    }

    #handleFailure(run: number, retriesDone: number, error: unknown): void {
        const leftoverFiles = error instanceof PrivateApiArtifactOwnershipConflictError;
        this.#disabledReason = leftoverFiles ? LEFTOVER_HELPER_FILES_REASON : HELPER_LISTENER_FAILED_REASON;
        const retryDelayMs = this.#retryDelaysMs[retriesDone];
        if (retryDelayMs === undefined) {
            this.#logFailure(error, true);
            return;
        }
        if (retriesDone === 0) this.#logFailure(error, false);
        const timer = setTimeout(() => {
            this.#retryTimer = undefined;
            void this.#attempt(run, retriesDone + 1);
        }, retryDelayMs);
        timer.unref();
        this.#retryTimer = timer;
    }

    #logFailure(error: unknown, givingUp: boolean): void {
        this.#log("warn", () => {
            const leftoverFiles = error instanceof PrivateApiArtifactOwnershipConflictError;
            const cause = leftoverFiles
                ? `${LEFTOVER_HELPER_FILES_REASON}, so Gator will not use or delete it`
                : HELPER_LISTENER_FAILED_REASON;
            const errorDetails = leftoverFiles ? "" : `; ${formatSafeErrorMetadata(error)}`;
            if (!givingUp) {
                return (
                    `${this.#helper} helper is off for now: ${cause}; other services keep running. ` +
                    `Gator will try again up to ${this.#retryDelaysMs.length} times${errorDetails}`
                );
            }
            if (leftoverFiles) {
                return (
                    `${this.#helper} helper disabled for this run: ${cause}; other services keep running. ` +
                    "To restore it (only if no other BlueBubbles server is running): " +
                    LEFTOVER_HELPER_FILES_RECOVERY[this.#helper]
                );
            }
            return (
                `${this.#helper} helper disabled for this run: ${cause}; other services keep running. ` +
                `Restart Gator to try again${errorDetails}`
            );
        });
    }

    #log(level: "info" | "warn", message: () => string): void {
        try {
            this.#logger[level](message());
        } catch {
            // Diagnostics are best-effort and must never turn a disabled helper into a failed start.
        }
    }
}

/** Own the helper transports, injection control, send fallback, and their lifecycle adapters. */
export function composePrivateApiRuntime(options: PrivateApiRuntimeCompositionOptions): PrivateApiRuntimeComposition {
    const messagesSocketPath = path.join(options.messagesContainer, "bb-pa.sock");
    const messagesHandshakePath = path.join(privateApiHelperDirectory(options.messagesContainer), "handshake.json");
    const faceTimeNarrowSocketPath = path.join(options.faceTimeContainer, "bb-pa-ft.sock");
    const faceTimeNarrowHandshakePath = path.join(
        privateApiHelperDirectory(options.faceTimeContainer),
        "handshake-ft.json"
    );
    const availabilitySecret = randomBytes(24).toString("hex");
    const faceTimeNarrowSecret = randomBytes(24).toString("hex");
    const availabilityTransport = new FramedUdsTransport({
        socketPath: messagesSocketPath,
        secret: availabilitySecret,
        expectedProcess: "messages",
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: options.privateApiOwnershipReceiptRoot,
            role: "messages",
            socketPath: messagesSocketPath,
            handshakeFilePath: messagesHandshakePath
        }),
        groupTargetReader: options.imessageGroupTargetReader,
        logger: options.logger
    });
    const messagesTransport = new DisabledPrivateApiTransport();
    const faceTimeNarrowTransport = new FramedUdsTransport({
        socketPath: faceTimeNarrowSocketPath,
        secret: faceTimeNarrowSecret,
        expectedProcess: "facetime",
        artifactOwnership: new PrivateApiArtifactOwnership({
            receiptRoot: options.privateApiOwnershipReceiptRoot,
            role: "facetime",
            socketPath: faceTimeNarrowSocketPath,
            handshakeFilePath: faceTimeNarrowHandshakePath
        }),
        logger: options.logger
    });

    const messagesCandidate = options.verifiedMessagesHelper;
    const verifiedMessagesCandidate =
        messagesCandidate !== undefined &&
        path.isAbsolute(messagesCandidate.path) &&
        path.resolve(messagesCandidate.path) === messagesCandidate.path &&
        /^[0-9a-f]{64}$/.test(messagesCandidate.sha256)
            ? messagesCandidate
            : undefined;
    const faceTimeCandidate = options.verifiedFaceTimeNarrowHelper;
    const verifiedFaceTimeCandidate =
        faceTimeCandidate !== undefined &&
        path.isAbsolute(faceTimeCandidate.path) &&
        path.resolve(faceTimeCandidate.path) === faceTimeCandidate.path &&
        /^[0-9a-f]{64}$/.test(faceTimeCandidate.sha256)
            ? faceTimeCandidate
            : undefined;
    const faceTimeLinkSourceEnabled = options.enableFaceTimeLinkCreation === true;
    const faceTimeCallStartSourceEnabled = options.enableFaceTimeCallStart === true;
    const faceTimeCallAnswerSourceEnabled = options.enableFaceTimeCallAnswer === true;
    const faceTimeCallLeaveSourceEnabled = options.enableFaceTimeCallLeave === true;
    const anyFaceTimeNarrowSourceEnabled =
        faceTimeLinkSourceEnabled ||
        faceTimeCallStartSourceEnabled ||
        faceTimeCallAnswerSourceEnabled ||
        faceTimeCallLeaveSourceEnabled;
    // A helper listener that could not start, and a helper that crashed five times in a row at
    // launch, both wait 30 s, 2 min and 10 min before each retry.
    const retryDelaysMs = options.helperListenerRetryDelaysMs ?? HELPER_LISTENER_RETRY_DELAYS_MS;
    const injector = new HelperInjector({
        targets: [
            ...(verifiedMessagesCandidate
                ? [
                      {
                          appName: "Messages" as const,
                          dylibPath: verifiedMessagesCandidate.path,
                          expectedSha256: verifiedMessagesCandidate.sha256,
                          secret: availabilitySecret,
                          socketPath: messagesSocketPath,
                          // This narrowly admitted read-only capability is automatic. The retired broad
                          // enablePrivateApi preference continues to authorize nothing. Launch only while
                          // Gator's own listener owns socketPath, so the helper never presents its secret
                          // to a leftover or planted socket.
                          isEnabled: () => availabilityTransport.status().listening
                      }
                  ]
                : []),
            ...(verifiedFaceTimeCandidate && anyFaceTimeNarrowSourceEnabled
                ? [
                      {
                          appName: "FaceTime" as const,
                          dylibPath: verifiedFaceTimeCandidate.path,
                          expectedSha256: verifiedFaceTimeCandidate.sha256,
                          secret: faceTimeNarrowSecret,
                          socketPath: faceTimeNarrowSocketPath,
                          // Same rule: launch only while Gator's own listener owns socketPath.
                          isEnabled: () => faceTimeNarrowTransport.status().listening
                      }
                  ]
                : [])
        ],
        runner: options.helperProcessRunner ?? new MacHelperProcessRunner(),
        logger: options.logger,
        failureCapRetryDelaysMs: retryDelaysMs
    });
    const artifactAvailable = verifiedMessagesCandidate !== undefined && injector.isAvailable("Messages");
    const faceTimeNarrowArtifactAvailable =
        verifiedFaceTimeCandidate !== undefined && anyFaceTimeNarrowSourceEnabled && injector.isAvailable("FaceTime");
    const faceTimeLinkEnabled = faceTimeNarrowArtifactAvailable && faceTimeLinkSourceEnabled;
    const faceTimeCallStartEnabled = faceTimeNarrowArtifactAvailable && faceTimeCallStartSourceEnabled;
    const faceTimeCallAnswerEnabled = faceTimeNarrowArtifactAvailable && faceTimeCallAnswerSourceEnabled;
    const faceTimeCallLeaveEnabled = faceTimeNarrowArtifactAvailable && faceTimeCallLeaveSourceEnabled;
    const anyHelperArtifactAvailable = artifactAvailable || faceTimeNarrowArtifactAvailable;
    const faceTimeLinkCreator = new HelperFaceTimeLinkCreator(faceTimeNarrowTransport, faceTimeLinkEnabled);
    const faceTimeCallStarter = new HelperFaceTimeCallStarter(faceTimeNarrowTransport, faceTimeCallStartEnabled);
    const faceTimeCallAnswerer = new HelperFaceTimeCallAnswerer(faceTimeNarrowTransport, faceTimeCallAnswerEnabled);
    const faceTimeCallLeaver = new HelperFaceTimeCallLeaver(faceTimeNarrowTransport, faceTimeCallLeaveEnabled);
    // FP-006: off unless the admitted helper is a listed FP-006 build AND the owner enabled it. The
    // pinned helper's digest is not listed, so with it every new switch stays false and the reviewed
    // group senders keep refusing `any;+;`.
    const imessageRestoredFeatures = createIMessageRestoredFeatureGate({
        helperSha256: artifactAvailable ? verifiedMessagesCandidate?.sha256 : undefined,
        ownerEnabled: () => options.imessageRestoredFeaturesEnabled?.() === true,
        helperConnected: () => availabilityTransport.isConnected(),
        ...(options.fp006HelperSha256s ? { admittedSha256s: options.fp006HelperSha256s } : {}),
        onOwnerEnabledForUnlistedBuild: () => {
            try {
                options.logger.warn(
                    "restored iMessage features are switched on, but the running Messages helper is not a listed " +
                        "FP-006 build, so they stay off; add its digest to FP006_MESSAGES_HELPER_SHA256S once it is pinned"
                );
            } catch {
                // Diagnostics are best-effort.
            }
        }
    });
    const acceptsAnyGroupPrefix = (): boolean => imessageRestoredFeatures.acceptsAnyGroupPrefix();
    const imessageAvailability = new HelperIMessageAvailabilityReader(availabilityTransport);
    const imessageAccountStatus = new HelperIMessageAccountStatusReader(availabilityTransport, artifactAvailable);
    const imessageAliasChanger = new HelperIMessageAliasChanger(availabilityTransport, artifactAvailable);
    const imessageReadStateSender = new HelperIMessageReadStateSender(availabilityTransport, artifactAvailable);
    const imessageEditSender = new HelperIMessageEditSender(availabilityTransport, artifactAvailable);
    const imessageUnsendSender = new HelperIMessageUnsendSender(availabilityTransport, artifactAvailable);
    const imessageRemoteDeleteSender = new HelperIMessageRemoteDeleteSender(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageEffectSender = new HelperIMessageEffectSender(availabilityTransport, artifactAvailable);
    const imessageMentionSender = new HelperIMessageMentionSender(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageFormattedSender = new HelperIMessageFormattedSender(availabilityTransport, artifactAvailable);
    const imessageTextSender = new HelperIMessageTextSender(availabilityTransport, artifactAvailable);
    const imessageGroupRenameSender = new HelperIMessageGroupRenameSender(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageGroupPhotoSender = new HelperIMessageGroupPhotoSender(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageGroupParticipantAdder = new HelperIMessageGroupParticipantAdder(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageGroupParticipantRemover = new HelperIMessageGroupParticipantRemover(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageGroupLeaver = new HelperIMessageGroupLeaver(
        availabilityTransport,
        artifactAvailable,
        acceptsAnyGroupPrefix
    );
    const imessageTypingSender = new HelperIMessageTypingSender(availabilityTransport, artifactAvailable);
    const imessageTypingEvents = new IMessageTypingEventSource(availabilityTransport, artifactAvailable);
    const imessageAliasEvents = new IMessageAliasEventSource(availabilityTransport, artifactAvailable);
    const newChatCreator = artifactAvailable ? new HelperIMessageNewChatCreator(availabilityTransport) : undefined;
    const stagingDirectory = options.attachmentStagingDirectory;
    // Attachment, voice, contact and location sends all need the staging folder as an exact
    // absolute path: one that path.resolve leaves unchanged.
    const stagingDirectoryIsExact =
        typeof stagingDirectory === "string" &&
        path.isAbsolute(stagingDirectory) &&
        path.resolve(stagingDirectory) === stagingDirectory;
    const fileSendsEnabled = artifactAvailable && stagingDirectoryIsExact;
    const narrowAttachmentUploader =
        fileSendsEnabled && stagingDirectory
            ? new HelperIMessageAttachmentUploader(availabilityTransport, stagingDirectory, true)
            : undefined;
    const narrowReactionSender = artifactAvailable
        ? new HelperIMessageReactionSender(availabilityTransport)
        : undefined;
    const narrowVoiceUploader =
        fileSendsEnabled && stagingDirectory
            ? new HelperIMessageVoiceUploader(availabilityTransport, stagingDirectory)
            : undefined;
    const narrowContactSender =
        fileSendsEnabled && stagingDirectory
            ? new HelperIMessageContactSender(availabilityTransport, stagingDirectory)
            : undefined;
    const narrowReplySender = artifactAvailable ? new HelperIMessageReplySender(availabilityTransport) : undefined;
    const narrowLocationSender =
        fileSendsEnabled && stagingDirectory
            ? new HelperIMessageLocationSender(availabilityTransport, stagingDirectory)
            : undefined;
    const imessageRestored: IMessageRestoredSenders = {
        gate: imessageRestoredFeatures,
        ...(artifactAvailable
            ? {
                  tapback: new HelperIMessageTapbackSender(availabilityTransport, imessageRestoredFeatures),
                  partReply: new HelperIMessagePartReplySender(availabilityTransport, imessageRestoredFeatures),
                  groupEdit: new HelperIMessageGroupEditSender(availabilityTransport, imessageRestoredFeatures),
                  groupUnsend: new HelperIMessageGroupUnsendSender(availabilityTransport, imessageRestoredFeatures),
                  groupEffect: new HelperIMessageGroupEffectSender(availabilityTransport, imessageRestoredFeatures),
                  groupFormatted: new HelperIMessageGroupFormattedSender(
                      availabilityTransport,
                      imessageRestoredFeatures
                  ),
                  groupReadState: new HelperIMessageGroupReadStateSender(
                      availabilityTransport,
                      imessageRestoredFeatures
                  ),
                  subject: new HelperIMessageSubjectSender(availabilityTransport, imessageRestoredFeatures),
                  groupNameClear: new HelperIMessageGroupNameClearSender(
                      availabilityTransport,
                      imessageRestoredFeatures
                  ),
                  groupCreate: new HelperIMessageGroupCreateSender(availabilityTransport, imessageRestoredFeatures)
              }
            : {}),
        ...(fileSendsEnabled && stagingDirectory
            ? {
                  groupContact: new HelperIMessageGroupContactSender(
                      availabilityTransport,
                      stagingDirectory,
                      imessageRestoredFeatures
                  ),
                  groupLocation: new HelperIMessageGroupLocationSender(
                      availabilityTransport,
                      stagingDirectory,
                      imessageRestoredFeatures
                  ),
                  attachments: new HelperIMessageAttachmentsSender(
                      availabilityTransport,
                      stagingDirectory,
                      imessageRestoredFeatures
                  )
              }
            : {})
    };
    // Group cards and attachments also need the exact staging folder.
    const supportsIMessageRestoredFeature = (feature: IMessageRestoredFeature): boolean => {
        const needsFiles =
            feature === "supports_imessage_group_contact" ||
            feature === "supports_imessage_group_location" ||
            feature === "supports_imessage_attachments_v2" ||
            feature === "supports_imessage_group_attachment_upload";
        return imessageRestoredFeatures.isEnabled(feature) && (!needsFiles || fileSendsEnabled);
    };
    // A narrow command is live only while the verified helper is connected; a file send also needs
    // the exact staging folder.
    const helperLive = (): boolean => artifactAvailable && availabilityTransport.isConnected();
    const fileSendsLive = (): boolean => fileSendsEnabled && availabilityTransport.isConnected();
    const imessageAvailabilityStatus = (): IMessageAvailabilityRuntimeStatus => {
        const transport = availabilityTransport.status();
        return {
            artifactAvailable,
            listening: artifactAvailable && transport.listening,
            connected: artifactAvailable && transport.connected
        };
    };
    // A helper listener that could not start turns off only that helper while Gator retries it. A
    // retry that succeeds refreshes the injector, which skipped that helper while its listener was down.
    const messagesListener = new OptionalHelperListener(
        "Messages",
        availabilityTransport,
        options.logger,
        retryDelaysMs,
        () => injector.refresh()
    );
    const faceTimeListener = new OptionalHelperListener(
        "FaceTime",
        faceTimeNarrowTransport,
        options.logger,
        retryDelaysMs,
        () => injector.refresh()
    );

    const sender = new MessageSender(
        messagesTransport,
        new AppleScriptFallback(options.appleScriptRunner ?? new OsascriptRunner(), options.logger),
        options.logger,
        options.attachmentStager,
        newChatCreator,
        narrowAttachmentUploader,
        narrowReactionSender,
        narrowVoiceUploader,
        narrowContactSender,
        narrowReplySender,
        narrowLocationSender,
        imessageRestored
    );

    return {
        messagesTransport,
        sender,
        imessageAvailability,
        imessageAccountStatus,
        imessageAliasChanger,
        imessageReadStateSender,
        imessageEditSender,
        imessageUnsendSender,
        imessageRemoteDeleteSender,
        imessageEffectSender,
        imessageMentionSender,
        imessageFormattedSender,
        imessageTextSender,
        imessageGroupRenameSender,
        imessageGroupPhotoSender,
        imessageGroupParticipantAdder,
        imessageGroupParticipantRemover,
        imessageGroupLeaver,
        imessageRestored,
        imessageRestoredFeatures,
        supportsIMessageRestoredFeature,
        faceTimeLinkCreator,
        faceTimeCallStarter,
        faceTimeCallAnswerer,
        faceTimeCallLeaver,
        imessageTypingSender,
        imessageTypingEvents,
        imessageAliasEvents,
        imessageAvailabilityStatus,
        supportsIMessageAccountStatus: () => imessageAccountStatus.isConnected(),
        supportsIMessageAliasChange: () => imessageAliasChanger.isConnected(),
        supportsIMessageReadState: () => imessageReadStateSender.isConnected(),
        supportsIMessageEdit: () => imessageEditSender.isConnected(),
        supportsIMessageUnsend: () => imessageUnsendSender.isConnected(),
        supportsIMessageRemoteDelete: () => imessageRemoteDeleteSender.isConnected(),
        supportsIMessageEffects: () => imessageEffectSender.isConnected(),
        supportsIMessageMentions: () => imessageMentionSender.isConnected(),
        supportsIMessageFormattedMessages: () => imessageFormattedSender.isConnected(),
        supportsIMessagePlainText: () => imessageTextSender.isConnected(),
        supportsIMessageGroupRename: () => imessageGroupRenameSender.isConnected(),
        supportsIMessageGroupPhoto: () => imessageGroupPhotoSender.isConnected(),
        supportsIMessageGroupParticipantAdd: () =>
            imessageGroupParticipantAdder.isConnected() &&
            imessageAvailability.isConnected() &&
            imessageAccountStatus.isConnected(),
        supportsIMessageGroupParticipantRemove: () =>
            imessageGroupParticipantRemover.isConnected() && imessageAccountStatus.isConnected(),
        supportsIMessageGroupLeave: () => imessageGroupLeaver.isConnected(),
        supportsIMessageTyping: () => imessageTypingSender.isConnected(),
        supportsIMessageNewChat: helperLive,
        supportsIMessageAttachmentUpload: fileSendsLive,
        supportsIMessageVoiceUpload: fileSendsLive,
        supportsIMessagePdfAttachmentUpload: fileSendsLive,
        supportsIMessageAttachmentCaptionUpload: fileSendsLive,
        supportsIMessageReactions: helperLive,
        supportsIMessageScheduledAttachment: fileSendsLive,
        supportsIMessageContact: fileSendsLive,
        supportsIMessageReplies: helperLive,
        supportsIMessageLocation: fileSendsLive,
        supportsFaceTimeLinkCreation: () => faceTimeLinkCreator.isConnected(),
        supportsFaceTimeCallStart: () => faceTimeCallStarter.isConnected(),
        supportsFaceTimeCallAnswer: () => faceTimeCallAnswerer.isConnected(),
        supportsFaceTimeCallLeave: () => faceTimeCallLeaver.isConnected(),
        services: {
            messagesTransport: {
                name: "imessage-availability-helper",
                start: () => (artifactAvailable ? messagesListener.start() : Promise.resolve()),
                stop: () => messagesListener.stop(),
                health: () =>
                    classifyAvailabilityTransportHealth(imessageAvailabilityStatus(), messagesListener.disabledReason)
            },
            faceTimeNarrowTransport: {
                name: "facetime-narrow-helper",
                start: () => (faceTimeNarrowArtifactAvailable ? faceTimeListener.start() : Promise.resolve()),
                stop: () => faceTimeListener.stop(),
                health: () =>
                    classifyFaceTimeNarrowTransportHealth(
                        faceTimeNarrowArtifactAvailable,
                        faceTimeNarrowTransport.status(),
                        faceTimeListener.disabledReason
                    )
            },
            injector: {
                name: "private-api-helper-injector",
                start: () => (anyHelperArtifactAvailable ? injector.start() : Promise.resolve()),
                stop: () => injector.stop(),
                health: () => {
                    const status = injector.status();
                    return classifyInjectorHealth({
                        // A helper whose listener could not start is deliberately never launched, so it
                        // is not counted as an admitted injection awaiting supervision.
                        messagesArtifactAvailable: artifactAvailable && messagesListener.disabledReason === undefined,
                        faceTimeArtifactAvailable:
                            faceTimeNarrowArtifactAvailable && faceTimeListener.disabledReason === undefined,
                        messagesLoopOwned: status.messagesLoopOwned,
                        faceTimeLoopOwned: status.faceTimeLoopOwned,
                        stopTimedOut: status.stopTimedOut
                    });
                }
            }
        }
    };
}

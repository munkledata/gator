import fs from "node:fs/promises";
import path from "node:path";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";

/**
 * FP-006: narrow helper commands that restore group, emoji, part, subject and richer attachment
 * sends. Every one of them is OFF unless all three hold:
 *
 * 1. the running Messages helper is a build that has these commands (its digest is listed in
 *    {@link FP006_MESSAGES_HELPER_SHA256S});
 * 2. the owner turned on `imessageRestoredFeaturesEnabled` in the server config (default false);
 * 3. that helper is connected right now.
 *
 * Each digest is the one bbd receives as BBD_MESSAGES_HELPER_SHA256 for that build (the manifest
 * entry's `sha256`, which is the final packaged binary's digest). Both listed digests are the FP-006
 * helper built from helper revision 46e4af0: the Apple Development-signed artifact, and the same code
 * after packaging's `local-adhoc-resign-v1` transform, which is what Gator.app ships and what bbd
 * actually receives (its manifest entry records 8bf5b306… as `provenance.sourceBinarySha256`).
 */
export const FP006_MESSAGES_HELPER_SHA256S: ReadonlySet<string> = new Set<string>([
    "8bf5b306ff5e0f4b245713944c5d82c7de525c8202c8f0009ae5984eca908ef7",
    "ee85cee05e8a9ae6fd2eb4c41e4a8b08ea72740a6a9e379807895339a0cda0db"
]);

/** The additive server-info switches. Each one defaults to false. */
export const IMESSAGE_RESTORED_FEATURES = [
    "supports_imessage_group_reactions",
    "supports_imessage_emoji_reactions",
    "supports_imessage_part_reactions",
    "supports_imessage_group_replies",
    "supports_imessage_part_replies",
    "supports_imessage_group_edit",
    "supports_imessage_group_unsend",
    "supports_imessage_group_effects",
    "supports_imessage_group_formatting",
    "supports_imessage_group_read_state",
    "supports_imessage_group_contact",
    "supports_imessage_group_location",
    "supports_imessage_attachments_v2",
    "supports_imessage_group_attachment_upload",
    "supports_imessage_subject",
    "supports_imessage_group_name_clear",
    "supports_imessage_group_create"
] as const;

export type IMessageRestoredFeature = (typeof IMESSAGE_RESTORED_FEATURES)[number];

export interface IMessageRestoredFeatureGate {
    /**
     * The same three-way gate as {@link isEnabled}: a listed FP-006 build, the owner setting on and
     * a connected helper. It lets the reviewed group commands (rename, photo, participants, leave,
     * mentions, group delete) address `any;+;` groups: the pinned helper 49514a1 refuses that
     * prefix, the FP-006 build (1881a56) accepts it.
     */
    acceptsAnyGroupPrefix(): boolean;
    /** True only for a listed build, the owner setting on, and a connected helper. */
    isEnabled(feature: IMessageRestoredFeature): boolean;
}

export const DISABLED_IMESSAGE_RESTORED_FEATURES: IMessageRestoredFeatureGate = Object.freeze({
    acceptsAnyGroupPrefix: () => false,
    isEnabled: () => false
});

export interface IMessageRestoredFeatureGateOptions {
    /** The digest Electron verified for the admitted helper; undefined when none is admitted. */
    helperSha256: string | undefined;
    /** The owner's config switch, read on every call. */
    ownerEnabled: () => boolean;
    /** The verified helper is connected right now. */
    helperConnected: () => boolean;
    /** Test seam only; production uses {@link FP006_MESSAGES_HELPER_SHA256S}. */
    admittedSha256s?: ReadonlySet<string>;
    /**
     * Called at most once, the first time the owner setting is seen on while an admitted helper is
     * not a listed FP-006 build (for example a digest left out of the list). It names no digest.
     */
    onOwnerEnabledForUnlistedBuild?: () => void;
}

export function createIMessageRestoredFeatureGate(
    options: IMessageRestoredFeatureGateOptions
): IMessageRestoredFeatureGate {
    const admitted = options.admittedSha256s ?? FP006_MESSAGES_HELPER_SHA256S;
    const newBuild =
        typeof options.helperSha256 === "string" &&
        /^[0-9a-f]{64}$/.test(options.helperSha256) &&
        admitted.has(options.helperSha256);
    const safe = (read: () => boolean): boolean => {
        try {
            return read() === true;
        } catch {
            return false;
        }
    };
    // Each of the three guards alone keeps everything off (test/restoredGateProof.test.ts).
    let warnedUnlistedBuild = false;
    const open = (): boolean => {
        if (!newBuild) {
            if (
                !warnedUnlistedBuild &&
                typeof options.helperSha256 === "string" &&
                options.onOwnerEnabledForUnlistedBuild !== undefined &&
                safe(options.ownerEnabled)
            ) {
                warnedUnlistedBuild = true;
                try {
                    options.onOwnerEnabledForUnlistedBuild();
                } catch {
                    // A diagnostic must never open or break the gate.
                }
            }
            return false;
        }
        return safe(options.ownerEnabled) && safe(options.helperConnected);
    };
    return {
        acceptsAnyGroupPrefix: open,
        isEnabled: (feature: IMessageRestoredFeature) =>
            (IMESSAGE_RESTORED_FEATURES as readonly string[]).includes(feature) && open()
    };
}

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

export function isBoundedHelperString(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

const REVIEWED_GROUP_GUID = /^iMessage;\+;.+$/s;
const ANY_GROUP_GUID = /^any;\+;.+$/s;

/**
 * The prefix rule shared by the reviewed group senders: `iMessage;+;X` always, `any;+;X` only when
 * the running helper accepts it. Callers still prove the chat in chat.db (service iMessage, group
 * style) before dispatch; the prefix alone proves nothing.
 */
export function matchesReviewedGroupGuidPrefix(value: string, acceptAnyGroupPrefix: boolean): boolean {
    return REVIEWED_GROUP_GUID.test(value) || (acceptAnyGroupPrefix && ANY_GROUP_GUID.test(value));
}

const RESTORED_CHAT_GUID = /^(iMessage|any);([+-]);(.+)$/s;

export type RestoredChatKind = "group" | "direct";

/** The FP-006 chat addressing: `iMessage;-;X`, `any;-;X`, `iMessage;+;X` or `any;+;X`. */
export function restoredChatKind(value: unknown): RestoredChatKind | undefined {
    if (!isBoundedHelperString(value)) return undefined;
    const match = RESTORED_CHAT_GUID.exec(value);
    if (!match || match[3]!.length === 0) return undefined;
    return match[2] === "+" ? "group" : "direct";
}

/** True when `candidate` is `iMessage` or `any` with the same separator and identifier as `requested`. */
export function isChatGuidAlias(requested: string, candidate: unknown): boolean {
    if (typeof candidate !== "string") return false;
    const left = RESTORED_CHAT_GUID.exec(requested);
    const right = RESTORED_CHAT_GUID.exec(candidate);
    return left !== null && right !== null && left[2] === right[2] && left[3] === right[3];
}

export type RestoredReply =
    { kind: "sent"; identifier: string; chatGuid: string } | { kind: "refused" } | { kind: "unknown" };

function hasExactErrorDispatchState(response: TransportResponse, dispatchState: string): boolean {
    if (Object.keys(response).sort().join(",") !== "error,extra") return false;
    const extra = response.extra;
    return (
        isBoundedHelperError(response.error) &&
        extra !== null &&
        typeof extra === "object" &&
        !Array.isArray(extra) &&
        Object.keys(extra).join(",") === "dispatchState" &&
        extra["dispatchState"] === dispatchState
    );
}

function isBoundedHelperError(value: unknown): boolean {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

/**
 * Classify one FP-006 reply. Only the exact refusal `{error, dispatchState:"not_dispatched"}` means
 * nothing was sent. Only the exact success `{identifier, chatGuid}`, with `chatGuid` an alias of the
 * requested chat and `identifier` different from `forbiddenIdentifier` (the target message), is
 * "sent". Everything else, including `outcome_unknown`, is unknown and must not be retried.
 */
export function classifyRestoredReply(
    response: TransportResponse,
    requestedChatGuid: string,
    options: { forbiddenIdentifier?: string; identifierMustBeChat?: boolean } = {}
): RestoredReply {
    if (hasExactErrorDispatchState(response, "not_dispatched")) return { kind: "refused" };
    if (Object.keys(response).sort().join(",") !== "extra,identifier") return { kind: "unknown" };
    const extra = response.extra;
    if (extra === null || typeof extra !== "object" || Array.isArray(extra)) return { kind: "unknown" };
    if (Object.keys(extra).join(",") !== "chatGuid") return { kind: "unknown" };
    const chatGuid = extra["chatGuid"];
    const identifier = response.identifier;
    if (!isBoundedHelperString(identifier) || !isBoundedHelperString(chatGuid)) return { kind: "unknown" };
    if (!isChatGuidAlias(requestedChatGuid, chatGuid)) return { kind: "unknown" };
    if (options.forbiddenIdentifier !== undefined && identifier === options.forbiddenIdentifier) {
        return { kind: "unknown" };
    }
    if (options.identifierMustBeChat === true && identifier !== chatGuid) return { kind: "unknown" };
    return { kind: "sent", identifier, chatGuid };
}

/** What one FP-006 dispatch answers; see {@link dispatchRestoredCommand}. */
export type RestoredDispatchResult = RestoredReply | { kind: "unavailable" } | { kind: "invalid_target" };

/**
 * Send one fixed FP-006 frame exactly once. A transport failure that proves nothing was written is
 * "unavailable", or "invalid_target" when the M1 group guard refused the chat (see
 * IMessageGroupTargetGuard.ts); any other throw is "unknown". Never retries.
 */
export async function dispatchRestoredCommand(
    transport: Pick<PrivateApiTransport, "send">,
    request: { action: string; data: Record<string, unknown> },
    timeoutMs: number,
    requestedChatGuid: string,
    options: { forbiddenIdentifier?: string; identifierMustBeChat?: boolean } = {}
): Promise<RestoredDispatchResult> {
    let response: TransportResponse;
    try {
        response = await transport.send(request, timeoutMs);
    } catch (error) {
        if (error instanceof PrivateApiGroupTargetRefusedError) return { kind: "invalid_target" };
        if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
            return { kind: "unavailable" };
        }
        return { kind: "unknown" };
    }
    return classifyRestoredReply(response, requestedChatGuid, options);
}

export const IMESSAGE_RESTORED_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_RESTORED_SUBJECT_MAX_UTF8_BYTES = 1024;
export const IMESSAGE_RESTORED_PART_INDEX_MAX = 63;

/** Text, caption or reply: nonblank UTF-8 up to 64 KiB, tab/newline allowed, no other controls, no U+FFFC. */
export function isValidRestoredText(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        // eslint-disable-next-line no-control-regex -- the helper refuses every control except tab and newline.
        !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f￼]/u.test(value) &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_RESTORED_TEXT_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
}

/** Subject: one nonblank line up to 1 KiB, no controls. */
export function isValidRestoredSubject(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        !hasControlCharacter(value) &&
        !value.includes("￼") &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_RESTORED_SUBJECT_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
}

/** A JSON integer 0-63; a Boolean or a float is refused. */
export function isValidRestoredPartIndex(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= IMESSAGE_RESTORED_PART_INDEX_MAX
    );
}

const STAGED_UPLOAD_DIRECTORY =
    /^gator-upload-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Prove one server-staged file: an exact absolute path directly inside a `gator-upload-*` folder of
 * the staging root, owner-only folder and file, a single-link regular file, no symlink, and size in
 * (0, maxBytes]. Returns its size; throws on any doubt.
 */
export async function assertOwnedStagedUpload(
    stagingRoot: string,
    filePath: unknown,
    maxBytes: number
): Promise<number> {
    if (
        typeof filePath !== "string" ||
        !path.isAbsolute(filePath) ||
        path.resolve(filePath) !== filePath ||
        hasControlCharacter(filePath) ||
        Buffer.byteLength(filePath, "utf8") > 4096 ||
        path.basename(filePath).startsWith(".")
    ) {
        throw new Error("staged upload path is invalid");
    }
    const stagedDirectory = path.dirname(filePath);
    if (!STAGED_UPLOAD_DIRECTORY.test(path.basename(stagedDirectory))) throw new Error("staged upload path is invalid");
    const ownerUid = process.getuid?.();
    if (ownerUid === undefined) throw new Error("staged upload owner is unknown");
    const [canonicalRoot, canonicalDirectory, canonicalFile, directory, file] = await Promise.all([
        fs.realpath(path.resolve(stagingRoot)),
        fs.realpath(stagedDirectory),
        fs.realpath(filePath),
        fs.lstat(stagedDirectory),
        fs.lstat(filePath)
    ]);
    if (
        path.dirname(stagedDirectory) !== canonicalRoot ||
        canonicalDirectory !== stagedDirectory ||
        canonicalFile !== filePath ||
        !directory.isDirectory() ||
        directory.isSymbolicLink() ||
        directory.uid !== ownerUid ||
        (directory.mode & 0o077) !== 0 ||
        !file.isFile() ||
        file.isSymbolicLink() ||
        file.uid !== ownerUid ||
        (file.mode & 0o077) !== 0 ||
        file.nlink !== 1 ||
        file.size <= 0 ||
        file.size > maxBytes
    ) {
        throw new Error("staged upload file is invalid");
    }
    return file.size;
}

/** The FP-006 command is off, disconnected, or its input is outside the contract; nothing was sent. */
export class IMessageRestoredSendUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_restored_send_unavailable";
    readonly retryable = true;

    constructor() {
        super("This iMessage feature is unavailable");
        this.name = "IMessageRestoredSendUnavailableError";
    }
}

/** The target or input is invalid; nothing was sent. */
export class IMessageRestoredSendInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_restored_send_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage target or input is invalid");
        this.name = "IMessageRestoredSendInvalidTargetError";
    }
}

/** The helper refused before sending; nothing was sent. */
export class IMessageRestoredSendRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_restored_send_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage send was refused; nothing was sent");
        this.name = "IMessageRestoredSendRejectedError";
    }
}

/** The send may have happened. Never retried automatically. */
export class IMessageRestoredSendOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_restored_send_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage send outcome is unknown; this request was not sent again");
        this.name = "IMessageRestoredSendOutcomeUnknownError";
    }
}

export function restoredReplyToResult(reply: RestoredDispatchResult): { guid: string } {
    if (reply.kind === "sent") return { guid: reply.identifier };
    if (reply.kind === "invalid_target") throw new IMessageRestoredSendInvalidTargetError();
    if (reply.kind === "unavailable") throw new IMessageRestoredSendUnavailableError();
    if (reply.kind === "refused") throw new IMessageRestoredSendRejectedError();
    throw new IMessageRestoredSendOutcomeUnknownError();
}

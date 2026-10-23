import {
    exactRcsAttemptCorrelation,
    isRcsShortTmpId,
    parseRcsAttemptCorrelation,
    type RcsAttemptCorrelation
} from "./rcsAttemptCorrelation";
import type { RcsMessageRefusal } from "./rcsMessageClassification";

/** Where the server got a frame for one of our own messages. */
export type RcsOwnFrameSource = "live" | "sweep" | "backfill";

/** What a frame's tmpID looked like. The id itself is never kept. */
export type RcsTmpIdShape =
    "none" | "short-resolved" | "short-minted-unmatched" | "short-foreign" | "envelope" | "other";

/** Why the listener refused a live message frame: the first field that failed, or the identity gate. */
export type RcsLiveFrameRefusal = RcsMessageRefusal | "reactions" | "identity";

/** How often the summary may be written. */
export const RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS = 60 * 60_000;

const DEFAULT_COUNT_MAX = 1_000_000;
// Every value of each type, in the order the line prints them; the compiler checks both lists are complete.
const SHAPE_LABELS = {
    none: true,
    "short-resolved": true,
    "short-minted-unmatched": true,
    "short-foreign": true,
    envelope: true,
    other: true
} as const satisfies Record<RcsTmpIdShape, true>;
const REFUSAL_LABELS = {
    reactions: true,
    record: true,
    messageID: true,
    conversationID: true,
    providerEpoch: true,
    sender: true,
    senderIsMe: true,
    text: true,
    timestampMs: true,
    type: true,
    status: true,
    statusRaw: true,
    tmpID: true,
    phoneID: true,
    isOld: true,
    attachments: true,
    attachment: true,
    error: true,
    identity: true
} as const satisfies Record<RcsLiveFrameRefusal, true>;
const SHAPES = Object.keys(SHAPE_LABELS) as RcsTmpIdShape[];
/** Every refusal reason, in the order the summary names them. */
export const RCS_LIVE_FRAME_REFUSALS: readonly RcsLiveFrameRefusal[] = Object.keys(
    REFUSAL_LABELS
) as RcsLiveFrameRefusal[];
const SOURCES: readonly RcsOwnFrameSource[] = ["live", "sweep", "backfill"];
/** Refusals whose raw senderIsMe cannot say whose frame it was, so the frame may have been ours. */
const OWNERSHIP_UNKNOWN: ReadonlySet<RcsLiveFrameRefusal> = new Set(["record", "senderIsMe", "error"]);

/**
 * A fixed label for the shape of an outbound frame's tmpID: a short id this server resolved
 * (`short-resolved`); a short id it minted but could not match in this conversation and pairing
 * (`short-minted-unmatched`); a short id it holds no row for (`short-foreign`: made elsewhere, such as
 * on the phone, pruned, or unreadable); the long envelope; anything else; or none. `minted` is asked
 * only for a short id that did not resolve.
 */
export function rcsTmpIdShape(tmpId: unknown, resolved: string | undefined, minted: () => boolean): RcsTmpIdShape {
    if (typeof tmpId !== "string" || tmpId.length === 0) return "none";
    if (isRcsShortTmpId(tmpId)) {
        if (resolved !== undefined) return "short-resolved";
        return minted() ? "short-minted-unmatched" : "short-foreign";
    }
    return parseRcsAttemptCorrelation(tmpId)?.attemptGuid !== undefined ? "envelope" : "other";
}

interface SourceCounts {
    frames: number;
    shapes: Record<RcsTmpIdShape, number>;
    /** Frames the sidecar marked isOld (history replays); printed as `replays=`. */
    replays: number;
    linked: number;
}

interface RefusalCounts {
    all: number;
    fromMe: number;
}

/** Options for {@link RcsOwnFrameDiagnostics}. Production passes both send counters. */
export interface RcsOwnFrameDiagnosticsOptions {
    now?: () => number;
    windowMs?: number;
    countMax?: number;
    /** RCS sends since start that got a short tmpID (`minted=`). */
    mintedSinceStart?: () => number;
    /** RCS sends since start that used the long tmpID because no short one could be kept (`fallbacks=`). */
    fallbacksSinceStart?: () => number;
}

/** The two send counters production reads from the RCS cache, each from its own getter. */
export function rcsOwnFrameSendCounters(cache: {
    readonly shortTmpIdsMinted: number;
    readonly shortTmpIdFallbacks: number;
}): Required<Pick<RcsOwnFrameDiagnosticsOptions, "mintedSinceStart" | "fallbacksSinceStart">> {
    return {
        mintedSinceStart: () => cache.shortTmpIdsMinted,
        fallbacksSinceStart: () => cache.shortTmpIdFallbacks
    };
}

function emptySourceCounts(): SourceCounts {
    return {
        frames: 0,
        shapes: {
            none: 0,
            "short-resolved": 0,
            "short-minted-unmatched": 0,
            "short-foreign": 0,
            envelope: 0,
            other: 0
        },
        replays: 0,
        linked: 0
    };
}

/**
 * Counts the frames for our own RCS messages so a production log, which keeps only warnings and
 * errors, shows why a send's attempt is or is not linked to its server copy. Per source it counts the
 * tmpID shape, history replays (`replays`), and whether the exact attempt the app receives is stored
 * after the frame (`linked`); it also counts live message frames the listener refused, by the first
 * field that failed, all and ours, and how many of ours carried a short tmpID. `minted` is the number
 * of sends that got a short tmpID in the window, and `fallbacks` the number that used the long
 * envelope because no short one could be kept. At most one summary per window, written only when it
 * holds a send (either count), one of our frames, or a refused frame that may have been ours. Counts
 * only: never ids or text. Temporary: the runbook's "Own-frame diagnostic" section says when to
 * remove it.
 */
export class RcsOwnFrameDiagnostics {
    readonly #now: () => number;
    readonly #windowMs: number;
    readonly #countMax: number;
    readonly #mintedSinceStart: () => number;
    readonly #fallbacksSinceStart: () => number;
    #windowStart: number;
    #mintedAtWindowStart: number;
    #fallbacksAtWindowStart: number;
    #sources: Record<RcsOwnFrameSource, SourceCounts>;
    #refused = new Map<RcsLiveFrameRefusal, RefusalCounts>();
    #refusedTotal = 0;
    #refusedFromMe = 0;
    #refusedFromMeShort = 0;
    #refusedOwnershipUnknown = 0;

    constructor(options: RcsOwnFrameDiagnosticsOptions = {}) {
        this.#now = options.now ?? Date.now;
        this.#windowMs = options.windowMs ?? RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS;
        this.#countMax = options.countMax ?? DEFAULT_COUNT_MAX;
        this.#mintedSinceStart = options.mintedSinceStart ?? (() => 0);
        this.#fallbacksSinceStart = options.fallbacksSinceStart ?? (() => 0);
        this.#windowStart = this.#now();
        this.#mintedAtWindowStart = counterReading(this.#mintedSinceStart);
        this.#fallbacksAtWindowStart = counterReading(this.#fallbacksSinceStart);
        this.#sources = { live: emptySourceCounts(), sweep: emptySourceCounts(), backfill: emptySourceCounts() };
    }

    /**
     * Written once when the listener starts. While the RCS stream is connected, a missing summary
     * means nothing was counted; after a gap in the stream, the next summary covers the whole gap.
     */
    armedLine(): string {
        return `rcs-diagnostic: own message frames armed; window=${Math.floor(this.#windowMs / 60_000)}m`;
    }

    recordOwnFrame(source: RcsOwnFrameSource, sample: { shape: RcsTmpIdShape; isOld: boolean; linked: boolean }): void {
        const counts = this.#sources[source];
        counts.frames = this.#bump(counts.frames);
        counts.shapes[sample.shape] = this.#bump(counts.shapes[sample.shape]);
        if (sample.isOld) counts.replays = this.#bump(counts.replays);
        if (sample.linked) counts.linked = this.#bump(counts.linked);
    }

    /**
     * Count a refused live frame; ours when the caller passes true for senderIsMe (its IsMe flag or
     * an outgoing status). Its tmpID is only checked for shape.
     */
    recordRefusedLiveFrame(reason: RcsLiveFrameRefusal, frame: { senderIsMe: unknown; tmpID: unknown }): void {
        const fromMe = frame.senderIsMe === true;
        this.#refusedTotal = this.#bump(this.#refusedTotal);
        if (fromMe) this.#refusedFromMe = this.#bump(this.#refusedFromMe);
        if (fromMe && isRcsShortTmpId(frame.tmpID)) this.#refusedFromMeShort = this.#bump(this.#refusedFromMeShort);
        if (OWNERSHIP_UNKNOWN.has(reason)) this.#refusedOwnershipUnknown = this.#bump(this.#refusedOwnershipUnknown);
        const counts = this.#refused.get(reason) ?? { all: 0, fromMe: 0 };
        counts.all = this.#bump(counts.all);
        if (fromMe) counts.fromMe = this.#bump(counts.fromMe);
        this.#refused.set(reason, counts);
    }

    /**
     * The summary once a window has passed, after which counting starts again. Undefined before then,
     * or when the window holds nothing worth writing. A clock set back to before the window's start
     * drops the counts and starts a new window; a smaller set-back makes the current window run
     * longer than its `window=` says.
     */
    takeSummary(): string | undefined {
        const now = this.#now();
        if (now < this.#windowStart) {
            this.#reset(now);
            return undefined;
        }
        const elapsed = now - this.#windowStart;
        if (elapsed < this.#windowMs) return undefined;
        const minted = this.#windowCount(this.#mintedSinceStart, this.#mintedAtWindowStart);
        const fallbacks = this.#windowCount(this.#fallbacksSinceStart, this.#fallbacksAtWindowStart);
        const worthWriting =
            minted > 0 ||
            fallbacks > 0 ||
            SOURCES.some(source => this.#sources[source].frames > 0) ||
            this.#refusedFromMe > 0 ||
            this.#refusedOwnershipUnknown > 0;
        const summary = worthWriting ? this.#format(elapsed, minted, fallbacks) : undefined;
        this.#reset(now);
        return summary;
    }

    #format(elapsedMs: number, minted: number, fallbacks: number): string {
        const sections = SOURCES.map(source => {
            const counts = this.#sources[source];
            if (counts.frames === 0) return `${source}=0`;
            const shapes = SHAPES.map(shape => `${shape}=${counts.shapes[shape]}`).join(" ");
            return `${source}=${counts.frames} ${shapes} replays=${counts.replays} linked=${counts.linked}`;
        });
        const reasons = RCS_LIVE_FRAME_REFUSALS.flatMap(reason => {
            const counts = this.#refused.get(reason);
            return counts ? [`${reason}=${counts.all}/${counts.fromMe}`] : [];
        });
        const refused =
            this.#refusedTotal === 0
                ? "refused=0"
                : [
                      `refused=${this.#refusedTotal}`,
                      `fromMe=${this.#refusedFromMe}`,
                      `fromMeShort=${this.#refusedFromMeShort}`,
                      ...reasons
                  ].join(" ");
        return [
            "rcs-diagnostic: own message frames",
            `window=${Math.floor(elapsedMs / 60_000)}m`,
            `minted=${minted}`,
            `fallbacks=${fallbacks}`,
            ...sections,
            refused
        ].join("; ");
    }

    #reset(now: number): void {
        this.#windowStart = now;
        this.#mintedAtWindowStart = counterReading(this.#mintedSinceStart);
        this.#fallbacksAtWindowStart = counterReading(this.#fallbacksSinceStart);
        this.#sources = { live: emptySourceCounts(), sweep: emptySourceCounts(), backfill: emptySourceCounts() };
        this.#refused = new Map();
        this.#refusedTotal = 0;
        this.#refusedFromMe = 0;
        this.#refusedFromMeShort = 0;
        this.#refusedOwnershipUnknown = 0;
    }

    /** How far a send counter moved since the window started, capped like every count. */
    #windowCount(read: () => number, atWindowStart: number): number {
        return Math.min(Math.max(counterReading(read) - atWindowStart, 0), this.#countMax);
    }

    #bump(value: number): number {
        return Math.min(value + 1, this.#countMax);
    }
}

/** A send counter's reading. A throw or an invalid value reads as 0, so the diagnostic never fails. */
function counterReading(read: () => number): number {
    try {
        const value = read();
        return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch {
        return 0;
    }
}

/** The read-only cache reads the diagnostic needs. */
export interface RcsOwnFrameCacheReads {
    resolveOutboundTmpId(
        tmpId: string | undefined,
        conversationId: string,
        frameProviderEpoch?: string
    ): string | undefined;
    wasOutboundTmpIdMinted(tmpId: string): boolean;
    getOutboundAttempt(messageId: string, phoneId: string | undefined): RcsAttemptCorrelation | undefined;
}

/**
 * The shape of one of our frames' tmpID. `resolved` is the lookup the caller already made, so the
 * live path does not look the id up twice; without it the lookup happens here.
 */
export function ownFrameTmpIdShape(
    cache: RcsOwnFrameCacheReads,
    frame: { conversationID: string; tmpID?: string },
    providerEpoch: string,
    resolved?: { wire: string | undefined }
): RcsTmpIdShape {
    const wire = resolved
        ? resolved.wire
        : cache.resolveOutboundTmpId(frame.tmpID, frame.conversationID, providerEpoch);
    return rcsTmpIdShape(
        frame.tmpID,
        wire,
        () => typeof frame.tmpID === "string" && cache.wasOutboundTmpIdMinted(frame.tmpID)
    );
}

/**
 * Count one stored frame of our own message: its tmpID shape (worked out here unless given), whether
 * it is a history replay, and whether the exact attempt the app receives is stored. Never throws, so
 * diagnostics cannot affect ingestion. A failed attempt read leaves the frame uncounted; the tmpID
 * reads are fail-soft, so a failed one counts the frame as short-minted-unmatched or short-foreign.
 */
export function recordStoredOwnFrame(
    diagnostics: RcsOwnFrameDiagnostics | undefined,
    source: RcsOwnFrameSource,
    cache: RcsOwnFrameCacheReads,
    frame: { messageID: string; conversationID: string; tmpID?: string; phoneID?: string; isOld?: boolean },
    providerEpoch: string,
    shape?: RcsTmpIdShape
): void {
    if (!diagnostics) return;
    try {
        const linked =
            exactRcsAttemptCorrelation(cache.getOutboundAttempt(frame.messageID, frame.phoneID)) !== undefined;
        diagnostics.recordOwnFrame(source, {
            shape: shape ?? ownFrameTmpIdShape(cache, frame, providerEpoch),
            isOld: frame.isOld === true,
            linked
        });
    } catch {
        // Diagnostics only: a failed attempt read leaves this frame uncounted.
    }
}

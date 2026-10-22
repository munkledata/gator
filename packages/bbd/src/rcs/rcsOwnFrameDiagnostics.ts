import { isRcsShortTmpId, parseRcsAttemptCorrelation } from "./rcsAttemptCorrelation";
import type { RcsMessageRefusal } from "./rcsMessageClassification";

/** Where the server got a frame for one of our own messages. */
export type RcsOwnFrameSource = "live" | "sweep" | "backfill";

/** What a frame's tmpID looked like. The id itself is never kept. */
export type RcsTmpIdShape = "none" | "short-resolved" | "short-unknown" | "envelope" | "other";

/** Why the listener refused a live message frame: the first field that failed, or the identity gate. */
export type RcsLiveFrameRefusal = RcsMessageRefusal | "reactions" | "identity";

/** How often the summary may be written. */
export const RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS = 60 * 60_000;

const DEFAULT_COUNT_MAX = 1_000_000;
const SHAPES: readonly RcsTmpIdShape[] = ["none", "short-resolved", "short-unknown", "envelope", "other"];
const SOURCES: readonly RcsOwnFrameSource[] = ["live", "sweep", "backfill"];
const REFUSALS: readonly RcsLiveFrameRefusal[] = [
    "reactions",
    "record",
    "messageID",
    "conversationID",
    "providerEpoch",
    "sender",
    "senderIsMe",
    "text",
    "timestampMs",
    "type",
    "status",
    "statusRaw",
    "tmpID",
    "phoneID",
    "isOld",
    "attachments",
    "attachment",
    "error",
    "identity"
];

/**
 * A fixed label for the shape of an outbound frame's tmpID: a short id this server minted
 * (`short-resolved`), another short id such as one Google or the phone minted (`short-unknown`), the
 * long envelope, anything else, or none.
 */
export function rcsTmpIdShape(tmpId: unknown, resolved: string | undefined): RcsTmpIdShape {
    if (typeof tmpId !== "string" || tmpId.length === 0) return "none";
    if (isRcsShortTmpId(tmpId)) return resolved === undefined ? "short-unknown" : "short-resolved";
    return parseRcsAttemptCorrelation(tmpId)?.attemptGuid !== undefined ? "envelope" : "other";
}

interface SourceCounts {
    frames: number;
    shapes: Record<RcsTmpIdShape, number>;
    phoneId: number;
    linked: number;
}

function emptySourceCounts(): SourceCounts {
    return {
        frames: 0,
        shapes: { none: 0, "short-resolved": 0, "short-unknown": 0, envelope: 0, other: 0 },
        phoneId: 0,
        linked: 0
    };
}

/**
 * Counts the frames for our own RCS messages so a production log, which keeps only warnings and
 * errors, shows why a send's attempt is or is not linked to its server copy. Per source it counts the
 * tmpID shape, whether a phone id came with the frame, and whether the exact attempt is stored after
 * the frame; it also counts live message frames the listener refused, by the first field that
 * failed. At most one summary per window, and none for a quiet window. Counts only: never ids or text.
 */
export class RcsOwnFrameDiagnostics {
    readonly #now: () => number;
    readonly #windowMs: number;
    readonly #countMax: number;
    #windowStart: number;
    #sources: Record<RcsOwnFrameSource, SourceCounts>;
    #refused = new Map<RcsLiveFrameRefusal, number>();
    #refusedTotal = 0;
    #refusedFromMe = 0;

    constructor(options: { now?: () => number; windowMs?: number; countMax?: number } = {}) {
        this.#now = options.now ?? Date.now;
        this.#windowMs = options.windowMs ?? RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS;
        this.#countMax = options.countMax ?? DEFAULT_COUNT_MAX;
        this.#windowStart = this.#now();
        this.#sources = { live: emptySourceCounts(), sweep: emptySourceCounts(), backfill: emptySourceCounts() };
    }

    recordOwnFrame(
        source: RcsOwnFrameSource,
        sample: { shape: RcsTmpIdShape; phoneId: boolean; linked: boolean }
    ): void {
        const counts = this.#sources[source];
        counts.frames = this.#bump(counts.frames);
        counts.shapes[sample.shape] = this.#bump(counts.shapes[sample.shape]);
        if (sample.phoneId) counts.phoneId = this.#bump(counts.phoneId);
        if (sample.linked) counts.linked = this.#bump(counts.linked);
    }

    recordRefusedLiveFrame(reason: RcsLiveFrameRefusal, fromMe: boolean): void {
        this.#refusedTotal = this.#bump(this.#refusedTotal);
        if (fromMe) this.#refusedFromMe = this.#bump(this.#refusedFromMe);
        this.#refused.set(reason, this.#bump(this.#refused.get(reason) ?? 0));
    }

    /**
     * The summary once a window has passed and something was counted, after which counting starts
     * again. Undefined before then, or for a quiet window. A clock set back starts a new window.
     */
    takeSummary(): string | undefined {
        const now = this.#now();
        if (now < this.#windowStart) {
            this.#windowStart = now;
            return undefined;
        }
        const elapsed = now - this.#windowStart;
        if (elapsed < this.#windowMs) return undefined;
        const counted = SOURCES.some(source => this.#sources[source].frames > 0) || this.#refusedTotal > 0;
        const summary = counted ? this.#format(elapsed) : undefined;
        this.#reset(now);
        return summary;
    }

    #format(elapsedMs: number): string {
        const sections = SOURCES.map(source => {
            const counts = this.#sources[source];
            if (counts.frames === 0) return `${source}=0`;
            const shapes = SHAPES.map(shape => `${shape}=${counts.shapes[shape]}`).join(" ");
            return `${source}=${counts.frames} ${shapes} phoneID=${counts.phoneId} linked=${counts.linked}`;
        });
        const reasons = REFUSALS.filter(reason => (this.#refused.get(reason) ?? 0) > 0).map(
            reason => `${reason}=${this.#refused.get(reason)}`
        );
        const refused =
            this.#refusedTotal === 0
                ? "refused=0"
                : [`refused=${this.#refusedTotal}`, `fromMe=${this.#refusedFromMe}`, ...reasons].join(" ");
        return [
            "rcs-diagnostic: own message frames",
            `window=${Math.floor(elapsedMs / 60_000)}m`,
            ...sections,
            refused
        ].join("; ");
    }

    #reset(now: number): void {
        this.#windowStart = now;
        this.#sources = { live: emptySourceCounts(), sweep: emptySourceCounts(), backfill: emptySourceCounts() };
        this.#refused = new Map();
        this.#refusedTotal = 0;
        this.#refusedFromMe = 0;
    }

    #bump(value: number): number {
        return Math.min(value + 1, this.#countMax);
    }
}

/** The two read-only cache reads {@link recordStoredOwnFrame} needs. */
export interface RcsOwnFrameCacheReads {
    resolveOutboundTmpId(
        tmpId: string | undefined,
        conversationId: string,
        frameProviderEpoch?: string
    ): string | undefined;
    getOutboundAttempt(messageId: string, phoneId: string | undefined): unknown;
}

/**
 * Count one stored frame of our own message: its tmpID shape, whether a phone id came with it, and
 * whether its exact attempt is now stored. Never throws, so diagnostics cannot affect ingestion.
 */
export function recordStoredOwnFrame(
    diagnostics: RcsOwnFrameDiagnostics | undefined,
    source: RcsOwnFrameSource,
    cache: RcsOwnFrameCacheReads,
    frame: { messageID: string; conversationID: string; tmpID?: string; phoneID?: string },
    providerEpoch: string
): void {
    if (!diagnostics) return;
    try {
        const resolved = cache.resolveOutboundTmpId(frame.tmpID, frame.conversationID, providerEpoch);
        const phoneId = typeof frame.phoneID === "string" && frame.phoneID.length > 0;
        const linked = phoneId && cache.getOutboundAttempt(frame.messageID, frame.phoneID) !== undefined;
        diagnostics.recordOwnFrame(source, { shape: rcsTmpIdShape(frame.tmpID, resolved), phoneId, linked });
    } catch {
        // Diagnostics only: a failed read leaves this frame uncounted.
    }
}

import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { RcsCacheStore } from "./RcsCacheStore";
import type { RcsSidecarConversation, RcsSidecarMessage, RcsMessagesPage } from "./rcsTypes";
import {
    needsSweep,
    orderSweepQueue,
    pageMeetsWatermark,
    numericId,
    backoffMs,
    COOLDOWN_AFTER_ATTEMPTS,
    MAX_SWEEPS_PER_TICK,
    SWEEP_PAGE_SIZE,
    SWEEP_MAX_PAGES,
    SWEEP_MAX_MESSAGES,
    type SweepReason
} from "./rcsGap";

/** The narrow sidecar surface the reconciler needs (fakeable in tests). */
export interface RcsReconcilerSource {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
}

export interface RcsReconcilerDeps {
    source: RcsReconcilerSource;
    cache: RcsCacheStore;
    logger: Logger;
    /** Master gate — `rcsEnabled`. Read fresh each tick. */
    enabled: () => boolean;
    /** THE PHASE-3 FLAG — `rcsReconcileEnabled`, default FALSE. Read fresh each tick. */
    reconcileEnabled: () => boolean;
    /** Minutes between conversation-list discoveries. Default 5. */
    discoveryMinutes?: () => number;
    /** Fan a recovered message out to socket + webhook. No push — see the sweep doc. */
    onRecovered?: (msg: RcsSidecarMessage, isNew: boolean) => void;
    /** Eager media capture for a recovered attachment, while Google still serves the bytes. */
    prefetchMedia?: (mediaID: string) => void;
    fetchImpl?: typeof fetch;
    /** Tick cadence. Default 60s; tests drive `tick()` directly instead. */
    tickMs?: number;
    /** Injectable clock so tests need no real time. */
    now?: () => number;
    /** Per-request hard timeout. Default 35s — just past the sidecar's own 30s rpcTimeout. */
    requestTimeoutMs?: number;
}

const DEFAULT_TICK_MS = 60_000;
const DEFAULT_DISCOVERY_MINUTES = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;
const DISCOVERY_COUNT = 100;
/** Once a day the discovery pass also reads ARCHIVE, which is otherwise invisible entirely. */
const ARCHIVE_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * The forward reconciler: the thing that periodically asks the phone "what do you have that I
 * don't?" instead of trusting a connection to have been open at the right instant.
 *
 * WHY IT EXISTS. Every layer below this one is push-only. A message reaches the database only if
 * the `/events` stream happened to be connected when Google pushed it, and nothing ever went back
 * to check. Five separate mechanisms could drop a message — a reconnect gap, a full 256-slot
 * subscriber buffer, a boot race, a libgm decrypt failure, or the four-day outage this whole
 * effort came out of — and not one of them could answer the question "what did I miss?".
 *
 * WHAT IT WILL NOT DO. It never deletes, never lowers a watermark, never advances a watermark on
 * an unproven sweep, and has no terminal state for any conversation. The bug being undone is
 * `setCursor(convId, null, true)` — a statement about the past ("we finished walking backward")
 * that became a permanent decision about the future ("never look here again"), which is why all
 * 31 prod cursor rows are skipped today. Every give-up in this file is a backoff with an expiry.
 *
 * SHIPS DEFAULT OFF behind `rcsReconcileEnabled`, so it can be enabled and disabled on prod by a
 * config flag with no redeploy and no restart of anything else.
 */
export class RcsReconciler implements Service {
    readonly name = "rcs-reconciler";

    readonly #deps: RcsReconcilerDeps;
    readonly #fetch: typeof fetch;
    readonly #now: () => number;
    readonly #tickMs: number;
    readonly #timeoutMs: number;

    #timer: NodeJS.Timeout | null = null;
    #stopped = false;
    /**
     * The in-process sweep lock. One process, one synchronous better-sqlite3 handle, so a boolean
     * is genuinely enough — but ONLY because every await it guards is bounded (see #json). The
     * lease/claim machinery in the original design was cut for exactly this reason.
     */
    #sweeping = false;
    #lastDiscoveryAt = 0;
    #lastArchiveAt = 0;
    #knownPhoneId = "";
    /**
     * Set by a `PUSH_THROTTLE_STARTED` alert and cleared by `_ENDED`. Google is telling us it is
     * rate-limiting; continuing to page would make that worse and can get the session throttled
     * harder. A hard stop, not a backoff.
     */
    #throttled = false;
    /** Set by a BROWSER_ACTIVE / MOBILE_DATABASE_SYNC_COMPLETE alert — discover early, once. */
    #discoveryHint = false;
    /** True while a sweep is running, so the listener can suppress phone-replayed deletes. */
    get sweeping(): boolean {
        return this.#sweeping;
    }

    constructor(deps: RcsReconcilerDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
        this.#now = deps.now ?? Date.now;
        this.#tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
        this.#timeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    }

    start(): void {
        if (this.#timer) return;
        this.#stopped = false;
        this.#timer = setInterval(() => {
            void this.tick();
        }, this.#tickMs);
        // Never hold the process open for a background sweep.
        this.#timer.unref?.();
    }

    stop(): void {
        this.#stopped = true;
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
    }

    /** A sidecar alert asked us to look sooner (browser woke, phone finished a DB sync). */
    hintDiscovery(): void {
        this.#discoveryHint = true;
    }

    /** Google is throttling; stop paging entirely until it says otherwise. */
    setThrottled(on: boolean): void {
        if (this.#throttled !== on) {
            this.#deps.logger.info(`rcs-reconcile: push throttle ${on ? "STARTED — pausing sweeps" : "ENDED — resuming"}`);
        }
        this.#throttled = on;
    }

    /**
     * One reconcile pass. Public so tests drive it directly rather than waiting on a timer.
     * NEVER throws — a reconciler that can crash its own timer is worse than one that skips.
     */
    async tick(): Promise<void> {
        if (this.#stopped) return;
        if (!this.#deps.enabled() || !this.#deps.reconcileEnabled()) return;
        if (!this.#deps.source.isRunning()) return;
        if (this.#throttled) return;
        if (this.#sweeping) return; // a previous tick is still working; never overlap

        this.#sweeping = true;
        try {
            await this.#runPass();
        } catch (e) {
            this.#deps.logger.warn(`rcs-reconcile: pass failed: ${(e as Error)?.message ?? e}`);
        } finally {
            this.#sweeping = false;
        }
    }

    async #runPass(): Promise<void> {
        const now = this.#now();

        // 1. IDENTITY. A different phone means a different message-id space entirely; comparing
        //    watermarks across a re-pair would suppress sweeps for conversations we hold nothing
        //    for. Reset rather than reason about incomparable numbers.
        const status = await this.#json<{ phoneID?: string }>("/status");
        const phoneId = typeof status?.phoneID === "string" ? status.phoneID : "";
        if (phoneId && this.#knownPhoneId && phoneId !== this.#knownPhoneId) {
            this.#deps.logger.warn(
                `rcs-reconcile: phone identity changed (${this.#knownPhoneId} -> ${phoneId}) — resetting every watermark`
            );
            this.#deps.cache.resetWatermarksForPhone(phoneId);
        }
        if (phoneId) this.#knownPhoneId = phoneId;

        // 2. DISCOVER, on its own slower cadence (or immediately on a hint).
        const discoveryEveryMs = (this.#deps.discoveryMinutes?.() ?? DEFAULT_DISCOVERY_MINUTES) * 60_000;
        const convs: RcsSidecarConversation[] = [];
        if (this.#discoveryHint || now - this.#lastDiscoveryAt >= discoveryEveryMs) {
            this.#discoveryHint = false;
            this.#lastDiscoveryAt = now;
            convs.push(...(await this.#discover("inbox", phoneId)));
            // ARCHIVE is invisible to everything else in the system. Once a day is enough to stop
            // an archived-then-active thread being permanently unreachable.
            if (now - this.#lastArchiveAt >= ARCHIVE_SWEEP_INTERVAL_MS) {
                this.#lastArchiveAt = now;
                convs.push(...(await this.#discover("archive", phoneId)));
            }
        } else {
            // Between discoveries we still sweep, using what discovery last recorded — otherwise
            // the deep-sweep backstop would only ever fire on a discovery tick.
            for (const st of this.#deps.cache.listSyncStates()) {
                convs.push({
                    conversationID: st.convId,
                    type: "RCS",
                    name: "",
                    participants: [],
                    isGroup: false,
                    lastMessageSnippet: "",
                    lastMessageTimestampMs: st.convTsMs,
                    unread: false,
                    latestMessageID: st.convLatestId
                });
            }
        }

        // 3-5. GATE + ORDER + CAP.
        const candidates: { conv: RcsSidecarConversation; decision: ReturnType<typeof needsSweep> }[] = [];
        let degraded = 0;
        for (const conv of convs) {
            const state = this.#deps.cache.getSyncState(conv.conversationID);
            if (state?.outcome === "cooldown" && now < state.nextAttemptAt) continue;
            const decision = needsSweep(conv, state, now);
            if (!decision.sweep) continue;
            if (decision.reason === "timestamp-ahead") degraded += 1;
            candidates.push({ conv, decision });
        }
        if (degraded > 0) {
            // Visible on purpose: a bridge permanently in this branch is not sending
            // latestMessageID and the gap gate is weaker than the design assumes.
            this.#deps.logger.warn(
                `rcs-reconcile: gap gate fell back to timestamp for ${degraded} conversation(s) — latestMessageID missing`
            );
        }
        if (candidates.length === 0) return;

        const queue = orderSweepQueue(candidates).slice(0, MAX_SWEEPS_PER_TICK);
        if (candidates.length > queue.length) {
            // No silent caps.
            this.#deps.logger.info(
                `rcs-reconcile: ${candidates.length} conversation(s) need a sweep; taking ${queue.length} this tick`
            );
        }

        let recoveredTotal = 0;
        for (const item of queue) {
            if (this.#stopped || this.#throttled) break;
            recoveredTotal += await this.#sweepOne(item.conv.conversationID, item.decision.deep, item.decision.reason);
        }
        if (recoveredTotal > 0) {
            this.#deps.logger.info(`rcs-reconcile: recovered ${recoveredTotal} message(s) this pass`);
        }
    }

    /** Read one folder's conversation list and record what the phone claims for each. */
    async #discover(folder: "inbox" | "archive", phoneId: string): Promise<RcsSidecarConversation[]> {
        const rows = await this.#json<RcsSidecarConversation[]>(
            `/conversations?count=${DISCOVERY_COUNT}&folder=${folder}`
        );
        if (!Array.isArray(rows)) return [];
        for (const conv of rows) {
            if (!conv?.conversationID) continue;
            try {
                this.#deps.cache.upsertConversation(conv);
                this.#deps.cache.recordProbe(
                    conv.conversationID,
                    conv.latestMessageID ?? "",
                    conv.lastMessageTimestampMs ?? 0,
                    phoneId
                );
            } catch (e) {
                this.#deps.logger.debug(`rcs-reconcile: probe write failed for ${conv.conversationID}: ${(e as Error)?.message ?? e}`);
            }
        }
        this.#deps.logger.debug(`rcs-reconcile: discovered ${rows.length} ${folder} conversation(s)`);
        return rows;
    }

    /**
     * Sweep ONE conversation: page `/conversations/{id}/messages` from the newest backwards until
     * we read back into ground we already hold.
     *
     * A nil cursor means "the newest N" — that is the only forward primitive the protocol offers,
     * so a forward sweep is necessarily a backward walk from the head. Returns how many messages
     * were newly stored.
     */
    async #sweepOne(convId: string, deep: boolean, reason: SweepReason | undefined): Promise<number> {
        const state = this.#deps.cache.getSyncState(convId);
        // A deep sweep ignores the watermark by definition — that is the only way to cross an
        // interior hole, which prod demonstrably has.
        const hw = deep ? 0 : (state?.hwMsgId ?? 0);
        const startedAt = this.#now();

        let cursor: string | undefined;
        let pages = 0;
        let seenMessages = 0;
        let recovered = 0;
        let newMax = state?.hwMsgId ?? 0;
        let outcome: "clean" | "capped" | "error" = "capped";
        let error: string | null = null;

        try {
            for (;;) {
                if (this.#stopped || this.#throttled) {
                    outcome = "capped";
                    break;
                }
                if (pages >= SWEEP_MAX_PAGES || seenMessages >= SWEEP_MAX_MESSAGES) {
                    outcome = "capped";
                    break;
                }

                const qs = new URLSearchParams({ count: String(SWEEP_PAGE_SIZE) });
                if (cursor) qs.set("cursor", cursor);
                const page = await this.#json<RcsMessagesPage>(
                    `/conversations/${encodeURIComponent(convId)}/messages?${qs.toString()}`
                );
                const messages = Array.isArray(page?.messages) ? page.messages : [];
                pages += 1;
                seenMessages += messages.length;

                let insertedThisPage = 0;
                for (const m of messages) {
                    if (!m?.messageID) continue;
                    const stored = this.#ingest(m);
                    if (stored.isNew) {
                        insertedThisPage += 1;
                        recovered += 1;
                    }
                    newMax = Math.max(newMax, numericId(m.messageID));
                }

                if (pageMeetsWatermark(messages, hw, insertedThisPage)) {
                    outcome = "clean";
                    break;
                }
                cursor = page?.cursor;
                if (!cursor || messages.length === 0) {
                    // End of the phone's history for this conversation — a legitimate, complete
                    // walk, deliberately NOT conflated with "we caught up to the watermark".
                    outcome = "clean";
                    break;
                }
            }
        } catch (e) {
            outcome = "error";
            error = (e as Error)?.message ?? String(e);
        }

        const now = this.#now();
        if (outcome === "error") {
            const attempts = (state?.attempts ?? 0) + 1;
            const cooling = attempts >= COOLDOWN_AFTER_ATTEMPTS;
            this.#deps.cache.recordSweep(convId, {
                outcome: cooling ? "cooldown" : "error",
                now,
                attempts,
                nextAttemptAt: now + backoffMs(attempts),
                error
            });
            this.#deps.logger.warn(
                `rcs-reconcile: sweep of ${convId} failed (attempt ${attempts}${cooling ? ", entering cooldown" : ""}): ${error}`
            );
            return recovered;
        }

        this.#deps.cache.recordSweep(convId, {
            outcome,
            newMax,
            deep,
            now,
            attempts: 0,
            nextAttemptAt: 0,
            error: null
        });

        if (outcome === "capped") {
            // Loud on purpose: at prod's ~35 messages/day this should be unreachable for any
            // realistic outage. If it repeats, the design needs the resume cursor that was cut.
            this.#deps.logger.warn(
                `rcs-reconcile: sweep of ${convId} CAPPED at ${pages} pages / ${seenMessages} messages — ` +
                    `more history remains; watermark deliberately NOT advanced`
            );
        } else if (recovered > 0 || deep) {
            this.#deps.logger.info(
                `rcs-reconcile: swept ${convId} reason=${reason ?? "?"} pages=${pages} stored=${recovered} ` +
                    `outcome=${outcome} deep=${deep ? 1 : 0} in ${now - startedAt}ms`
            );
        }
        return recovered;
    }

    /** Store one swept message + its reactions, fan it out, and journal it. Never throws. */
    #ingest(m: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        // NEVER RESURRECT A DELETED MESSAGE. libgm's MESSAGE_DELETED (status 300) falls into
        // shortStatus's `>= 100 -> "received"` bucket, so a tombstone reaches us looking like an
        // ordinary received message whose text is usually empty. On the live path that is
        // harmless — we already have the row. On the SWEEP path it is not: the phone re-emits
        // tombstones during a resync, and inserting one we never had would materialise a blank
        // bubble in a conversation as the visible result of a "recovery".
        if (m.statusRaw === "MESSAGE_DELETED") return { isNew: false, changed: false };
        try {
            const res = this.#deps.cache.upsertMessageFromSweep(m);
            // Only replace reactions when the incoming snapshot is non-empty: an empty list is
            // indistinguishable from "no data" on this path, and wiping a live snapshot would be
            // a regression caused by the recovery itself.
            if (m.reactions && m.reactions.length > 0) {
                this.#deps.cache.replaceReactions(m.messageID, m.reactions);
            }
            if (res.isNew || res.changed) {
                this.#deps.cache.bumpIngestSeq(m.messageID);
                this.#deps.onRecovered?.(m, res.isNew);
            }
            // DELIBERATELY NO advanceWatermark HERE. The live path calls it per message because a
            // live arrival really does mean "we are at the head". A sweep does not: advancing per
            // message would raise the watermark from inside a walk that may still end `capped` or
            // `error`, silently defeating recordSweep's guarantee that only a sweep which PROVED
            // contiguity may move it. The sweep's watermark moves in exactly one place — the
            // recordSweep call in #sweepOne, on a clean outcome.
            for (const att of m.attachments ?? []) {
                if (att.mediaID && att.decryptionKey) this.#deps.prefetchMedia?.(att.mediaID);
            }
            return res;
        } catch (e) {
            this.#deps.logger.debug(`rcs-reconcile: ingest failed for ${m.messageID}: ${(e as Error)?.message ?? e}`);
            return { isNew: false, changed: false };
        }
    }

    /**
     * One bearer-authed GET, ALWAYS bounded. 35s is just past the sidecar's own 30s `rpcTimeout`,
     * so in the normal case Go times the libgm call out first and returns the specific error
     * rather than us aborting a request that was about to explain itself.
     *
     * The body read is inside the try because the signal aborts the response stream too.
     */
    async #json<T>(path: string): Promise<T | null> {
        const url = `${this.#deps.source.baseUrl()}${path}`;
        try {
            const res = await this.#fetch(url, {
                headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
                signal: AbortSignal.timeout(this.#timeoutMs)
            });
            if (!res.ok) throw new Error(`sidecar responded ${res.status} for ${path}`);
            return (await res.json()) as T;
        } catch (e) {
            const name = (e as { name?: unknown } | null)?.name;
            if (name === "TimeoutError" || name === "AbortError") {
                throw new Error(`sidecar ${path} timed out after ${this.#timeoutMs}ms`);
            }
            throw e;
        }
    }
}

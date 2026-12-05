import type { Operation } from "../api/Operation";
import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import { createRcsControlPlane, type RcsRefreshOutcome, type RcsSidecarHandle } from "../api/operations/rcsOperations";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import { OsascriptRunner } from "../messaging/OsascriptRunner";
import { reportSkippedClearTables, type RcsCacheStore } from "./RcsCacheStore";
import { RcsListener, type RcsEventSource, type RcsFanoutSinks, type RcsListenerDeps } from "./RcsListener";
import type { RcsMediaCache } from "./RcsMediaCache";
import type { RcsPhoneEpochGate } from "./RcsPhoneEpochGate";
import { RcsReconciler, type RcsReconcilerSource } from "./RcsReconciler";
import type { RcsSidecarStatus } from "./RcsSidecarService";
import { readFirefoxGoogleCookies, sweepOrphanedFirefoxCookieSnapshots } from "./firefoxCookies";

export interface RcsControlRuntimeOptions {
    sidecar: RcsSidecarHandle &
        RcsEventSource &
        RcsReconcilerSource & {
            onRequestAuthorityInvalidated(listener: () => void): () => void;
            onStatusObserved(listener: (status: RcsSidecarStatus) => void): () => void;
        };
    enabled: () => boolean;
    configEvents: Pick<EventBus<ConfigEvents>, "on">;
    cache: RcsCacheStore;
    phoneEpochGate: RcsPhoneEpochGate;
    media: Pick<RcsMediaCache, "prefetch" | "revoke" | "clear">;
    fanout: RcsFanoutSinks;
    notifyBridgeDown: NonNullable<RcsListenerDeps["notifyBridgeDown"]>;
    reconcileEnabled: () => boolean;
    discoveryMinutes: () => number;
    /** Told after every inbox listing whether it worked; raises the dashboard's RCS sync alert. */
    reportSync?: (ok: boolean) => void;
    privateTemporaryDirectory: string;
    logger: Logger;
}

export interface RcsControlRuntime {
    operations: Operation[];
    services: {
        identityBootstrap: Service;
        listener: Service;
        reconciler: Service;
        controlPlane: Service;
        scheduledRefresh: Service;
    };
}

/** The first scheduled Firefox cookie refresh runs this long after the daemon starts. */
export const SCHEDULED_REFRESH_FIRST_DELAY_MS = 60_000;
/**
 * Then one every this long. Firefox renews Google's short-lived sign-in cookies about every 10
 * minutes, so a 15-minute cadence let Gator's copy go stale first (RCS runbook, "Automated refresh").
 */
export const SCHEDULED_REFRESH_INTERVAL_MS = 5 * 60_000;
/** After a refresh that found stale Firefox cookies, Firefox is nudged at most this often. */
export const FIREFOX_NUDGE_COOLDOWN_MS = 30 * 60_000;
/** Command-R to Firefox: the reload the retired refresh helper sent when Firefox's cookies looked stale. */
const FIREFOX_NUDGE_SCRIPT =
    'tell application "System Events" to tell process "Firefox" to keystroke "r" using command down';

/**
 * Send Command-R once, as the retired helper did, through the daemon's one osascript runner (pinned
 * path, minimal environment, 30-second timeout). macOS gives the keystroke to whichever app is in
 * front, so it reloads Firefox's tab only while Firefox is the front app, as it normally is on the
 * production Mac. True when osascript finished without an error. Never rejects: the nudge is best
 * effort.
 */
export async function nudgeFirefox(): Promise<boolean> {
    try {
        await new OsascriptRunner().run(FIREFOX_NUDGE_SCRIPT, []);
        return true;
    } catch {
        return false;
    }
}

export interface ScheduledFirefoxRefreshDeps {
    /** The control plane's Firefox refresh. Shares its queue with pairing, unpairing and the phone's request. */
    refresh(): Promise<RcsRefreshOutcome>;
    /** Live `rcsEnabled`. While RCS is off a due run is skipped and writes nothing. */
    enabled(): boolean;
    /** Ask Firefox to reload its tab ({@link nudgeFirefox}); true when that worked. */
    nudgeFirefox(): Promise<boolean>;
    logger: Logger;
}

/**
 * Copy Firefox's Google cookies to the RCS sidecar a minute after start and every 5 minutes after.
 * This replaces the com.gator.rcs-refresh LaunchAgent, which asked the daemon over a socket to do
 * exactly this. Each run writes one info line with its result word. bbd.log keeps info lines only
 * with `persistLogs`, which production leaves off, so a run that changes the result from working to
 * failing, or back, also writes one warning. A run that is due while the previous one is still going
 * is skipped.
 */
export function createScheduledFirefoxRefresh(deps: ScheduledFirefoxRefreshDeps): Service {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running: Promise<void> | null = null;
    // Nothing is known to be wrong at start, so a first run that fails warns and one that works stays quiet.
    let lastWorked = true;
    let lastNudgeAt: number | null = null;
    // A clock that moved backwards counts as "not recently", so it cannot hold the nudge back for long.
    const nudgedRecently = (now: number): boolean =>
        lastNudgeAt !== null && now >= lastNudgeAt && now - lastNudgeAt < FIREFOX_NUDGE_COOLDOWN_MS;

    const runOnce = async (): Promise<void> => {
        // Inside the guarded run, so a throwing config read cannot escape the timer callback.
        if (!deps.enabled()) return;
        let outcome: RcsRefreshOutcome;
        try {
            outcome = await deps.refresh();
        } catch {
            outcome = { result: "unavailable", stale: false };
        }
        const worked = outcome.result === "applied" || outcome.result === "staged";
        deps.logger.info(`rcs scheduled refresh; result=${outcome.result}`);
        if (worked !== lastWorked) {
            deps.logger.warn(`rcs scheduled refresh ${worked ? "recovered" : "failing"}; result=${outcome.result}`);
            lastWorked = worked;
        }
        // Stale means Firefox stopped renewing the cookies, usually because its Google tab is stuck.
        const now = Date.now();
        if (outcome.stale && !nudgedRecently(now)) {
            lastNudgeAt = now;
            const nudged = await deps.nudgeFirefox();
            deps.logger.warn(
                `rcs scheduled refresh found stale Firefox cookies; nudge=${nudged ? "applied" : "unavailable"}`
            );
        }
    };

    const tick = (): void => {
        timer = setTimeout(tick, SCHEDULED_REFRESH_INTERVAL_MS);
        timer.unref?.();
        if (running) return;
        running = runOnce()
            .catch(() => undefined)
            .finally(() => {
                running = null;
            });
    };

    return {
        name: "rcs-scheduled-refresh",
        start() {
            if (timer) return;
            timer = setTimeout(tick, SCHEDULED_REFRESH_FIRST_DELAY_MS);
            timer.unref?.();
        },
        async stop() {
            if (timer) clearTimeout(timer);
            timer = null;
            // A run that already began finishes inside the control plane's own deadline.
            await running;
        }
    };
}

/**
 * Compose the managed RCS control plane and its three independently supervised ingestion services.
 * The cache, media cache, and sidecar are borrowed; their lifecycle remains with the root.
 */
export function composeRcsControlRuntime(options: RcsControlRuntimeOptions): RcsControlRuntime {
    const closePhoneEpoch = (): void => {
        options.phoneEpochGate.close();
        options.media.revoke();
    };
    const clearPhoneEpochData = (phoneId: string, providerEpoch: string): void => {
        const mediaResult = options.media.clear();
        if (mediaResult.remaining.count !== 0 || mediaResult.remaining.size !== 0) {
            throw new Error("RCS decrypted-media cache is not empty after phone-epoch cleanup");
        }
        // A readable replacement marker is not enough to prove the pathname swap survived a
        // crash: directory fsync happens after rename. Any cleanup error keeps writers paused and
        // makes the reconciler repeat the complete scrub before opening this phone epoch.
        reportSkippedClearTables(
            options.logger,
            "new-pairing",
            options.cache.clearForProviderEpoch(phoneId, providerEpoch)
        );
    };

    // A crash between copying Firefox's cookie jar and deleting the copy leaves the whole jar on
    // disk. Nothing else knows the prefix, so sweep leftovers once per daemon start.
    const sweptCookieSnapshots = sweepOrphanedFirefoxCookieSnapshots(options.privateTemporaryDirectory);
    if (sweptCookieSnapshots > 0) {
        options.logger.info(`rcs: removed orphaned Firefox cookie snapshots; count=${sweptCookieSnapshots}`);
    }

    const listener = new RcsListener({
        source: options.sidecar,
        enabled: options.enabled,
        identityReady: () => options.phoneEpochGate.isReady(),
        acceptsIdentity: (phoneId, providerEpoch) => options.phoneEpochGate.acceptsIdentity(phoneId, providerEpoch),
        currentPhoneId: () => options.phoneEpochGate.currentPhoneId(),
        currentProviderEpoch: () => options.phoneEpochGate.currentProviderEpoch(),
        cache: options.cache,
        fanout: options.fanout,
        notifyBridgeDown: options.notifyBridgeDown,
        prefetchMedia: (messageId, mediaId, providerEpoch) => options.media.prefetch(messageId, mediaId, providerEpoch),
        logger: options.logger
    });

    // Assigned after the reconciler is constructed because each side's lifecycle callbacks need
    // the other. The callbacks cannot run until composition has finished the assignment.
    // eslint-disable-next-line prefer-const
    let controlPlane!: ReturnType<typeof createRcsControlPlane>;
    const reconciler = new RcsReconciler({
        source: options.sidecar,
        cache: options.cache,
        enabled: options.enabled,
        reconcileEnabled: options.reconcileEnabled,
        discoveryMinutes: options.discoveryMinutes,
        onInboxDiscovery: options.reportSync,
        phoneEpochGate: {
            close: closePhoneEpoch,
            open: (phoneId, providerEpoch) => options.phoneEpochGate.open(phoneId, providerEpoch)
        },
        // Sends need no resume here: each one carries the sidecar child generation it was issued
        // for, and the gateway admits RCS work only while the verified phone gate is open.
        onPhoneEpochReady: () => listener.phoneEpochReady(),
        resetPhoneEpoch: (phoneId, providerEpoch) =>
            controlPlane.tryRunMaintenance(async () => {
                // The phone gate is closed for the whole cleanup, so no send can be admitted, and an
                // admitted one fails its last readiness check. Only ingestion needs a drained pause.
                const listenerPaused = await listener.pauseIngestion().catch(() => false);
                if (!listenerPaused) {
                    // No destructive work began, so undo a half-completed pause. A later status
                    // tick can make a clean attempt without leaving healthy writers wedged.
                    await Promise.resolve()
                        .then(() => listener.resumeIngestion())
                        .catch(() => undefined);
                    throw new Error("Local RCS writers could not pause for phone-epoch cleanup");
                }

                options.cache.pauseConversationWrites();
                // Media goes first because clear() retires its fetch generation. If either erase
                // fails, keep every writer paused so old and new phone namespaces cannot mix.
                clearPhoneEpochData(phoneId, providerEpoch);

                let cacheResumed = true;
                try {
                    options.cache.resumeConversationWrites();
                } catch {
                    cacheResumed = false;
                }
                const listenerResumed = await Promise.resolve()
                    .then(() => listener.resumeIngestion())
                    .catch(() => false);
                if (!cacheResumed || !listenerResumed) {
                    throw new Error("Local RCS writers did not resume after phone-epoch cleanup");
                }
            }),
        onRecovered: (message, isNew) => listener.fanoutRecovered(message, isNew),
        onRecoveredReactions: message => listener.relayRecoveredReactions(message),
        prefetchMedia: (messageId, mediaId, providerEpoch) => options.media.prefetch(messageId, mediaId, providerEpoch),
        logger: options.logger
    });

    listener.setReconcilerHooks({
        hintDiscovery: () => reconciler.hintDiscovery(),
        setThrottled: on => reconciler.setThrottled(on)
    });

    // A sidecar that just (re)started answers /status long before the reconciler's next tick. While
    // the phone gate is closed the listener does not even open the event stream, so every text that
    // arrives in that window would be lost. Run one pass now; it reopens the gate from that answer.
    options.sidecar.onStatusObserved(status => {
        if (!status.paired || options.phoneEpochGate.isReady()) return;
        // tick() never rejects; the returned promise exists for tests that await one pass.
        void reconciler.wake();
    });

    // The sender needs nothing here: a request issued for the lost child is dropped once the next
    // child starts, and none is sent while no child holds the port.
    options.sidecar.onRequestAuthorityInvalidated(() => {
        reconciler.invalidateInFlight();
        closePhoneEpoch();
        listener.invalidateInFlight();
    });

    const identityBootstrap: Service = {
        name: "rcs-phone-identity-bootstrap",
        async start() {
            closePhoneEpoch();
            await reconciler.establishInitialPhoneEpoch(async (phoneId, providerEpoch) => {
                // No listener, reconciler timer, sender admission, or control admission has
                // started yet, so startup can scrub both stores without entering the live gate.
                clearPhoneEpochData(phoneId, providerEpoch);
                return true;
            });
        },
        stop() {
            closePhoneEpoch();
        }
    };

    controlPlane = createRcsControlPlane({
        rcs: options.sidecar,
        enabled: options.enabled,
        logger: options.logger,
        readCookies: () =>
            readFirefoxGoogleCookies({
                privateTemporaryDirectory: options.privateTemporaryDirectory
            }),
        lastMessageReceivedAt: () => listener.lastMessageReceivedAt(),
        invalidateInFlightReconciliation: () => reconciler.invalidateInFlight(),
        closePhoneEpochGate: closePhoneEpoch,
        startClosed: true,
        localCleanup: {
            quiesce: async () => {
                // Closing the phone gate stops new sends and fails an admitted one at its last
                // readiness check. The later sidecar /unpair call owns the Go side's own wait for
                // Google calls already under way.
                closePhoneEpoch();
                // Synchronous: the dropped pass cannot write, because every write re-checks its
                // generation first.
                reconciler.pauseReconciliation();
                const listenerPaused = await listener.pauseIngestion().catch(() => false);
                if (!listenerPaused) return false;
                // Close the store's synchronous final publication gate so an already-admitted
                // outbound new-chat continuation cannot repopulate the database after the clear.
                options.cache.pauseConversationWrites();
                return true;
            },
            requirePhoneEpochCleanup: () => {
                options.cache.requirePhoneEpochCleanup();
            },
            resume: async () => {
                let cacheResumed = true;
                try {
                    options.cache.resumeConversationWrites();
                } catch {
                    cacheResumed = false;
                }
                const [listenerResult, reconcilerResult] = await Promise.allSettled([
                    Promise.resolve().then(() => listener.resumeIngestion()),
                    Promise.resolve().then(() => reconciler.resumeReconciliation())
                ]);
                return (
                    cacheResumed &&
                    listenerResult.status === "fulfilled" &&
                    listenerResult.value === true &&
                    reconcilerResult.status === "fulfilled" &&
                    reconcilerResult.value === true
                );
            },
            clearDatabase: () => {
                reportSkippedClearTables(options.logger, "unpair", options.cache.clearForUnpair());
            },
            clearMedia: () => {
                const result = options.media.clear();
                if (result.remaining.count !== 0 || result.remaining.size !== 0) {
                    throw new Error("RCS decrypted-media cache is not empty after cleanup");
                }
            }
        }
    });

    const scheduledRefresh = createScheduledFirefoxRefresh({
        refresh: controlPlane.triggerFirefoxRefresh,
        enabled: options.enabled,
        nudgeFirefox,
        logger: options.logger
    });

    options.configEvents.on("config-changed", changes => {
        if (changes.some(change => change.key === "rcsEnabled") && !options.enabled()) {
            reconciler.invalidateInFlight();
            closePhoneEpoch();
            listener.invalidateInFlight();
        }
    });

    return {
        operations: controlPlane.operations,
        services: { identityBootstrap, listener, reconciler, controlPlane: controlPlane.service, scheduledRefresh }
    };
}

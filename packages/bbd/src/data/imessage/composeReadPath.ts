import type { EventBus } from "../../core/bus";
import type { Service } from "../../core/lifecycle";
import type { Logger } from "../../core/logger";
import { formatSafeErrorMetadata } from "../../core/safeError";
import type { DomainEvents } from "../../events";
import type { DeletedMessageReader } from "./DeletedMessageReader";
import { FileCursorStore } from "./FileCursorStore";
import { IMessageListener, type IMessageListenerOptions } from "./IMessageListener";
import type { MessageReader } from "./MessageReader";
import { ChatDbWatcher } from "./watcher";

export interface ReadPathCompositionOptions {
    readonly chatDatabaseUnavailable: boolean;
    readonly cursorFilePath: string;
    readonly messagesDirectory: string;
    readonly messageReader: MessageReader;
    readonly deletedMessageReader: DeletedMessageReader;
    /** Required here, unlike on the listener: without it, no live `message-deleted` event is sent. */
    readonly readObservedDeletions: NonNullable<IMessageListenerOptions["readObservedDeletions"]>;
    readonly observeMessageState?: IMessageListenerOptions["observeMessageState"];
    readonly bus: EventBus<DomainEvents>;
    readonly logger: Logger;
}

export interface ReadPathComposition {
    readonly service: Service;
}

/** Own incoming-message cursoring, polling, watcher resources, and their health authority. */
export function composeReadPath(options: ReadPathCompositionOptions): ReadPathComposition {
    // Seed deletion state lazily so historical Recently Deleted rows do not replay on first use.
    const cursorStore = new FileCursorStore(options.cursorFilePath, {
        seedMaxDeleteDate: () => options.deletedMessageReader.currentMaxDeleteDate()
    });
    const listener = new IMessageListener(options.messageReader, cursorStore, options.bus, options.logger, {
        readObservedDeletions: options.readObservedDeletions,
        observeMessageState: options.observeMessageState
    });
    const watcher = new ChatDbWatcher(
        options.messagesDirectory,
        () => {
            listener
                .poll()
                .catch(error =>
                    options.logger.error(
                        `backend: chat database poll failed; outcome=retry; ${formatSafeErrorMetadata(error)}`
                    )
                );
        },
        { reconcileMs: 5_000, debounceMaxWaitMs: 1_000 }
    );

    let phase: "starting" | "active" | "stopped" = "stopped";
    let generation = 0;
    const service: Service = {
        name: "read-path",
        start: async () => {
            // The daemon remains available in fallback mode, but real message reads cannot start.
            if (options.chatDatabaseUnavailable) return;
            const activeGeneration = ++generation;
            phase = "starting";
            try {
                await listener.init();
                if (activeGeneration !== generation) return;
                if (cursorStore.discardedUnreadableCursor) {
                    options.logger.warn(
                        "read path: cursor.json could not be used, so the position was seeded from the newest " +
                            "message already in chat.db instead of sending the history again; " +
                            "new messages are delivered normally"
                    );
                } else if (cursorStore.missingCursorFile) {
                    options.logger.info(
                        "read path: no saved cursor.json (a new install, or the file was removed), so the position " +
                            "was seeded from the newest message already in chat.db instead of sending the history " +
                            "as new; new messages are delivered normally"
                    );
                }
                watcher.start();
                if (activeGeneration !== generation) {
                    watcher.stop();
                    return;
                }
                phase = "active";
            } catch (error) {
                if (activeGeneration === generation) phase = "stopped";
                throw error;
            }
        },
        stop: async () => {
            generation += 1;
            phase = "stopped";
            try {
                if (!options.chatDatabaseUnavailable) watcher.stop();
            } finally {
                // A failed watcher close still owes accepted polls their persistence barrier.
                await listener.drain();
            }
        },
        health: () => {
            if (options.chatDatabaseUnavailable) {
                return {
                    ok: false,
                    detail: "read path is unavailable because the chat database is unavailable",
                    classification: { state: "unhealthy", requirement: "required" }
                };
            }
            if (phase === "starting") {
                return {
                    ok: false,
                    detail: "read path is starting",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (phase !== "active") {
                return {
                    ok: false,
                    detail: "read path is not running",
                    classification: { state: "unhealthy", requirement: "required" }
                };
            }

            const watcherStatus = watcher.status();
            if (!watcherStatus.filesystemWatcherOwned && !watcherStatus.reconcileTimerOwned) {
                return {
                    ok: false,
                    detail: "read path watcher and reconciliation timer are unavailable",
                    classification: { state: "unhealthy", requirement: "required" }
                };
            }
            if (!watcherStatus.filesystemWatcherOwned) {
                return {
                    ok: false,
                    detail: "read path filesystem watcher is unavailable; periodic reconciliation remains active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (!watcherStatus.reconcileTimerOwned) {
                return {
                    ok: false,
                    detail: "read path reconciliation timer is unavailable; filesystem watching remains active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }

            const listenerStatus = listener.status();
            if (listenerStatus.pollOverdue) {
                return {
                    ok: false,
                    detail: "read path poll has not settled within its health window",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (listenerStatus.cursorSaveFailed) {
                return {
                    ok: false,
                    detail: "read path cursor persistence failed; automatic retry is active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (listenerStatus.messageReadFailed || listenerStatus.deletionReadFailed) {
                return {
                    ok: false,
                    detail: "read path database poll failed; automatic retry is active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            if (listenerStatus.pollFailed) {
                return {
                    ok: false,
                    detail: "read path poll failed; automatic retry is active",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            return {
                ok: true,
                detail: "read path is active",
                classification: { state: "healthy", requirement: "required" }
            };
        }
    };

    return { service };
}

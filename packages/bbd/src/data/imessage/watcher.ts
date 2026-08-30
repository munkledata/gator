import { watch } from "node:fs";

/**
 * The slice of `fs.watch` this module needs, narrowed to a plain callback + `close()` so a
 * test can drive filename events without touching the real filesystem (matching the DI style
 * used across bbd for sleep/clock/launchctl/fetch).
 */
export type ChatDbWatchFn = (
    dir: string,
    listener: (event: string, filename: string | null) => void
) => { close(): void };

/**
 * Coalesces a burst of triggers into one trailing call. Extracted so the debounce
 * behavior is unit-testable without real filesystem events.
 */
export class Debouncer {
    #timer: NodeJS.Timeout | undefined;
    /** A hard ceiling timer (set once per burst, never reset) so a continuous stream still fires. */
    #maxTimer: NodeJS.Timeout | undefined;
    readonly #fn: () => void;
    readonly #ms: number;
    readonly #maxMs: number | undefined;

    constructor(fn: () => void, ms: number, maxMs?: number) {
        this.#fn = fn;
        this.#ms = ms;
        this.#maxMs = maxMs;
    }

    trigger(): void {
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = setTimeout(() => this.#fire(), this.#ms);
        // Start the max-wait ceiling on the FIRST trigger of a burst and do NOT reset it, so a
        // steady WAL-commit stream (commits < debounce window apart) can't starve the call forever.
        if (this.#maxMs !== undefined && this.#maxTimer === undefined) {
            this.#maxTimer = setTimeout(() => this.#fire(), this.#maxMs);
        }
    }

    #fire(): void {
        if (this.#timer) clearTimeout(this.#timer);
        if (this.#maxTimer) clearTimeout(this.#maxTimer);
        this.#timer = undefined;
        this.#maxTimer = undefined;
        this.#fn();
    }

    cancel(): void {
        if (this.#timer) clearTimeout(this.#timer);
        if (this.#maxTimer) clearTimeout(this.#maxTimer);
        this.#timer = undefined;
        this.#maxTimer = undefined;
    }

    get pending(): boolean {
        return this.#timer !== undefined || this.#maxTimer !== undefined;
    }
}

export interface WatcherOptions {
    /** Coalesce window for WAL-commit bursts. */
    debounceMs?: number;
    /** Hard ceiling on debounce coalescing, so a continuous write stream can't defer pickup. */
    debounceMaxWaitMs?: number;
    /** Low-frequency full reconcile, the backstop for FSEvents drops. */
    reconcileMs?: number;
    /** Injectable `fs.watch` (tests drive the filename filter without real FS events). */
    watch?: ChatDbWatchFn;
}

export interface ChatDbWatcherStatus {
    filesystemWatcherOwned: boolean;
    reconcileTimerOwned: boolean;
}

/**
 * Watches `~/Library/Messages` for chat.db / chat.db-wal commits and fires
 * `onChange` (debounced). `node:fs.watch` is FSEvents-backed on macOS — event-driven
 * detection, no polling. FSEvents can coalesce or drop under load and on atomic file
 * replacement, so a low-frequency reconcile timer always runs as the correctness
 * backstop.
 */
export class ChatDbWatcher {
    readonly #dir: string;
    readonly #onChange: () => void;
    readonly #debouncer: Debouncer;
    readonly #reconcileMs: number;
    readonly #watch: ChatDbWatchFn;
    #watcher: { close(): void } | undefined;
    #reconcile: NodeJS.Timeout | undefined;
    #generation = 0;

    constructor(dir: string, onChange: () => void, opts: WatcherOptions = {}) {
        this.#dir = dir;
        this.#onChange = onChange;
        this.#debouncer = new Debouncer(onChange, opts.debounceMs ?? 250, opts.debounceMaxWaitMs);
        this.#reconcileMs = opts.reconcileMs ?? 60_000;
        this.#watch = opts.watch ?? ((dir, listener) => watch(dir, (event, filename) => listener(event, filename == null ? null : filename.toString())));
    }

    start(): void {
        if (this.#watcher || this.#reconcile) return;
        const generation = ++this.#generation;
        this.#watcher = this.#watch(this.#dir, (_event, filename) => {
            if (generation !== this.#generation) return;
            // Only react to the chat.db family (chat.db, -wal, -shm).
            if (filename && !filename.startsWith("chat.db")) return;
            this.#debouncer.trigger();
        });
        this.#reconcile = setInterval(() => {
            if (generation === this.#generation) this.#onChange();
        }, this.#reconcileMs);
    }

    stop(): void {
        this.#generation += 1;
        const watcher = this.#watcher;
        const reconcile = this.#reconcile;
        this.#watcher = undefined;
        this.#reconcile = undefined;
        this.#debouncer.cancel();
        if (reconcile) clearInterval(reconcile);
        watcher?.close();
    }

    /** Retained ownership only; does not touch the filesystem or trigger reconciliation. */
    status(): ChatDbWatcherStatus {
        return {
            filesystemWatcherOwned: this.#watcher !== undefined,
            reconcileTimerOwned: this.#reconcile !== undefined
        };
    }
}

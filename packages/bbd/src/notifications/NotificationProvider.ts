import type { Result } from "../core/result";
import type { Device, NotificationPayload } from "./types";

/**
 * A push provider. Implementations deliver a payload to a single device of their
 * kind and report success/failure as a {@link Result} (never throw across this
 * boundary — delivery failures are routine, not exceptional).
 *
 * Providers whose SDKs are heavy (FCM's firebase-admin, web-push) take an injected
 * transport so the bbd core never imports those SDKs — the same isolation
 * discipline used for Electron. UnifiedPush needs no SDK at all (it's an HTTP POST).
 */
export interface NotificationProvider<D extends Device = Device> {
    readonly name: D["provider"];
    /** Optional lifecycle hooks for providers that own requests, timers, caches, or SDK workers. */
    start?(): void;
    stop?(): Promise<void> | void;
    /** Optional best-effort boot warm-up (FCM uses it to pre-mint its OAuth token). */
    warmUp?(): Promise<void>;
    send(device: D, payload: NotificationPayload): Promise<Result<void, Error>>;
}

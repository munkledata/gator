/**
 * Push delivery error typing + dead-target classification.
 *
 * Providers deliver over HTTP (FCM v1 / Web Push). When a send fails we want the HTTP status to
 * survive as structured data so the caller can decide whether the send TARGET (an FCM token or a
 * Web Push subscription) is permanently dead and should be pruned — without string-matching a
 * human-readable message.
 */
export class PushHttpError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.name = "PushHttpError";
        this.status = status;
    }
}

/**
 * Is this failure a PERMANENTLY-dead send target the caller should prune?
 *
 * Deliberately conservative — we prune ONLY on the two unambiguous "this target no longer exists"
 * statuses, because the failure mode of over-pruning (silently deleting a LIVE device so it stops
 * getting notifications) is far worse than under-pruning (occasionally keeping a token that's
 * already dead; the next send just fails again).
 *   • 404 — FCM UNREGISTERED (token no longer valid) / Web Push endpoint not found.
 *   • 410 — Web Push "Gone" (subscription expired/unsubscribed, RFC 8030).
 * Everything else is KEPT: 400 (bad payload), 401/403 (bad VAPID/credentials — a server config
 * problem, not a dead device), 429 (rate-limited), 5xx (push service hiccup). All transient or
 * fixable without deleting the user's device.
 *
 * We trust ONLY the typed {@link PushHttpError} that the providers throw at the actual
 * send-response check. We deliberately do NOT parse a status out of an arbitrary error message:
 * a failure UNRELATED to the device can carry "HTTP 404" in its text — e.g. FCM's OAuth token
 * mint hitting a proxy/WAF that answers 404 — and every concurrent send shares that failure, so a
 * message-regex fallback would hard-delete the ENTIRE device table at once. Precision over recall
 * for a destructive op: an unrecognized error keeps the device (the next send just fails again).
 */
export function isDeadTargetError(e: unknown): boolean {
    return e instanceof PushHttpError && (e.status === 404 || e.status === 410);
}

/** The HTTP status of a typed push send failure, or undefined for any other error. */
export function pushErrorStatus(e: unknown): number | undefined {
    return e instanceof PushHttpError ? e.status : undefined;
}

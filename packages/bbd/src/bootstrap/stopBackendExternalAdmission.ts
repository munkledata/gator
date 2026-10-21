import type { Service } from "../core/lifecycle";

export interface BackendExternalAdmissionOwners {
    /** Stops before any listener: its stop hook synchronously rejects new previews and aborts work. */
    urlPreview: Service;
    /**
     * Closed before any listener drains: an RCS upload still waiting for its media turn is refused
     * at once instead of holding the drain open, or dispatching once the active relay finishes.
     */
    rcsMediaDispatch: { close(): void };
    listeners: readonly Service[];
}

function beginStop(service: Service): Promise<void> {
    try {
        return Promise.resolve(service.stop?.());
    } catch (error) {
        return Promise.reject(error);
    }
}

/** Abort preview work before starting listener drains, then await every independent owner. */
export async function stopBackendExternalAdmission(options: BackendExternalAdmissionOwners): Promise<void> {
    let mediaLineClosed = true;
    try {
        options.rcsMediaDispatch.close();
    } catch {
        mediaLineClosed = false;
    }
    // Array evaluation is deliberately left-to-right. Calling the preview's async stop hook flips
    // its admission bit and aborts its generation synchronously before any listener begins drain.
    const outcomes = await Promise.allSettled([beginStop(options.urlPreview), ...options.listeners.map(beginStop)]);
    if (!mediaLineClosed || outcomes.some(outcome => outcome.status === "rejected")) {
        throw new Error("backend external admission did not close");
    }
}

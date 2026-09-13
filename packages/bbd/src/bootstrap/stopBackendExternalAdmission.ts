import type { Service } from "../core/lifecycle";

export interface BackendExternalAdmissionOwners {
    /** Must be first: its stop hook synchronously rejects new previews and aborts active work. */
    urlPreview: Service;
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
    // Array evaluation is deliberately left-to-right. Calling the preview's async stop hook flips
    // its admission bit and aborts its generation synchronously before any listener begins drain.
    const outcomes = await Promise.allSettled([beginStop(options.urlPreview), ...options.listeners.map(beginStop)]);
    if (outcomes.some(outcome => outcome.status === "rejected")) {
        throw new Error("backend external admission did not close");
    }
}

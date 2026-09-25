import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";

const AVAILABILITY_ACTION = "check-imessage-availability";
const INVALID_RESPONSE_MESSAGE = "iMessage availability response was invalid";
const HELPER_REJECTED_MESSAGE = "iMessage availability lookup failed";
const UNAVAILABLE_MESSAGE = "iMessage availability lookup is temporarily unavailable";

export interface IMessageAvailabilityReader {
    /** True only after the exact role-bound helper has authenticated to the owned socket. */
    isConnected(): boolean;
    /** Perform the single read-only helper command admitted by this capability. */
    check(address: string): Promise<boolean>;
}

/** Fixed typed failure used when the optional helper is absent, warming up, or disconnects. */
export class IMessageAvailabilityUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_availability_unavailable";

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageAvailabilityUnavailableError";
    }
}

function availabilityValue(response: TransportResponse): unknown {
    if (response.extra && Object.hasOwn(response.extra, "available")) {
        return response.extra["available"];
    }
    if (response.data && Object.hasOwn(response.data, "available")) {
        return response.data["available"];
    }
    return undefined;
}

/**
 * A deliberately tiny capability object around the raw helper transport.
 *
 * It exposes no generic `send`, no event subscription, and no mutation action selector. Existing
 * messaging, Find My, iCloud, FaceTime, and event-relay code therefore cannot borrow this live
 * socket. The only frame this object can create is the fixed read-only availability lookup.
 */
export class HelperIMessageAvailabilityReader implements IMessageAvailabilityReader {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">) {
        this.#transport = transport;
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async check(address: string): Promise<boolean> {
        if (!this.#transport.isConnected()) throw new IMessageAvailabilityUnavailableError();

        const aliasType = address.includes("@") ? "email" : "phone";
        let response: TransportResponse;
        try {
            response = await this.#transport.send({
                action: AVAILABILITY_ACTION,
                data: { address, aliasType }
            });
        } catch (error) {
            if (error instanceof PrivateApiTransportError) {
                throw new IMessageAvailabilityUnavailableError();
            }
            throw error;
        }

        if (response.error) throw new Error(HELPER_REJECTED_MESSAGE);
        const raw = availabilityValue(response);
        if (raw === true || raw === 1) return true;
        if (raw === false || raw === 0) return false;
        throw new Error(INVALID_RESPONSE_MESSAGE);
    }
}

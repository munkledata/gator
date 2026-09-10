import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";

/** Process-local proof that RCS data belongs to the phone observed in this server process. */
export class RcsPhoneEpochGate {
    #phoneId: string | undefined;

    isReady(): boolean {
        return this.#phoneId !== undefined;
    }

    currentPhoneId(): string | undefined {
        return this.#phoneId;
    }

    acceptsPhone(phoneId: unknown): boolean {
        return this.#phoneId !== undefined && phoneId === this.#phoneId;
    }

    close(): void {
        this.#phoneId = undefined;
    }

    open(phoneId: string): void {
        if (!isBoundedRcsPhoneId(phoneId) || phoneId.length === 0) {
            throw new Error("invalid RCS phone epoch");
        }
        this.#phoneId = phoneId;
    }
}

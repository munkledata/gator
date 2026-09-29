import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";
import { isRcsProviderEpoch } from "./rcsProviderIdentity";

/** Process-local proof that RCS data belongs to one physical phone and one durable pairing. */
export class RcsPhoneEpochGate {
    #phoneId: string | undefined;
    #providerEpoch: string | undefined;

    isReady(): boolean {
        return this.#phoneId !== undefined && this.#providerEpoch !== undefined;
    }

    currentPhoneId(): string | undefined {
        return this.#phoneId;
    }

    currentProviderEpoch(): string | undefined {
        return this.#providerEpoch;
    }

    acceptsPhone(phoneId: unknown): boolean {
        return this.isReady() && phoneId === this.#phoneId;
    }

    acceptsProviderEpoch(providerEpoch: unknown): boolean {
        return this.isReady() && providerEpoch === this.#providerEpoch;
    }

    acceptsIdentity(phoneId: unknown, providerEpoch: unknown): boolean {
        return this.acceptsPhone(phoneId) && this.acceptsProviderEpoch(providerEpoch);
    }

    close(): void {
        this.#phoneId = undefined;
        this.#providerEpoch = undefined;
    }

    open(phoneId: string, providerEpoch: string): void {
        if (!isBoundedRcsPhoneId(phoneId) || phoneId.length === 0) {
            throw new Error("invalid RCS phone epoch");
        }
        if (!isRcsProviderEpoch(providerEpoch)) {
            throw new Error("invalid RCS provider epoch");
        }
        this.#phoneId = phoneId;
        this.#providerEpoch = providerEpoch;
    }
}

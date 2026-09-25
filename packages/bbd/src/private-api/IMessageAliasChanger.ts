import { HelperIMessageAccountStatusReader, type IMessageAccountStatus } from "./IMessageAccountStatusReader";
import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

const ALIAS_ACTION = "modify-active-alias";
const UNAVAILABLE_MESSAGE = "iMessage alias change is temporarily unavailable";
const UNKNOWN_MESSAGE = "iMessage alias change outcome is unknown; check the current alias before trying again";
const NOT_VETTED_MESSAGE = "The selected alias is not enabled for this iMessage account.";
const INVALID_MESSAGE = "The selected iMessage alias is invalid.";

export function isValidIMessageAlias(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 254) return false;
    const bytes = Buffer.from(value, "utf8");
    if (bytes.length > 512 || bytes.toString("utf8") !== value) return false;
    return !/\p{Cc}/u.test(value);
}

export class IMessageAliasInvalidError extends Error {
    readonly status = 400;
    readonly type = "imessage_alias_invalid";
    readonly retryable = false;

    constructor() {
        super(INVALID_MESSAGE);
        this.name = "IMessageAliasInvalidError";
    }
}

export class IMessageAliasNotVettedError extends Error {
    readonly status = 400;
    readonly type = "imessage_alias_not_vetted";
    readonly retryable = false;

    constructor() {
        super(NOT_VETTED_MESSAGE);
        this.name = "IMessageAliasNotVettedError";
    }
}

export class IMessageAliasChangeUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_alias_change_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageAliasChangeUnavailableError";
    }
}

export class IMessageAliasOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_alias_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageAliasOutcomeUnknownError";
    }
}

export interface IMessageAliasChanger {
    isConnected(): boolean;
    changeAlias(alias: string): Promise<{ activeAlias: string }>;
}

/** One reviewed mutation command, with a fresh account check on each side of the dispatch. */
export class HelperIMessageAliasChanger implements IMessageAliasChanger {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;
    readonly #accountStatus: HelperIMessageAccountStatusReader;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
        // The mutation gate owns this private read. It does not enable the public status capability.
        this.#accountStatus = new HelperIMessageAccountStatusReader(transport, enabled);
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async changeAlias(alias: string): Promise<{ activeAlias: string }> {
        if (!isValidIMessageAlias(alias)) throw new IMessageAliasInvalidError();
        if (!this.isConnected()) throw new IMessageAliasChangeUnavailableError();

        let before: IMessageAccountStatus;
        try {
            before = await this.#accountStatus.read();
        } catch {
            throw new IMessageAliasChangeUnavailableError();
        }
        if (!before.vettedAliases.includes(alias)) throw new IMessageAliasNotVettedError();
        // An already active alias requires no private-API mutation.
        if (before.activeAlias === alias) return { activeAlias: alias };

        try {
            const response = await this.#transport.send({ action: ALIAS_ACTION, data: { alias } }, 5_000);
            if (response.error) throw new IMessageAliasOutcomeUnknownError();
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageAliasChangeUnavailableError();
            }
            // The helper may have changed its account before the ACK was lost.
            throw new IMessageAliasOutcomeUnknownError();
        }

        try {
            const after = await this.#accountStatus.read();
            if (after.activeAlias === alias) return { activeAlias: alias };
        } catch {
            // A failed read cannot establish whether the already dispatched change took effect.
        }
        throw new IMessageAliasOutcomeUnknownError();
    }
}

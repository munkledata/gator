import type { PrivateApiTransport, TransportResponse } from "./PrivateApiTransport";

const ACCOUNT_STATUS_ACTION = "get-account-info";
const ACCOUNT_STATUS_UNAVAILABLE_MESSAGE = "iMessage account status is temporarily unavailable";
const ACCOUNT_STATUS_INVALID_MESSAGE = "iMessage account status response was invalid";
const MAX_ALIASES = 32;

export interface IMessageAccountStatus {
    appleId: string | null;
    displayName: string | null;
    activeAlias: string | null;
    aliases: string[];
    vettedAliases: string[];
    loginStatusMessage: string | null;
}

export interface IMessageAccountStatusReader {
    /** True only when this reviewed command is admitted and the Messages helper is authenticated. */
    isConnected(): boolean;
    read(): Promise<IMessageAccountStatus>;
}

export class IMessageAccountStatusUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_account_status_unavailable";
    readonly retryable = true;

    constructor() {
        super(ACCOUNT_STATUS_UNAVAILABLE_MESSAGE);
        this.name = "IMessageAccountStatusUnavailableError";
    }
}

class IMessageAccountStatusInvalidResponseError extends Error {
    constructor() {
        super(ACCOUNT_STATUS_INVALID_MESSAGE);
        this.name = "IMessageAccountStatusInvalidResponseError";
    }
}

function invalidResponse(): never {
    throw new IMessageAccountStatusInvalidResponseError();
}

function hasControlCharacter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

function boundedString(value: unknown, maxCharacters: number, maxBytes: number): string | null {
    if (value === null || value === "") return null;
    if (
        typeof value !== "string" ||
        value.length > maxCharacters ||
        Buffer.byteLength(value, "utf8") > maxBytes ||
        hasControlCharacter(value)
    ) {
        return invalidResponse();
    }
    return value;
}

function aliasString(value: unknown): string {
    const alias = boundedString(value, 254, 512);
    if (alias === null) return invalidResponse();
    return alias;
}

function aliases(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > MAX_ALIASES) return invalidResponse();
    return value.map(entry => {
        if (typeof entry === "string") return aliasString(entry);
        if (entry === null || typeof entry !== "object" || Array.isArray(entry) || !Object.hasOwn(entry, "Alias")) {
            return invalidResponse();
        }
        // The helper may include private alias metadata. Only the exact Alias string leaves this boundary.
        return aliasString((entry as Record<string, unknown>)["Alias"]);
    });
}

function accountStatus(response: TransportResponse): IMessageAccountStatus {
    // The reviewed helper emits fields beside transactionId, not under a nested data object.
    const raw = response.extra;
    const required = [
        "apple_id",
        "account_name",
        "active_alias",
        "aliases",
        "vetted_aliases",
        "login_status_message"
    ];
    if (!raw || !required.every(key => Object.hasOwn(raw, key))) return invalidResponse();
    return {
        appleId: boundedString(raw["apple_id"], 256, 1024),
        displayName: boundedString(raw["account_name"], 256, 1024),
        activeAlias: boundedString(raw["active_alias"], 254, 512),
        aliases: aliases(raw["aliases"]),
        vettedAliases: aliases(raw["vetted_aliases"]),
        loginStatusMessage: boundedString(raw["login_status_message"], 512, 2048)
    };
}

/** A fixed read-only command. It never exposes a generic send method or the helper's raw reply. */
export class HelperIMessageAccountStatusReader implements IMessageAccountStatusReader {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async read(): Promise<IMessageAccountStatus> {
        if (!this.isConnected()) throw new IMessageAccountStatusUnavailableError();
        let response: TransportResponse;
        try {
            response = await this.#transport.send({ action: ACCOUNT_STATUS_ACTION, data: {} }, 5_000);
        } catch {
            // Transport errors may contain transaction details; never reflect them to API clients.
            throw new IMessageAccountStatusUnavailableError();
        }
        if (response.error) throw new IMessageAccountStatusUnavailableError();
        return accountStatus(response);
    }
}

import type { PrivateApiTransport } from "./PrivateApiTransport";

/** The helper sends the iMessage account notification's userInfo; this key lists what Apple removed. */
export const IMESSAGE_ALIASES_REMOVED_KEY = "__kIMAccountAliasesRemovedKey";
/** At most this many addresses are taken from one event (an account has a handful). */
export const IMESSAGE_ALIASES_REMOVED_MAX = 16;
/** The longest address taken (phone numbers and email addresses are far shorter). */
export const IMESSAGE_ALIAS_MAX_LENGTH = 320;

function hasControlCharacter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

/**
 * Read the removed addresses from the helper's `aliases-removed` data: a short list of non-empty
 * strings under IMESSAGE_ALIASES_REMOVED_KEY, the same field upstream BlueBubbles reads. Other
 * userInfo keys are ignored. Returns null (drop the event) for anything else: a missing, empty or
 * too-long list, or an entry that is not a clean string. Duplicates are removed.
 */
export function parseRemovedIMessageAliases(data: Record<string, unknown>): string[] | null {
    if (!Object.prototype.hasOwnProperty.call(data, IMESSAGE_ALIASES_REMOVED_KEY)) return null;
    const raw = data[IMESSAGE_ALIASES_REMOVED_KEY];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > IMESSAGE_ALIASES_REMOVED_MAX) return null;
    const aliases: string[] = [];
    for (const entry of raw) {
        if (typeof entry !== "string") return null;
        const alias = entry.trim();
        if (alias.length === 0 || alias.length > IMESSAGE_ALIAS_MAX_LENGTH || hasControlCharacter(alias)) {
            return null;
        }
        if (!aliases.includes(alias)) aliases.push(alias);
    }
    return aliases;
}

/**
 * A filtered view of the authenticated Messages socket that passes on only the helper's
 * `aliases-removed` event: Apple deregistered one or more of this Mac's iMessage addresses. Like
 * IMessageTypingEventSource it never exposes raw helper events, and it is silent when the verified
 * helper is not part of this deployment.
 */
export class IMessageAliasEventSource {
    readonly #transport: Pick<PrivateApiTransport, "onEvent">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "onEvent">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    onAliasesRemoved(handler: (aliases: string[]) => unknown): void {
        this.#transport.onEvent((event, data, signal) => {
            if (!this.#enabled || signal.aborted || event !== "aliases-removed") return;
            const aliases = parseRemovedIMessageAliases(data);
            if (aliases === null) return;
            return handler(aliases);
        });
    }
}

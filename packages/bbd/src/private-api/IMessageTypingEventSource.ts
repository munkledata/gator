import { isValidIMessageTypingGuid } from "./IMessageTypingSender";
import type { EventHandler, PrivateApiTransport } from "./PrivateApiTransport";

/** A filtered view of the authenticated Messages socket; never exposes raw helper events. */
export class IMessageTypingEventSource implements Pick<PrivateApiTransport, "onEvent"> {
    readonly #transport: Pick<PrivateApiTransport, "onEvent">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "onEvent">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    onEvent(handler: EventHandler): void {
        this.#transport.onEvent((event, data, signal) => {
            if (!this.#enabled || signal.aborted || event !== "typing-indicator") return;
            if (data === null || Array.isArray(data)) return;
            const keys = Object.keys(data);
            if (keys.length !== 2 || !keys.includes("guid") || !keys.includes("display")) return;
            const guid = data["guid"];
            const display = data["display"];
            if (!isValidIMessageTypingGuid(guid) || typeof display !== "boolean") return;
            return handler("typing-indicator", { guid, display }, signal);
        });
    }
}

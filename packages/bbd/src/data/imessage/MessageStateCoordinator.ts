import type { MessageStateReader } from "./MessageStateReader";
import {
    MessageStateError,
    type MessageStateCommittedEvent,
    type MessageStateStore
} from "../config-db/MessageStateStore";

/** Shared by polling, repair establishment and incremental reads; it never authorizes retention. */
export class MessageStateCoordinator {
    readonly #reader: MessageStateReader;
    readonly #store: MessageStateStore;
    readonly #readSourceIdentity: () => string;
    readonly #onCommitted: ((events: readonly MessageStateCommittedEvent[]) => void) | undefined;
    #observed: { sourceIdentity: string; sourceVersion: string; ledgerVersion: string } | null = null;

    constructor(
        reader: MessageStateReader,
        store: MessageStateStore,
        readSourceIdentity: () => string,
        options: { onCommitted?: (events: readonly MessageStateCommittedEvent[]) => void } = {}
    ) {
        this.#reader = reader;
        this.#store = store;
        this.#readSourceIdentity = readSourceIdentity;
        this.#onCommitted = options.onCommitted;
    }

    observeCurrent(): MessageStateCommittedEvent[] {
        const sourceIdentity = this.#readSourceIdentity();
        const authority = this.#store.bindProvider(sourceIdentity);
        const sourceVersion = this.#reader.readChangeToken();
        const ledgerVersion = this.#store.observationVersion();
        if (
            this.#observed?.sourceIdentity === sourceIdentity &&
            this.#observed.sourceVersion === sourceVersion &&
            this.#observed.ledgerVersion === ledgerVersion
        )
            return [];
        this.#observed = null;
        const observation = this.#reader.readObservation(after => this.#store.deletedCandidates(after));
        if (this.#readSourceIdentity() !== sourceIdentity) {
            throw new MessageStateError(503, "message_state_unavailable", "message state source changed");
        }
        const afterRead = this.#reader.readChangeToken();
        const events = this.#store.observe(authority.providerEpoch, observation);
        if (sourceVersion === afterRead) {
            this.#observed = { sourceIdentity, sourceVersion, ledgerVersion: this.#store.observationVersion() };
        }
        // The store returns only after both its SQL transaction and rollback witness are durable.
        if (events.length > 0) this.#onCommitted?.(events);
        return events;
    }
}

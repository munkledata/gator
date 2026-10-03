import path from "node:path";
import type { MessageStateChangedV1 } from "@bluebubbles/protocol";
import { MessageStateError, MessageStateStore } from "../data/config-db/MessageStateStore";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { ChatDatabaseComposition } from "../data/imessage/composeChatDatabase";
import { MessageStateReader } from "../data/imessage/MessageStateReader";
import { MessageStateCoordinator } from "../data/imessage/MessageStateCoordinator";
import { MessageStateWitness } from "../recovery/MessageStateWitness";

/** Own the source-bound transition stream; legacy deletion observation remains independent. */
export function composeMessageState(options: {
    connection: ApplicationDatabaseConnection;
    chatDatabase: ChatDatabaseComposition;
    userDataDirectory: string;
    onCommitted(events: readonly MessageStateChangedV1[]): void;
}) {
    const source = options.chatDatabase;
    const reader = new MessageStateReader(source.database);
    const store = new MessageStateStore(options.connection, {
        witness: new MessageStateWitness(path.join(options.userDataDirectory, "message-state-witness", "anchor.json"))
    });
    const sourceIdentity = (): string => {
        try {
            if (!reader.available || source.unavailable) throw new Error("source unavailable");
            return source.readSourceIdentity();
        } catch {
            throw new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
        }
    };
    // Establish restart/restore authority before routes or polling can issue a checkpoint.
    if (reader.available && !source.unavailable) store.bindProvider(sourceIdentity());
    const coordinator = new MessageStateCoordinator(reader, store, sourceIdentity, { onCommitted: options.onCommitted });
    const authority = () => {
        sourceIdentity();
        return store.authority();
    };
    return {
        supported: reader.available && !source.unavailable,
        store,
        observe: (): void => { coordinator.observeCurrent(); },
        authority,
        providerEpoch: (): string => authority().providerEpoch,
        available: (): boolean => { try { authority(); return true; } catch { return false; } },
        readSnapshot: <T>(read: () => T): T => {
            sourceIdentity();
            return source.database.transaction(() => {
                const result = read();
                sourceIdentity();
                return result;
            }).deferred();
        }
    };
}

export type MessageStateComposition = ReturnType<typeof composeMessageState>;

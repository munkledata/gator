import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { MessageStateChangedV1, MessageStateEventV1, MessageStatePageV1 } from "@bluebubbles/protocol";
import type { ApplicationDatabaseConnection } from "./ApplicationDatabase";
import { COCOA_EPOCH_UNIX_MS } from "../imessage/appleConstants";
import {
    decodeMessageStateCursor,
    encodeMessageStateCursor,
    messageStateInteger,
    MESSAGE_STATE_EPOCH,
    MESSAGE_STATE_HASH,
    MESSAGE_STATE_INT64_MAX,
    type MessageStateCheckpoint
} from "../../api/messageStateCursor";
import type { MessageStateWitnessAdapter, MessageStateWitnessAnchor } from "../../recovery/MessageStateWitness";

export const MESSAGE_STATE_PAGE_SIZE = 500;
export class MessageStateError extends Error {
    constructor(
        readonly status: 400 | 409 | 503,
        readonly type: "message_state_invalid_cursor" | "repair_required" | "message_state_unavailable",
        message: string
    ) {
        super(message);
        this.name = "MessageStateError";
    }
}
const unavailable = () => new MessageStateError(503, "message_state_unavailable", "message state is unavailable");
const repairRequired = () =>
    new MessageStateError(409, "repair_required", "message state requires provider-scoped repair");
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

export interface MessageStateAuthority {
    ledgerEpoch: string;
    providerEpoch: string;
    head: string;
    headHash: string;
    prunedThrough: string;
}
export type MessageStateEvent = MessageStateEventV1;
export type MessageStateCommittedEvent = MessageStateChangedV1;
export type MessageStatePage = MessageStatePageV1;
export interface MessageStateDeletion {
    guid: string;
    chatGuid: string | null;
    deleteDate: bigint;
}
export interface MessageStateRestoreCandidate {
    guid: string;
    chatGuid: string | null;
    sequence: bigint;
}
export interface MessageStateObservation {
    deleted: readonly MessageStateDeletion[];
    restored: readonly MessageStateRestoreCandidate[];
}
interface AuthorityRow {
    ledger_epoch: string;
    provider_epoch: string;
    cursor_key: string;
    source_identity_hash: string;
    head: bigint;
    head_hash: string;
    pruned_through: bigint;
    floor_hash: string;
}
interface EventRow {
    sequence: bigint;
    event_id: string;
    kind: "deleted" | "restored";
    guid: string;
    chat_guid: string | null;
    delete_date: bigint | null;
    previous_hash: string;
    hash: string;
}
interface CurrentRow {
    guid: string;
    chat_guid: string | null;
    kind: "deleted" | "restored";
    delete_date: bigint | null;
    sequence: bigint;
    state_hash: string;
    event_sequence: bigint | null;
    event_guid: string | null;
    event_chat_guid: string | null;
    event_kind: string | null;
    event_delete_date: bigint | null;
}
const CURRENT_SELECT = `SELECT s.*, e.sequence AS event_sequence, e.guid AS event_guid,
    e.chat_guid AS event_chat_guid, e.kind AS event_kind, e.delete_date AS event_delete_date
    FROM message_state_current s LEFT JOIN message_state_events e ON e.sequence=s.sequence`;

function currentHash(
    row: Pick<CurrentRow, "guid" | "chat_guid" | "kind" | "delete_date" | "sequence">,
    authority: AuthorityRow
): string {
    return hash(
        JSON.stringify([
            authority.ledger_epoch,
            authority.provider_epoch,
            row.guid,
            row.chat_guid,
            row.kind,
            row.delete_date?.toString() ?? null,
            row.sequence.toString()
        ])
    );
}

function validIdentity(guid: unknown, chat: unknown): boolean {
    return (
        typeof guid === "string" &&
        guid.length > 0 &&
        Buffer.byteLength(guid) <= 8192 &&
        (chat === null || (typeof chat === "string" && chat.length > 0 && Buffer.byteLength(chat) <= 8192))
    );
}
function eventHash(row: Omit<EventRow, "hash">, authority: AuthorityRow): string {
    return hash(
        JSON.stringify([
            1,
            authority.ledger_epoch,
            authority.provider_epoch,
            row.sequence.toString(),
            row.event_id,
            row.kind,
            row.guid,
            row.chat_guid,
            row.delete_date?.toString() ?? null,
            row.previous_hash
        ])
    );
}
function eventWire(row: EventRow): MessageStateEvent {
    const identity = { sequence: row.sequence.toString(), guid: row.guid, chatGuid: row.chat_guid };
    if (row.kind === "restored") return { ...identity, kind: "restored", dateDeleted: null };
    if (row.delete_date === null) throw unavailable();
    return {
        ...identity,
        kind: "deleted",
        dateDeleted:
            COCOA_EPOCH_UNIX_MS +
            Number(row.delete_date / 1_000_000n) +
            Number(row.delete_date % 1_000_000n) / 1_000_000
    };
}
function publicAuthority(row: AuthorityRow): MessageStateAuthority {
    return {
        ledgerEpoch: row.ledger_epoch,
        providerEpoch: row.provider_epoch,
        head: row.head.toString(),
        headHash: row.head_hash,
        prunedThrough: row.pruned_through.toString()
    };
}
function witnessAnchor(row: AuthorityRow): MessageStateWitnessAnchor {
    return {
        ...publicAuthority(row),
        cursorKeyHash: hash(row.cursor_key),
        sourceIdentityHash: row.source_identity_hash
    };
}
function sameAnchor(a: MessageStateWitnessAnchor | null, b: MessageStateWitnessAnchor): boolean {
    return (
        a !== null &&
        a.ledgerEpoch === b.ledgerEpoch &&
        a.providerEpoch === b.providerEpoch &&
        a.head === b.head &&
        a.headHash === b.headHash &&
        a.prunedThrough === b.prunedThrough &&
        a.cursorKeyHash === b.cursorKeyHash &&
        a.sourceIdentityHash === b.sourceIdentityHash
    );
}

/** One durable writer for the new protocol. It never changes the legacy deletion ledger. */
export class MessageStateStore {
    readonly #connection: Pick<ApplicationDatabaseConnection, "sqlite">;
    readonly #witness: MessageStateWitnessAdapter | undefined;
    #accepted: MessageStateWitnessAnchor | null = null;
    #quarantined = false;

    constructor(
        connection: Pick<ApplicationDatabaseConnection, "sqlite">,
        options: { witness?: MessageStateWitnessAdapter } = {}
    ) {
        this.#connection = connection;
        this.#witness = options.witness;
    }

    /** Source binding is supplied by the read-only source owner, never by a remote client. */
    bindProvider(sourceIdentity: string): MessageStateAuthority {
        if (typeof sourceIdentity !== "string" || sourceIdentity.length === 0 || sourceIdentity.length > 32768)
            throw unavailable();
        if (this.#quarantined) throw unavailable();
        const sourceHash = hash(sourceIdentity);
        if (this.#accepted) {
            const current = this.#trustedAuthority();
            if (current.source_identity_hash === sourceHash) return publicAuthority(current);
        }
        let witnessed: MessageStateWitnessAnchor | null;
        try {
            witnessed = this.#witness?.read() ?? null;
        } catch {
            throw unavailable();
        }
        const result = this.#connection.sqlite
            .transaction(() => {
                const existing = this.#readAuthority(false);
                if (
                    existing &&
                    existing.source_identity_hash === sourceHash &&
                    (!this.#witness || sameAnchor(witnessed, witnessAnchor(existing)))
                )
                    return existing;
                return this.#reset(
                    existing?.source_identity_hash === sourceHash ? existing.provider_epoch : randomUUID(),
                    sourceHash
                );
            })
            .immediate();
        this.#publishAuthority(result);
        return publicAuthority(result);
    }

    authority(): MessageStateAuthority {
        return publicAuthority(this.#trustedAuthority());
    }

    /** Include external commits so the coordinator cannot reuse a source scan after ledger tampering. */
    observationVersion(): string {
        const row = this.#trustedAuthority();
        return `${JSON.stringify(witnessAnchor(row))}:${this.#connection.sqlite.pragma("data_version", { simple: true })}`;
    }

    rotateAuthority(): MessageStateAuthority {
        const result = this.#connection.sqlite
            .transaction(() => {
                const before = this.#trustedAuthority();
                return this.#reset(before.provider_epoch, before.source_identity_hash);
            })
            .immediate();
        this.#publishAuthority(result);
        return publicAuthority(result);
    }

    /** These rows are candidates only. The source reader must positively prove every restoration. */
    deletedCandidates(
        afterGuid: string | null = null,
        limit = MESSAGE_STATE_PAGE_SIZE
    ): MessageStateRestoreCandidate[] {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MESSAGE_STATE_PAGE_SIZE)
            throw new TypeError("invalid candidate limit");
        const authority = this.#trustedAuthority();
        const rows = this.#connection.sqlite
            .prepare(CURRENT_SELECT + ` WHERE s.kind = 'deleted' AND s.guid > @after ORDER BY s.guid LIMIT @limit`)
            .safeIntegers()
            .all({ after: afterGuid ?? "", limit }) as CurrentRow[];
        return rows.map(row => {
            this.#validateCurrent(row, authority);
            return { guid: row.guid, chatGuid: row.chat_guid, sequence: row.sequence };
        });
    }

    observe(providerEpoch: string, observation: MessageStateObservation): MessageStateCommittedEvent[] {
        const seen = new Set<string>();
        for (const row of observation.deleted) {
            if (!validIdentity(row.guid, row.chatGuid) || !messageStateInteger(row.deleteDate) || seen.has(row.guid))
                throw unavailable();
            seen.add(row.guid);
        }
        for (const row of observation.restored) {
            if (
                !validIdentity(row.guid, row.chatGuid) ||
                !messageStateInteger(row.sequence) ||
                row.sequence === 0n ||
                seen.has(row.guid)
            )
                throw unavailable();
            seen.add(row.guid);
        }
        const result = this.#connection.sqlite
            .transaction(() => {
                const authority = this.#trustedAuthority();
                if (authority.provider_epoch !== providerEpoch) throw repairRequired();
                const sqlite = this.#connection.sqlite;
                const read = sqlite.prepare(CURRENT_SELECT + " WHERE s.guid = ?").safeIntegers();
                const insert = sqlite.prepare(`INSERT INTO message_state_events
                (sequence,event_id,kind,guid,chat_guid,delete_date,previous_hash,hash) VALUES(?,?,?,?,?,?,?,?)`);
                const update =
                    sqlite.prepare(`INSERT INTO message_state_current(guid,chat_guid,kind,delete_date,sequence,state_hash)
                VALUES(?,?,?,?,?,?) ON CONFLICT(guid) DO UPDATE SET chat_guid=excluded.chat_guid,
                kind=excluded.kind,delete_date=excluded.delete_date,sequence=excluded.sequence,state_hash=excluded.state_hash`);
                const events: MessageStateCommittedEvent[] = [];
                const append = (
                    guid: string,
                    chatGuid: string | null,
                    kind: "deleted" | "restored",
                    date: bigint | null
                ): void => {
                    if (authority.head === MESSAGE_STATE_INT64_MAX) throw unavailable();
                    const row: EventRow = {
                        sequence: authority.head + 1n,
                        event_id: randomUUID(),
                        kind,
                        guid,
                        chat_guid: chatGuid,
                        delete_date: date,
                        previous_hash: authority.head_hash,
                        hash: ""
                    };
                    row.hash = eventHash(row, authority);
                    insert.run(
                        row.sequence,
                        row.event_id,
                        row.kind,
                        row.guid,
                        row.chat_guid,
                        row.delete_date,
                        row.previous_hash,
                        row.hash
                    );
                    update.run(guid, chatGuid, kind, date, row.sequence, currentHash(row, authority));
                    authority.head = row.sequence;
                    authority.head_hash = row.hash;
                    events.push({
                        ...eventWire(row),
                        version: 1,
                        provider: "imessage",
                        ledgerEpoch: authority.ledger_epoch,
                        providerEpoch: authority.provider_epoch
                    });
                };
                for (const row of observation.deleted) {
                    const previous = read.get(row.guid) as CurrentRow | undefined;
                    if (previous) this.#validateCurrent(previous, authority);
                    if (
                        previous?.kind !== "deleted" ||
                        previous.chat_guid !== row.chatGuid ||
                        previous.delete_date !== row.deleteDate
                    ) {
                        append(row.guid, row.chatGuid, "deleted", row.deleteDate);
                    }
                }
                for (const row of observation.restored) {
                    const previous = read.get(row.guid) as CurrentRow | undefined;
                    if (previous) this.#validateCurrent(previous, authority);
                    // A proof captured for an earlier state must not resurrect a newer deletion.
                    if (
                        previous?.kind === "deleted" &&
                        previous.sequence === row.sequence &&
                        previous.chat_guid === row.chatGuid
                    ) {
                        append(row.guid, row.chatGuid, "restored", null);
                    }
                }
                if (events.length > 0)
                    sqlite
                        .prepare("UPDATE message_state_authority SET head=?,head_hash=? WHERE singleton=1")
                        .run(authority.head, authority.head_hash);
                return { authority, events };
            })
            .immediate();
        if (result.events.length > 0) this.#publishAuthority(result.authority);
        return result.events;
    }

    readPage(owner: string, cursor: string | null): MessageStatePage {
        const outcome = this.#connection.sqlite
            .transaction(
                (): { kind: "page"; page: MessageStatePage } | { kind: "rotated"; authority: AuthorityRow } => {
                    const authority = this.#trustedAuthority();
                    let position: MessageStateCheckpoint;
                    if (cursor === null) {
                        if (authority.pruned_through !== 0n) throw repairRequired();
                        position = {
                            ledgerEpoch: authority.ledger_epoch,
                            providerEpoch: authority.provider_epoch,
                            sequence: 0n,
                            sequenceHash: authority.floor_hash,
                            boundary: authority.head,
                            boundaryHash: authority.head_hash
                        };
                    } else {
                        const parsed = decodeMessageStateCursor(owner, cursor, authority.cursor_key);
                        if (
                            !parsed ||
                            parsed.ledgerEpoch !== authority.ledger_epoch ||
                            parsed.providerEpoch !== authority.provider_epoch
                        )
                            throw repairRequired();
                        // Only an authenticated cursor for this exact authority can prove rollback.
                        // Retention alone cannot: discarded hashes are no longer available to compare.
                        const rollbackProven =
                            parsed.boundary > authority.head ||
                            (parsed.sequence >= authority.pruned_through &&
                                this.#hashAt(parsed.sequence, authority) !== parsed.sequenceHash) ||
                            (parsed.boundary >= authority.pruned_through &&
                                this.#hashAt(parsed.boundary, authority) !== parsed.boundaryHash);
                        if (rollbackProven) {
                            return {
                                kind: "rotated",
                                authority: this.#reset(authority.provider_epoch, authority.source_identity_hash)
                            };
                        }
                        if (parsed.sequence < authority.pruned_through) throw repairRequired();
                        position =
                            parsed.sequence === parsed.boundary
                                ? { ...parsed, boundary: authority.head, boundaryHash: authority.head_hash }
                                : parsed;
                    }
                    const rows = this.#connection.sqlite
                        .prepare(
                            `SELECT * FROM message_state_events
                WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?`
                        )
                        .safeIntegers()
                        .all(position.sequence, position.boundary, MESSAGE_STATE_PAGE_SIZE) as EventRow[];
                    const pending = position.boundary - position.sequence;
                    const expected = Number(
                        pending < BigInt(MESSAGE_STATE_PAGE_SIZE) ? pending : BigInt(MESSAGE_STATE_PAGE_SIZE)
                    );
                    if (rows.length !== expected) throw unavailable();
                    let previousHash = position.sequenceHash;
                    let sequence = position.sequence;
                    for (const row of rows) {
                        this.#validateEvent(row, authority);
                        if (row.sequence !== sequence + 1n || row.previous_hash !== previousHash) throw unavailable();
                        sequence = row.sequence;
                        previousHash = row.hash;
                    }
                    if (sequence === position.boundary && previousHash !== position.boundaryHash) throw unavailable();
                    const next = { ...position, sequence, sequenceHash: previousHash };
                    return {
                        kind: "page",
                        page: {
                            version: 1,
                            provider: "imessage",
                            providerEpoch: authority.provider_epoch,
                            ledgerEpoch: authority.ledger_epoch,
                            events: rows.map(eventWire),
                            cursor: encodeMessageStateCursor(owner, next, authority.cursor_key),
                            hasMore: sequence < position.boundary,
                            sequence: sequence.toString(),
                            boundary: position.boundary.toString(),
                            prunedThrough: authority.pruned_through.toString()
                        }
                    };
                }
            )
            .immediate();
        // Throwing inside the SQL callback would undo the reset. Persist its independent witness
        // first; a failed witness commit quarantines the instance instead of returning a checkpoint.
        if (outcome.kind === "rotated") {
            this.#publishAuthority(outcome.authority);
            throw repairRequired();
        }
        return outcome.page;
    }

    checkpointAtHead(owner: string): string {
        const authority = this.#trustedAuthority();
        if (this.#hashAt(authority.head, authority) !== authority.head_hash) throw unavailable();
        return encodeMessageStateCursor(
            owner,
            {
                ledgerEpoch: authority.ledger_epoch,
                providerEpoch: authority.provider_epoch,
                sequence: authority.head,
                sequenceHash: authority.head_hash,
                boundary: authority.head,
                boundaryHash: authority.head_hash
            },
            authority.cursor_key
        );
    }

    /** Explicit owner operation only; no timer or default retention duration calls this method. */
    pruneThrough(
        sequence: bigint,
        maxRows = MESSAGE_STATE_PAGE_SIZE,
        expectedAuthority?: Pick<MessageStateAuthority, "ledgerEpoch" | "providerEpoch" | "head">
    ): { prunedThrough: string; removed: number } {
        if (
            !messageStateInteger(sequence) ||
            !Number.isSafeInteger(maxRows) ||
            maxRows < 1 ||
            maxRows > MESSAGE_STATE_PAGE_SIZE
        )
            throw new TypeError("invalid prune boundary");
        const result = this.#connection.sqlite
            .transaction(() => {
                const authority = this.#trustedAuthority();
                if (
                    expectedAuthority &&
                    (expectedAuthority.ledgerEpoch !== authority.ledger_epoch ||
                        expectedAuthority.providerEpoch !== authority.provider_epoch ||
                        expectedAuthority.head !== authority.head.toString())
                )
                    throw repairRequired();
                if (sequence > authority.head) throw repairRequired();
                const through =
                    sequence < authority.pruned_through + BigInt(maxRows)
                        ? sequence
                        : authority.pruned_through + BigInt(maxRows);
                if (through <= authority.pruned_through) return { authority, removed: 0 };
                const floorHash = this.#hashAt(through, authority);
                const removed = this.#connection.sqlite
                    .prepare("DELETE FROM message_state_events WHERE sequence <= ?")
                    .run(through).changes;
                if (BigInt(removed) !== through - authority.pruned_through) throw unavailable();
                this.#connection.sqlite
                    .prepare("UPDATE message_state_authority SET pruned_through=?,floor_hash=? WHERE singleton=1")
                    .run(through, floorHash);
                authority.pruned_through = through;
                authority.floor_hash = floorHash;
                return { authority, removed };
            })
            .immediate();
        if (result.removed > 0) this.#publishAuthority(result.authority);
        return { prunedThrough: result.authority.pruned_through.toString(), removed: result.removed };
    }

    #reset(providerEpoch: string, sourceHash: string): AuthorityRow {
        const ledgerEpoch = randomUUID();
        const genesis = hash(JSON.stringify(["message-state-v1", ledgerEpoch, providerEpoch]));
        const row: AuthorityRow = {
            ledger_epoch: ledgerEpoch,
            provider_epoch: providerEpoch,
            cursor_key: randomBytes(32).toString("hex"),
            source_identity_hash: sourceHash,
            head: 0n,
            head_hash: genesis,
            pruned_through: 0n,
            floor_hash: genesis
        };
        this.#connection.sqlite.exec("DELETE FROM message_state_events; DELETE FROM message_state_current;");
        this.#connection.sqlite
            .prepare(
                `INSERT OR REPLACE INTO message_state_authority
            (singleton,ledger_epoch,provider_epoch,cursor_key,source_identity_hash,head,head_hash,pruned_through,floor_hash)
            VALUES(1,?,?,?,?,?,?,?,?)`
            )
            .run(
                row.ledger_epoch,
                row.provider_epoch,
                row.cursor_key,
                row.source_identity_hash,
                row.head,
                row.head_hash,
                row.pruned_through,
                row.floor_hash
            );
        return row;
    }

    #readAuthority(required = true): AuthorityRow | null {
        const row = this.#connection.sqlite
            .prepare("SELECT * FROM message_state_authority WHERE singleton=1")
            .safeIntegers()
            .get() as AuthorityRow | undefined;
        if (!row) {
            if (required) throw unavailable();
            return null;
        }
        if (
            [
                row.ledger_epoch,
                row.provider_epoch,
                row.cursor_key,
                row.source_identity_hash,
                row.head_hash,
                row.floor_hash
            ].some(value => typeof value !== "string") ||
            !MESSAGE_STATE_EPOCH.test(row.ledger_epoch) ||
            !MESSAGE_STATE_EPOCH.test(row.provider_epoch) ||
            !MESSAGE_STATE_HASH.test(row.cursor_key) ||
            !MESSAGE_STATE_HASH.test(row.source_identity_hash) ||
            !MESSAGE_STATE_HASH.test(row.head_hash) ||
            !MESSAGE_STATE_HASH.test(row.floor_hash) ||
            !messageStateInteger(row.head) ||
            !messageStateInteger(row.pruned_through) ||
            row.pruned_through > row.head
        )
            throw unavailable();
        return row;
    }
    #trustedAuthority(): AuthorityRow {
        if (this.#quarantined || !this.#accepted) throw unavailable();
        const row = this.#readAuthority()!;
        if (!sameAnchor(this.#accepted, witnessAnchor(row))) throw unavailable();
        return row;
    }
    #publishAuthority(row: AuthorityRow): void {
        const anchor = witnessAnchor(row);
        try {
            this.#witness?.commit(anchor);
        } catch {
            this.#quarantined = true;
            throw unavailable();
        }
        this.#accepted = anchor;
    }
    #hashAt(sequence: bigint, authority: AuthorityRow): string {
        if (sequence === authority.pruned_through) return authority.floor_hash;
        if (sequence < authority.pruned_through || sequence > authority.head) throw repairRequired();
        const row = this.#connection.sqlite
            .prepare("SELECT * FROM message_state_events WHERE sequence=?")
            .safeIntegers()
            .get(sequence) as EventRow | undefined;
        if (!row) throw unavailable();
        this.#validateEvent(row, authority);
        return row.hash;
    }
    #validateEvent(row: EventRow, authority: AuthorityRow): void {
        if (
            !messageStateInteger(row.sequence) ||
            row.sequence === 0n ||
            !MESSAGE_STATE_EPOCH.test(row.event_id) ||
            !validIdentity(row.guid, row.chat_guid) ||
            !MESSAGE_STATE_HASH.test(row.previous_hash) ||
            !MESSAGE_STATE_HASH.test(row.hash) ||
            (row.kind !== "deleted" && row.kind !== "restored") ||
            (row.kind === "deleted" ? !messageStateInteger(row.delete_date) : row.delete_date !== null) ||
            eventHash(row, authority) !== row.hash
        )
            throw unavailable();
    }
    #validateCurrent(row: CurrentRow, authority: AuthorityRow): void {
        if (
            !validIdentity(row.guid, row.chat_guid) ||
            !messageStateInteger(row.sequence) ||
            row.sequence === 0n ||
            (row.kind !== "deleted" && row.kind !== "restored") ||
            (row.kind === "deleted" ? !messageStateInteger(row.delete_date) : row.delete_date !== null) ||
            row.sequence > authority.head ||
            !MESSAGE_STATE_HASH.test(row.state_hash) ||
            row.state_hash !== currentHash(row, authority) ||
            (row.sequence > authority.pruned_through &&
                (row.event_sequence !== row.sequence ||
                    row.event_guid !== row.guid ||
                    row.event_chat_guid !== row.chat_guid ||
                    row.event_kind !== row.kind ||
                    row.event_delete_date !== row.delete_date))
        )
            throw unavailable();
    }
}

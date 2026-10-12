import assert from "node:assert/strict";
import { test } from "node:test";
import {
    IMessageGroupLeaveInvalidTargetError,
    IMessageGroupLeaveUnavailableError,
    proveExistingIMessageGroupLeaveRoster
} from "../src/private-api/IMessageGroupLeaver";
import {
    IMessageGroupParticipantAddInvalidTargetError,
    IMessageGroupParticipantAddUnavailableError,
    proveExistingIMessageGroupParticipantRoster
} from "../src/private-api/IMessageGroupParticipantAdder";
import {
    IMessageGroupParticipantRemoveInvalidTargetError,
    IMessageGroupParticipantRemoveUnavailableError,
    proveExistingIMessageGroupParticipantRemovalRoster
} from "../src/private-api/IMessageGroupParticipantRemover";
import {
    assertExistingIMessageGroupPhotoTarget,
    IMessageGroupPhotoInvalidTargetError,
    IMessageGroupPhotoUnavailableError
} from "../src/private-api/IMessageGroupPhotoSender";

// Before Gator adds a group participant, removes one, leaves a group, or sets or removes a group
// photo, one of four checks in src/private-api reads the group's chat row from chat.db. Each check
// goes on to read the group's participants only when the row is exactly the group the request
// names: the same guid (letter case included), service "iMessage", and style 43 as a number. This
// table pins what each check does when the row is not exactly right or chat.db cannot be read.

// chat.style values in Apple's chat.db. Written out here, so this test does not share a constant
// with the code it checks.
const GROUP = 43;
const ONE_TO_ONE = 45;

const GROUP_CHAT = "iMessage;+;chat-example";
const CHAT_ROWID = 7;
// Three iMessage participants: enough for all four checks (removing one needs at least three).
const PARTICIPANTS: Record<string, unknown>[] = [
    { id: "+15550000001", service: "iMessage" },
    { id: "+15550000002", service: "iMessage" },
    { id: "member@example.com", service: "iMessage" }
];

interface GroupChatReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
}

interface GroupCheck {
    name: string;
    check: (reader: GroupChatReader, chatGuid: string) => unknown;
    /** The check's 400 error: the request does not name exactly an iMessage group. */
    invalidTarget: new () => Error;
    /** The check's 503 error: the check cannot be made right now. */
    unavailable: new () => Error;
}

const CHECKS: GroupCheck[] = [
    {
        name: "proveExistingIMessageGroupParticipantRoster (add a participant)",
        check: proveExistingIMessageGroupParticipantRoster,
        invalidTarget: IMessageGroupParticipantAddInvalidTargetError,
        unavailable: IMessageGroupParticipantAddUnavailableError
    },
    {
        name: "proveExistingIMessageGroupParticipantRemovalRoster (remove a participant)",
        check: proveExistingIMessageGroupParticipantRemovalRoster,
        invalidTarget: IMessageGroupParticipantRemoveInvalidTargetError,
        unavailable: IMessageGroupParticipantRemoveUnavailableError
    },
    {
        name: "proveExistingIMessageGroupLeaveRoster (leave the group)",
        check: proveExistingIMessageGroupLeaveRoster,
        invalidTarget: IMessageGroupLeaveInvalidTargetError,
        unavailable: IMessageGroupLeaveUnavailableError
    },
    {
        name: "assertExistingIMessageGroupPhotoTarget (set or remove the group photo)",
        check: assertExistingIMessageGroupPhotoTarget,
        invalidTarget: IMessageGroupPhotoInvalidTargetError,
        unavailable: IMessageGroupPhotoUnavailableError
    }
];

/** The chat.db row that is exactly the requested group. Five failure kinds below change one field. */
function exactGroup(changes: Record<string, unknown> = {}): Record<string, unknown> {
    return { ROWID: CHAT_ROWID, guid: GROUP_CHAT, service_name: "iMessage", style: GROUP, ...changes };
}

interface FailureKind {
    name: string;
    /** What the fake chat.db returns (or throws) for the requested chat. */
    readChat: () => Record<string, unknown> | undefined;
    expected: "invalidTarget" | "unavailable";
}

const FAILURE_KINDS: FailureKind[] = [
    {
        name: "chat.db cannot be read",
        readChat: () => {
            throw new Error("database is locked");
        },
        expected: "unavailable"
    },
    {
        name: "the chat is unknown",
        readChat: () => undefined,
        expected: "invalidTarget"
    },
    {
        name: "the chat is an SMS chat",
        readChat: () => exactGroup({ service_name: "SMS" }),
        expected: "invalidTarget"
    },
    {
        name: "the chat is a one-to-one chat",
        readChat: () => exactGroup({ style: ONE_TO_ONE }),
        expected: "invalidTarget"
    },
    {
        name: "the chat guid differs only in letter case",
        readChat: () => exactGroup({ guid: GROUP_CHAT.toUpperCase() }),
        expected: "invalidTarget"
    },
    // The style must be the number itself. Number() turns these two into 43, so a check that
    // converted the style with Number() would accept them.
    {
        name: "the chat style is 43 written as text",
        readChat: () => exactGroup({ style: String(GROUP) }),
        expected: "invalidTarget"
    },
    {
        name: "the chat style is 43 as a bigint",
        readChat: () => exactGroup({ style: BigInt(GROUP) }),
        expected: "invalidTarget"
    }
];

/** A fake chat.db that answers `readChat` for the chat row and records every read. */
function fakeChatDb(readChat: () => Record<string, unknown> | undefined) {
    const chatReads: string[] = [];
    const participantReads: number[][] = [];
    const reader: GroupChatReader = {
        getChatByGuid: guid => {
            chatReads.push(guid);
            return readChat();
        },
        getParticipants: chatRowIds => {
            participantReads.push(chatRowIds);
            return new Map([[CHAT_ROWID, PARTICIPANTS]]);
        }
    };
    return { reader, chatReads, participantReads };
}

for (const group of CHECKS) {
    test(`${group.name} reads the participants only of the exact iMessage group`, async t => {
        // The exact row passes the check, so in the cases below the chat row is the only thing
        // that changes.
        await t.test("the exact group row goes on to read its participants", () => {
            const chatDb = fakeChatDb(() => exactGroup());
            assert.doesNotThrow(() => group.check(chatDb.reader, GROUP_CHAT));
            assert.deepEqual(chatDb.chatReads, [GROUP_CHAT]);
            assert.deepEqual(chatDb.participantReads, [[CHAT_ROWID]]);
        });

        for (const kind of FAILURE_KINDS) {
            await t.test(kind.name, () => {
                const chatDb = fakeChatDb(kind.readChat);
                assert.throws(() => group.check(chatDb.reader, GROUP_CHAT), group[kind.expected]);
                assert.deepEqual(chatDb.chatReads, [GROUP_CHAT], "chat.db is asked for the requested chat");
                assert.deepEqual(chatDb.participantReads, [], "the participants are never read");
            });
        }
    });
}

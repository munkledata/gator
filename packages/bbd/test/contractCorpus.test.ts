import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { Operation } from "../src/api/Operation";
import { OperationRegistry } from "../src/api/registry";
import { TestBackendHost } from "./support/TestBackendHost";

// A fixed validation corpus: today's answer of every registered operation's input and output
// schemas for a fixed list of values. Its table is pinned by one digest, so a schema refactor or a
// Zod upgrade can show that it changes no answer, or exactly which answers it changes.
//
// Every operation's input schema gets three whole inputs: {}, null and []. Each declared example's
// input and output are then checked as declared, and again with one place in them changed at a time:
// removed, set to null, replaced by each probe from probesFor(), and, for a string, padded to find
// the longest length the schema accepts, once with "x" and once with U+1F600 (an emoji: one code
// point, two UTF-16 units), so the table also shows which unit each length limit counts. The seven
// routes in MESSAGE_ROUTE_SEEDS, whose responses carry full message objects, also check the fixed
// seed message below the same way. An operation with no declared example and no seed gets only the
// three whole-input rows, and a place that no example or seed contains is not covered.
//
// One change at a time cannot reach a value that a cross-field rule ties to another place (formatted
// text and its style runs; an attachment GUID and the part topology), so those values' own string
// rules do not show here. readOperations.test.ts tests the U+FEFF and lone-surrogate cases for them
// directly.

type Path = readonly (string | number)[];
type ParseResult =
    { success: true; data: unknown } | { success: false; error: { issues: readonly { code: string }[] } };
type Check = (value: unknown) => Promise<ParseResult>;

const MISSING = Symbol("missing");
const GUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The padded-length search stops here, so a string with no limit stays quick to check. */
const LONGEST_LENGTH_CHECKED = 1_048_576;
/** U+1F600: one code point, written in UTF-16 as two units (a surrogate pair). */
const ASTRAL_PAD = String.fromCodePoint(0x1f600);

// The declared examples leave out most optional message fields (formatted text, edit history, part
// topology, attachments, link previews), so the seven message routes also check this message.
// Keys follow the schemas' order, so the schemas return it unchanged.
const SEED_HANDLE = { address: "+15551234567", country: "US", uncanonicalizedId: null, service: "iMessage" };
const SEED_MESSAGE = {
    guid: "seed-message-guid",
    providerEpoch: "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4",
    tempGuid: "seed-temp-guid",
    attemptGuid: "00000000-0000-4000-8000-000000000001",
    clientAttemptGeneration: 1,
    originalROWID: 7,
    text: "Hello",
    attributedBody: [{ string: "Hello", runs: [{ range: [0, 5], attributes: { __kIMTextBoldAttributeName: 1 } }] }],
    subject: null,
    dateCreated: 1_800_000_000_000,
    dateRead: null,
    dateDelivered: 1_800_000_000_050,
    dateEdited: 1_800_000_000_100,
    dateRetracted: null,
    isFromMe: true,
    isDelivered: true,
    isRead: false,
    isSent: true,
    wasDeliveredQuietly: false,
    didNotifyRecipient: false,
    isAudioMessage: false,
    itemType: 0,
    groupTitle: null,
    groupActionType: 0,
    associatedMessageGuid: null,
    associatedMessageType: null,
    associatedMessageEmoji: null,
    balloonBundleId: null,
    expressiveSendStyleId: null,
    threadOriginatorGuid: null,
    threadOriginatorPart: null,
    partCount: 2,
    messagePartTopology: {
        complete: true,
        originalPartIndexes: [0, 1],
        currentParts: [
            { index: 0, kind: "text" },
            { index: 1, kind: "attachment", attachmentGuids: ["seed-attachment-guid"] }
        ],
        attachmentOwnership: [{ attachmentGuid: "seed-attachment-guid", partIndex: 1 }]
    },
    messageSummaryInfo: { editedParts: { 0: [{ date: 1_800_000_000_100, text: "Helo" }] }, retractedParts: [] },
    isScheduled: false,
    payloadData: {
        urlData: [
            {
                url: "https://example.com/",
                originalUrl: "https://example.com/",
                title: "Example",
                summary: null,
                siteName: null,
                itemType: null,
                imageUrl: null,
                iconUrl: null,
                videoUrl: null
            }
        ]
    },
    attachments: [
        {
            guid: "seed-attachment-guid",
            uti: "public.jpeg",
            mimeType: "image/jpeg",
            transferName: "photo.jpg",
            totalBytes: 1024,
            isSticker: false,
            hideAttachment: false,
            height: 480,
            width: 640
        }
    ],
    handle: SEED_HANDLE
};
const SEED_CHAT = {
    guid: "iMessage;-;+15551234567",
    chatIdentifier: "+15551234567",
    displayName: "Example Chat",
    style: 45,
    isArchived: false,
    groupId: null,
    participants: [SEED_HANDLE]
};
const SEED_CHAT_WITH_MESSAGE = {
    ...SEED_CHAT,
    lastMessage: SEED_MESSAGE,
    backgroundChannelGuid: null,
    lastReadMessageTimestamp: 1_800_000_000_000
};
const MESSAGE_ROUTE_SEEDS = new Map<string, unknown>([
    ["get-chats", { chats: [SEED_CHAT_WITH_MESSAGE] }],
    ["get-chat", { chat: SEED_CHAT_WITH_MESSAGE }],
    ["get-chat-messages", { messages: [SEED_MESSAGE] }],
    ["query-messages", { messages: [SEED_MESSAGE] }],
    ["search-messages", { messages: [SEED_MESSAGE] }],
    ["search-messages-bounded", { messages: [{ ...SEED_MESSAGE, chats: [SEED_CHAT], chatGuid: SEED_CHAT.guid }] }],
    ["get-message-state-message", { message: SEED_MESSAGE }]
]);

/** The fixed probes for one place in a value, chosen by the JSON type of what is there now. */
function probesFor(value: unknown): [label: string, replacement: unknown][] {
    if (typeof value === "string") {
        const probes: [string, unknown][] = [
            ["empty string", ""],
            ["U+FEFF first", `\uFEFF${value}`],
            ["lone surrogate last", `${value}\uD800`],
            ["number 1", 1]
        ];
        if (GUID_SHAPE.test(value)) {
            probes.push(
                ["all-zero GUID", "00000000-0000-0000-0000-000000000000"],
                ["uppercase version-4 GUID", "F47AC10B-58CC-4372-A567-0E02B2C3D479"],
                ["GUID with version digit d", "6f9619ff-8b86-d011-b42d-00c04fc964ff"]
            );
        }
        return probes;
    }
    if (typeof value === "number") {
        return [
            ["-1", -1],
            ["0", 0],
            ["1.5", 1.5],
            ["2**53", 2 ** 53],
            // JSON.parse turns an overflowing literal such as 1e999 into Infinity.
            ["Infinity", Number.POSITIVE_INFINITY],
            ["-Infinity", Number.NEGATIVE_INFINITY],
            ['string "1"', "1"],
            ['string "Infinity"', "Infinity"]
        ];
    }
    if (typeof value === "boolean") {
        return [['string "true"', "true"]];
    }
    if (value === null) {
        return [
            ['string "x"', "x"],
            ["number 1", 1]
        ];
    }
    if (Array.isArray(value)) {
        return [
            ["empty array", []],
            ['string "x"', "x"]
        ];
    }
    return [
        ["extra key", { ...(value as object), corpusExtraKey: "x" }],
        ['string "x"', "x"]
    ];
}

/** Every place in a JSON value, the value itself first, depth first in the value's own key order. */
function places(value: unknown, path: Path = []): [Path, unknown][] {
    const found: [Path, unknown][] = [[path, value]];
    if (Array.isArray(value)) {
        value.forEach((item, index) => found.push(...places(item, [...path, index])));
    } else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) found.push(...places(item, [...path, key]));
    }
    return found;
}

/** A copy of `root` with the value at `path` replaced, or deleted for MISSING. */
function replacedAt(root: unknown, path: Path, replacement: unknown): unknown {
    if (path.length === 0) return replacement;
    const copy = structuredClone(root) as Record<string | number, unknown>;
    let parent = copy;
    for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
    const last = path[path.length - 1]!;
    if (replacement === MISSING) delete parent[last];
    else parent[last] = replacement;
    return copy;
}

async function parse(check: Check, value: unknown): Promise<ParseResult | "throws"> {
    try {
        return await check(value);
    } catch {
        return "throws";
    }
}

/**
 * "accept"; "accept, normalized <hash>" when the schema returns something else (for example with a
 * key stripped, a string turned into a number, or keys in another order); "reject <Zod issue
 * codes>", the codes executeOperation also logs for an output failure; or "throws".
 */
async function verdict(check: Check, value: unknown): Promise<string> {
    const result = await parse(check, value);
    if (result === "throws") return "throws";
    if (!result.success) return `reject ${[...new Set(result.error.issues.map(issue => issue.code))].join(",")}`;
    const returned = JSON.stringify(result.data);
    if (returned === JSON.stringify(value)) return "accept";
    return `accept, normalized ${createHash("sha256").update(returned).digest("hex").slice(0, 12)}`;
}

/**
 * The longest string the schema accepts at this place when the string there is padded with `pad`,
 * counted in code points (so each U+1F600 counts once): double the length until a rejection, then
 * halve the gap. The steps are fixed, so the answer is the same on every run. Where acceptance does
 * not simply stop at one length (a GUID or another fixed format, for example) the number is still a
 * stable fingerprint, just not a limit.
 */
async function longestPadded(check: Check, root: unknown, path: Path, text: string, pad: string): Promise<string> {
    const textLength = [...text].length;
    const accepts = async (length: number): Promise<boolean> => {
        const result = await parse(check, replacedAt(root, path, text + pad.repeat(length - textLength)));
        return result !== "throws" && result.success;
    };
    let good = textLength;
    let bad: number | undefined;
    while (bad === undefined) {
        if (good >= LONGEST_LENGTH_CHECKED) return `${LONGEST_LENGTH_CHECKED} or more`;
        const next = Math.min(Math.max(good * 2, good + 1), LONGEST_LENGTH_CHECKED);
        if (await accepts(next)) good = next;
        else bad = next;
    }
    while (bad - good > 1) {
        const middle = Math.floor((good + bad) / 2);
        if (await accepts(middle)) good = middle;
        else bad = middle;
    }
    return String(good);
}

/** One value's rows: the value as declared, then each change at each place in it. */
async function valueRows(check: Check, root: unknown): Promise<string[]> {
    const rows = [`[]\tas declared\t${await verdict(check, root)}`];
    for (const [path, value] of places(root)) {
        const where = JSON.stringify(path);
        const changes: [string, unknown][] = [];
        // "missing" removes an object's key; it is not tried on an array item or the whole value.
        if (typeof path[path.length - 1] === "string") changes.push(["missing", MISSING]);
        if (value !== null) changes.push(["null", null]);
        changes.push(...probesFor(value));
        for (const [label, replacement] of changes) {
            rows.push(`${where}\t${label}\t${await verdict(check, replacedAt(root, path, replacement))}`);
        }
        if (typeof value === "string") {
            rows.push(`${where}\tlongest "x"-padded length\t${await longestPadded(check, root, path, value, "x")}`);
            rows.push(
                `${where}\tlongest U+1F600-padded length\t${await longestPadded(check, root, path, value, ASTRAL_PAD)}`
            );
        }
    }
    return rows;
}

test("every operation's validation answers for a fixed corpus match the reviewed table", async t => {
    // To review a deliberate change, dump the table before and after the change, diff the two
    // files, and only then update the digest. From packages/bbd:
    //   BBD_CONTRACT_CORPUS_DUMP=/tmp/corpus-before.tsv npx tsx --test test/contractCorpus.test.ts
    // (use an absolute path: the file is written relative to the test's working directory).
    // A real composed daemon registers the operations, so the table covers every one of them. The
    // spy on OperationRegistry.prototype.register collects each operation as the daemon registers
    // it, without changing daemon code; t.mock puts the original method back when the test ends.
    const register = t.mock.method(OperationRegistry.prototype, "register");
    const host = await TestBackendHost.create();
    await host.close();
    const operations = register.mock.calls
        .map(call => call.arguments[0] as Operation)
        .sort((left, right) => (left.name < right.name ? -1 : 1));

    const rows = ["operation\tside\tvalue\tplace\tprobe\tanswer"];
    for (const operation of operations) {
        // The same parse calls executeOperation makes before and after the handler runs.
        const input: Check = async value => operation.input.safeParse(value);
        const output: Check = value => operation.outputSchema.safeParseAsync(value);
        const values: [side: string, check: Check, name: string, value: unknown][] = [];
        for (const example of operation.examples ?? []) {
            values.push(
                ["input", input, example.name, example.input],
                ["output", output, example.name, example.output]
            );
        }
        if (MESSAGE_ROUTE_SEEDS.has(operation.name)) {
            values.push(["output", output, "seed message", MESSAGE_ROUTE_SEEDS.get(operation.name)]);
        }

        for (const [label, value] of [
            ["empty object", {}],
            ["null", null],
            ["empty array", []]
        ] as const) {
            rows.push(`${operation.name}\tinput\twhole input\t[]\t${label}\t${await verdict(input, value)}`);
        }
        for (const [side, check, name, value] of values) {
            for (const row of await valueRows(check, value)) rows.push(`${operation.name}\t${side}\t${name}\t${row}`);
        }
    }

    const table = `${rows.join("\n")}\n`;
    const dumpPath = process.env.BBD_CONTRACT_CORPUS_DUMP;
    if (dumpPath) writeFileSync(dumpPath, table);
    const digest = createHash("sha256").update(table).digest("hex");
    assert.equal(
        digest,
        "209feac35fbfe031d78f58b651556e49a9d875a70839d4ca839d99bd4c3665fd",
        `the validation corpus answers changed (digest ${digest}); review a BBD_CONTRACT_CORPUS_DUMP diff before updating it`
    );
});

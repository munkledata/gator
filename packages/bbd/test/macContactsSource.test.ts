import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MacContactsSource, type MacContactsApi } from "../src/contacts/MacContactsSource";

type NativeRecord = Record<string, unknown>;

function fakeNative(read: (properties: string[]) => unknown, getAuthStatus: () => unknown = () => "Authorized") {
    const calls: string[][] = [];
    const events = new EventEmitter();
    let authChecks = 0;
    let listening = false;
    let loads = 0;
    let setupCalls = 0;
    const api: MacContactsApi = {
        listener: {
            isListening() {
                return listening;
            },
            setup() {
                if (listening) throw new Error("An observer is already observing");
                setupCalls += 1;
                listening = true;
            },
            on(event, callback) {
                events.on(event, callback);
            }
        },
        getAuthStatus() {
            authChecks += 1;
            return getAuthStatus();
        },
        getAllContacts(properties) {
            calls.push([...properties]);
            return read(properties);
        }
    };
    return {
        calls,
        get loads() {
            return loads;
        },
        get authChecks() {
            return authChecks;
        },
        get setupCalls() {
            return setupCalls;
        },
        emitContactChanged(beforeEmit?: () => void) {
            if (!listening) return false;
            beforeEmit?.();
            events.emit("contact-changed");
            return true;
        },
        load: () => {
            loads += 1;
            return api;
        }
    };
}

const THUMB_1 = Buffer.from("thumbnail-one");
const THUMB_2 = Buffer.from("thumbnail-two");
const FULL_1 = Buffer.from("full-one");
const FULL_2 = Buffer.from("full-two");

function records(
    thumb1: Buffer = THUMB_1,
    thumb2: Buffer = THUMB_2,
    full1: Buffer = FULL_1,
    full2: Buffer = FULL_2
): NativeRecord[] {
    return [
        {
            identifier: "c1",
            firstName: "Alice",
            lastName: "Smith",
            phoneNumbers: [{ value: "+15551234567" }],
            emailAddresses: ["alice@example.com"],
            contactThumbnailImage: thumb1,
            contactImage: full1
        },
        {
            identifier: "c2",
            organizationName: "Blue Bubbles",
            phoneNumbers: [],
            emailAddresses: [],
            contactThumbnailImage: thumb2,
            contactImage: full2
        }
    ];
}

test("MacContactsSource indexes both image sizes from one native scan", async () => {
    const native = fakeNative(() => records());
    const source = new MacContactsSource(native.load);

    const contacts = await source.getAllContacts();
    assert.equal(native.loads, 1, "the lazy native addon should be loaded once");
    assert.equal(native.setupCalls, 1, "the native change observer should be installed once");
    assert.deepEqual(native.calls, [["contactThumbnailImage", "contactImage"]]);
    assert.equal(contacts[0]?.displayName, "Alice Smith");
    assert.deepEqual(contacts[0]?.phoneNumbers, ["+15551234567"]);
    assert.equal(contacts[0]?.avatarEtag, createHash("sha1").update(THUMB_1).digest("hex"));

    assert.deepEqual(await source.getAvatar("c1", "thumb"), THUMB_1);
    assert.deepEqual(await source.getAvatar("c2", "thumb"), THUMB_2);
    assert.deepEqual(
        native.calls,
        [["contactThumbnailImage", "contactImage"]],
        "thumbnail lookups must not rescan Contacts"
    );

    assert.deepEqual(await source.getAvatar("c1", "full"), FULL_1);
    assert.deepEqual(await source.getAvatar("c2", "full"), FULL_2);
    assert.equal(await source.getAvatar("missing", "full"), null);
    assert.deepEqual(
        native.calls,
        [["contactThumbnailImage", "contactImage"]],
        "all avatar lookups should share the list's one indexed native scan"
    );
});

test("the native observer is installed once across sources sharing the addon", async () => {
    const native = fakeNative(() => records());
    const first = new MacContactsSource(native.load);
    const second = new MacContactsSource(native.load);

    await first.getAllContacts();
    await second.getAllContacts();

    assert.equal(native.setupCalls, 1, "isListening must prevent the addon's double-observer error");
});

test("a native contact-change event invalidates the addon's snapshot and both image indexes", async () => {
    let current = records();
    let nativeSnapshot: NativeRecord[] | null = null;
    const native = fakeNative(() => {
        if (nativeSnapshot === null) nativeSnapshot = current;
        return nativeSnapshot;
    });
    const source = new MacContactsSource(native.load);

    const initial = await source.getAllContacts();
    assert.equal(initial[0]?.avatarEtag, createHash("sha1").update(THUMB_1).digest("hex"));

    const changedThumb = Buffer.from("changed-thumbnail");
    const changedFull = Buffer.from("changed-full");
    current = records(changedThumb, THUMB_2, changedFull, FULL_2);
    const stillNativeCached = await source.getAllContacts();
    assert.equal(stillNativeCached[0]?.avatarEtag, initial[0]?.avatarEtag);

    assert.equal(native.emitContactChanged(() => {
        // Mirrors contacts.mm: contacts_ref.Reset() runs before `contact-changed` emits.
        nativeSnapshot = null;
    }), true);
    assert.deepEqual(await source.getAvatar("c1", "thumb"), changedThumb);
    assert.deepEqual(await source.getAvatar("c1", "full"), changedFull);
    assert.equal(native.setupCalls, 1);
    assert.equal(native.calls.length, 3, "the changed snapshot should be read once and then indexed");
});

test("a successful list refresh atomically replaces both image indexes", async () => {
    let current = records();
    const native = fakeNative(() => current);
    const source = new MacContactsSource(native.load);

    await source.getAllContacts();
    assert.deepEqual(await source.getAvatar("c1", "full"), FULL_1);

    const nextThumb = Buffer.from("new-thumbnail");
    const nextFull = Buffer.from("new-full");
    current = records(nextThumb, THUMB_2, nextFull, FULL_2);
    const refreshed = await source.getAllContacts();

    assert.equal(refreshed[0]?.avatarEtag, createHash("sha1").update(nextThumb).digest("hex"));
    assert.deepEqual(await source.getAvatar("c1", "thumb"), nextThumb);
    assert.deepEqual(await source.getAvatar("c1", "full"), nextFull);
    assert.deepEqual(native.calls, [
        ["contactThumbnailImage", "contactImage"],
        ["contactThumbnailImage", "contactImage"]
    ]);
});

test("native failures reject and leave the last successful image indexes usable", async () => {
    let failure: Error | null = null;
    const native = fakeNative(() => {
        if (failure) throw failure;
        return records();
    });
    const source = new MacContactsSource(native.load);

    await source.getAllContacts();
    await source.getAvatar("c1", "full");
    failure = new Error("Contacts permission denied");

    await assert.rejects(source.getAllContacts(), /Contacts permission denied/);
    assert.deepEqual(await source.getAvatar("c1", "thumb"), THUMB_1);
    assert.deepEqual(await source.getAvatar("c1", "full"), FULL_1);
    assert.equal(native.calls.length, 2, "cached avatars must not retry a failed whole-book scan");
});

test("denied permission rejects before the addon's false empty result can be read", async () => {
    const deniedNative = fakeNative(() => [], () => "Denied");
    const denied = new MacContactsSource(deniedNative.load);

    await assert.rejects(denied.getAllContacts(), /Contacts permission is not authorized \(Denied\)/);
    assert.equal(deniedNative.authChecks, 1);
    assert.equal(deniedNative.calls.length, 0, "permission denial must not be treated as an empty native result");
});

test("revoking permission also blocks already-indexed avatar bytes", async () => {
    let status = "Authorized";
    const native = fakeNative(() => records(), () => status);
    const source = new MacContactsSource(native.load);

    await source.getAllContacts();
    status = "Denied";

    await assert.rejects(source.getAvatar("c1", "thumb"), /Contacts permission is not authorized \(Denied\)/);
    await assert.rejects(source.getAvatar("c1", "full"), /Contacts permission is not authorized \(Denied\)/);
    assert.equal(native.calls.length, 1, "permission checks must not trigger another whole-book scan");
});

test("invalid addon output rejects, while an authorized empty array stays empty and cached", async () => {
    const invalid = new MacContactsSource(fakeNative(() => undefined).load);
    await assert.rejects(invalid.getAllContacts(), /node-mac-contacts returned invalid contact data/);

    const emptyNative = fakeNative(() => []);
    const empty = new MacContactsSource(emptyNative.load);
    assert.deepEqual(await empty.getAllContacts(), []);
    assert.equal(await empty.getAvatar("missing", "thumb"), null);
    assert.deepEqual(
        emptyNative.calls,
        [["contactThumbnailImage", "contactImage"]],
        "an empty index is still a loaded index"
    );
});

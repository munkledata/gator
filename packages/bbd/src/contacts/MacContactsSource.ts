import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { types as utilTypes } from "node:util";
import type { AvatarSize, Contact, ContactsSource } from "./ContactsService";

const nodeRequire = createRequire(import.meta.url);

type NativeContact = Record<string, unknown>;
type OwnDataInspection =
    | { kind: "missing" }
    | { kind: "invalid" }
    | { kind: "data"; value: unknown };

const INVALID_NATIVE_CONTACTS_MESSAGE = "node-mac-contacts returned invalid contact data";
const CONSUMED_NATIVE_CONTACT_FIELDS = Object.freeze([
    "identifier",
    "firstName",
    "lastName",
    "organizationName",
    "nickname",
    "phoneNumbers",
    "emailAddresses",
    "contactThumbnailImage",
    "contactImage"
] as const);

/** The narrow slice of node-mac-contacts used by the production adapter. */
export interface MacContactsListener {
    isListening(): boolean;
    setup(): void;
    on(event: "contact-changed", callback: () => void): unknown;
}

export interface MacContactsApi {
    listener: MacContactsListener;
    getAuthStatus(): unknown;
    getAllContacts(extraProperties: string[]): unknown;
}

export type MacContactsLoader = () => MacContactsApi;

const loadNativeContacts: MacContactsLoader = () => nodeRequire("node-mac-contacts") as MacContactsApi;

function inspectOwnData(record: object, key: PropertyKey): OwnDataInspection {
    try {
        if (utilTypes.isProxy(record)) return { kind: "invalid" };
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (!descriptor) return { kind: "missing" };
        return Object.hasOwn(descriptor, "value")
            ? { kind: "data", value: descriptor.value }
            : { kind: "invalid" };
    } catch {
        return { kind: "invalid" };
    }
}

function asNativeContact(value: unknown): NativeContact {
    if (value === null || typeof value !== "object" || utilTypes.isProxy(value) || Array.isArray(value)) {
        throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
    }

    const snapshot = Object.create(null) as NativeContact;
    for (const field of CONSUMED_NATIVE_CONTACT_FIELDS) {
        const inspected = inspectOwnData(value, field);
        if (inspected.kind === "invalid") throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
        if (inspected.kind === "data") snapshot[field] = inspected.value;
    }
    if (typeof snapshot.identifier !== "string" || snapshot.identifier.length === 0) {
        throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
    }
    return snapshot;
}

function imageFrom(contact: NativeContact, property: "contactThumbnailImage" | "contactImage"): Buffer | null {
    const image = contact[property];
    if (
        image === null ||
        typeof image !== "object" ||
        utilTypes.isProxy(image) ||
        !Buffer.isBuffer(image) ||
        image.length === 0
    ) return null;
    return Buffer.from(image);
}

function stringsFrom(contact: NativeContact, property: "phoneNumbers" | "emailAddresses"): string[] {
    const outer = inspectOwnData(contact, property);
    if (outer.kind === "invalid") throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
    if (outer.kind === "missing") return [];
    if (
        outer.value !== null &&
        (typeof outer.value === "object" || typeof outer.value === "function") &&
        utilTypes.isProxy(outer.value)
    ) throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
    if (!Array.isArray(outer.value)) return [];

    const strings: string[] = [];
    for (let index = 0; index < outer.value.length; index += 1) {
        const inspected = inspectOwnData(outer.value, String(index));
        if (inspected.kind !== "data") throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
        const entry = inspected.value;
        let text: unknown = entry;
        if (entry !== null && typeof entry === "object") {
            const nested = inspectOwnData(entry, "value");
            if (nested.kind === "invalid") throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
            text = nested.kind === "data" ? nested.value : undefined;
        }
        if (typeof text === "string" && text.length > 0) strings.push(text);
    }
    return strings;
}

/**
 * Production contacts backend, wrapping the native `node-mac-contacts`. Loaded via
 * `createRequire` so the bbd core has no compile-time dependency on the addon. The
 * loader remains lazy: machines only touch the native addon when contacts are requested.
 *
 * `node-mac-contacts` has no by-id image lookup. The adapter therefore indexes the
 * thumbnail and full-image bytes from one native read, then indexes both by contact id.
 * This is important because the addon itself caches the first property set it reads: a
 * later request for a different image property can otherwise return the earlier shape.
 * Loading `contactImage` with every list is deliberately heavier than a thumbnail-only
 * list, but it is one native read and the addon already retains that result; this
 * simple tradeoff keeps full-size avatars correct without repeated whole-book scans.
 * A successful list refresh atomically replaces both indexes; a failed refresh leaves the
 * prior snapshot usable while the permission check remains authorized. This avoids one
 * blocking, whole-address-book scan per avatar request.
 */
export class MacContactsSource implements ContactsSource {
    readonly #loadMacContacts: MacContactsLoader;
    #native: MacContactsApi | null = null;
    #thumbnailImages: ReadonlyMap<string, Buffer> | null = null;
    #fullImages: ReadonlyMap<string, Buffer> | null = null;

    constructor(loadMacContacts: MacContactsLoader = loadNativeContacts) {
        this.#loadMacContacts = loadMacContacts;
    }

    #mac(): MacContactsApi {
        if (this.#native === null) {
            const native = this.#loadMacContacts();
            // The addon keeps its first getAllContacts result in a native `contacts_ref`.
            // Its listener clears that reference on CNContactStoreDidChange. Guard setup
            // because the native module is process-wide and throws on a second observer.
            if (!native.listener.isListening()) {
                try {
                    native.listener.setup();
                } catch (error) {
                    // Defend against another consumer winning the setup race. A genuine
                    // setup failure still propagates instead of leaving refresh silently stale.
                    if (!native.listener.isListening()) throw error;
                }
            }
            native.listener.on("contact-changed", () => {
                this.#thumbnailImages = null;
                this.#fullImages = null;
            });
            this.#native = native;
        }
        return this.#native;
    }

    #authorizedMac(): MacContactsApi {
        const mac = this.#mac();
        const status = mac.getAuthStatus();
        if (status !== "Authorized") {
            const detail = typeof status === "string" ? status : "Unknown";
            throw new Error(`Contacts permission is not authorized (${detail})`);
        }
        return mac;
    }

    #readAll(extraProperties: string[]): NativeContact[] {
        // node-mac-contacts returns [] (rather than throwing) when permission is denied.
        // Check first so "denied" cannot masquerade as a genuinely empty address book.
        const raw = this.#authorizedMac().getAllContacts(extraProperties);
        if (
            raw === null ||
            typeof raw !== "object" ||
            utilTypes.isProxy(raw) ||
            !Array.isArray(raw)
        ) {
            throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
        }
        const contacts: NativeContact[] = [];
        for (let index = 0; index < raw.length; index += 1) {
            const inspected = inspectOwnData(raw, String(index));
            if (inspected.kind !== "data") throw new Error(INVALID_NATIVE_CONTACTS_MESSAGE);
            contacts.push(asNativeContact(inspected.value));
        }
        return contacts;
    }

    async getAllContacts(): Promise<Contact[]> {
        // phoneNumbers/emailAddresses are always returned. Request both image properties in
        // the same native read because the addon caches its first requested property shape.
        const raw = this.#readAll(["contactThumbnailImage", "contactImage"]);
        const thumbnails = new Map<string, Buffer>();
        const fullImages = new Map<string, Buffer>();
        const contacts = raw.map((contact): Contact => {
            const id = contact.identifier as string;
            const first = typeof contact.firstName === "string" ? contact.firstName : null;
            const last = typeof contact.lastName === "string" ? contact.lastName : null;
            const displayName =
                [first, last].filter(Boolean).join(" ") ||
                (typeof contact.organizationName === "string" ? contact.organizationName : "") ||
                (typeof contact.nickname === "string" ? contact.nickname : "");
            const thumbnail = imageFrom(contact, "contactThumbnailImage");
            const fullImage = imageFrom(contact, "contactImage");
            if (thumbnail) thumbnails.set(id, thumbnail);
            if (fullImage) fullImages.set(id, fullImage);
            return {
                id,
                displayName,
                firstName: first,
                lastName: last,
                phoneNumbers: stringsFrom(contact, "phoneNumbers"),
                emails: stringsFrom(contact, "emailAddresses"),
                hasAvatar: thumbnail !== null,
                avatarEtag: thumbnail ? createHash("sha1").update(thumbnail).digest("hex") : null
            };
        });

        // Commit only after the entire native result has been validated and mapped. If a
        // permission/addon failure occurs above, existing UI rows can keep using old images.
        this.#thumbnailImages = thumbnails;
        this.#fullImages = fullImages;
        return contacts;
    }

    async getAvatar(id: string, size: AvatarSize): Promise<Buffer | null> {
        // A normal UI request lists contacts first, so this is an O(1) map lookup. Keep direct
        // avatar URLs working by lazily loading once. Cached bytes still recheck the cheap auth
        // status so revoking macOS Contacts permission takes effect without a process restart.
        if (this.#thumbnailImages === null || this.#fullImages === null) {
            await this.getAllContacts();
        } else {
            this.#authorizedMac();
        }
        const images = size === "full" ? this.#fullImages : this.#thumbnailImages;
        return images?.get(id) ?? null;
    }
}

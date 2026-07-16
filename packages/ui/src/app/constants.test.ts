import { describe, it, expect } from "vitest";
import { webhookEventOptions } from "./constants";

// Guard: the webhook picker must only advertise events the server actually emits. Each value here
// has a producer in packages/bbd (chat.db watcher, an explicit emitToAuthed, or a forwarded
// Private-API helper event). If you add an option, add its emitter too — and if you re-add one of
// the KNOWN_DEAD events below (e.g. theme/settings backups in a later batch), wire the producer
// first, then drop it from that list so this test passes deliberately.
describe("webhookEventOptions", () => {
    const values = webhookEventOptions.map(o => o.value);

    // Events that were removed because nothing in the server emits them. Subscribing to any of these
    // fired NOTHING, so the UI must not offer them until a producer exists.
    const KNOWN_DEAD = [
        "scheduled-message-error",
        "server-update",
        "new-findmy-location",
        "hello-world",
        "imessage-alias-removed",
        "theme-backup-created",
        "theme-backup-updated",
        "theme-backup-deleted",
        "settings-backup-created",
        "settings-backup-updated",
        "settings-backup-deleted"
    ];

    it("offers the wildcard plus the live events", () => {
        expect(values).toContain("*");
        // A representative live event from each producer path.
        expect(values).toContain("new-message"); // chat.db watcher
        expect(values).toContain("message-send-error"); // explicit backend emit
        expect(values).toContain("typing-indicator"); // forwarded helper event
        expect(values).toContain("incoming-facetime"); // forwarded FaceTime helper event
    });

    it("does not advertise any producer-less (dead) event", () => {
        for (const dead of KNOWN_DEAD) {
            expect(values, `"${dead}" has no server producer and must not be offered`).not.toContain(dead);
        }
    });

    it("has unique, non-empty values and a label for each", () => {
        expect(new Set(values).size).toBe(values.length);
        for (const opt of webhookEventOptions) {
            expect(opt.value.length).toBeGreaterThan(0);
            expect(opt.label.length).toBeGreaterThan(0);
        }
    });
});

import { describe, it, expect } from "vitest";
import { webhookEventOptions } from "./constants";

// Guard: the webhook picker must only advertise events the server actually emits. Each value here
// has a producer in packages/bbd (chat.db watcher, an explicit emitToAuthed, or a forwarded
// Private-API helper event). If you add an option, add its emitter too — and if you re-add one of
// the KNOWN_DEAD events below (e.g. theme/settings backups in a later batch), wire the producer
// first, then drop it from that list so this test passes deliberately.
//
// This test pins the FULL offered set exactly (see EXPECTED_LIVE_EVENTS). Any drift — a new option
// added or a live one removed — fails here, forcing a deliberate update that says "yes, this event
// has a producer". That is the real enforcement; the KNOWN_DEAD and representative-event checks
// below are extra belt-and-suspenders documentation of specific values.
describe("webhookEventOptions", () => {
    const values = webhookEventOptions.map(o => o.value);

    // The complete, authoritative set of events the UI may advertise. Every entry corresponds to a
    // real server producer today (chat.db watcher, an explicit emitToAuthed, a forwarded Private-API
    // helper event, or a Batch 8 backup emit via buildBackupOperations). Adding a producer-less
    // value to constants.ts without adding it here — or vice versa — fails the exact-set assertion.
    const EXPECTED_LIVE_EVENTS = [
        "*",
        "new-message", // chat.db watcher
        "updated-message", // chat.db watcher
        "message-deleted", // Recently Deleted watcher
        "message-send-error", // explicit backend emit
        "group-name-change", // forwarded helper event
        "group-icon-changed", // forwarded helper event
        "group-icon-removed", // forwarded helper event
        "participant-removed", // forwarded helper event
        "participant-added", // forwarded helper event
        "participant-left", // forwarded helper event
        "chat-read-status-changed", // forwarded helper event
        "typing-indicator", // forwarded helper event
        "new-server", // explicit backend emit
        "incoming-facetime", // forwarded FaceTime helper event
        "ft-call-status-changed", // forwarded FaceTime helper event
        "theme-backup-created", // Batch 8 producer
        "theme-backup-updated", // Batch 8 producer
        "theme-backup-deleted", // Batch 8 producer
        "settings-backup-created", // Batch 8 producer
        "settings-backup-updated", // Batch 8 producer
        "settings-backup-deleted" // Batch 8 producer
    ];

    // Events that were removed because nothing in the server emits them. Subscribing to any of these
    // fired NOTHING, so the UI must not offer them until a producer exists.
    // NOTE: the six theme/settings-backup events were dead in Batch 3 but gained producers in
    // Batch 8 (buildBackupOperations emits them), so they're intentionally no longer listed here.
    const KNOWN_DEAD = [
        "scheduled-message-error",
        "server-update",
        "new-findmy-location",
        "hello-world",
        "imessage-alias-removed"
    ];

    it("offers exactly the live events — no producer-less value creeps in, no live one drops out", () => {
        // Exact-set match (order-independent). Fails on ANY drift: a new option in constants.ts that
        // isn't listed here, or a listed live event that gets removed from constants.ts.
        expect([...values].sort()).toEqual([...EXPECTED_LIVE_EVENTS].sort());
    });

    it("offers the wildcard plus the live events", () => {
        expect(values).toContain("*");
        // A representative live event from each producer path.
        expect(values).toContain("new-message"); // chat.db watcher
        expect(values).toContain("message-deleted"); // Recently Deleted watcher
        expect(webhookEventOptions).toContainEqual({ label: "Message Deletions", value: "message-deleted" });
        expect(values).toContain("message-send-error"); // explicit backend emit
        expect(values).toContain("typing-indicator"); // forwarded helper event
        expect(values).toContain("incoming-facetime"); // forwarded FaceTime helper event
        expect(values).toContain("theme-backup-created"); // Batch 8 producer
        expect(values).toContain("settings-backup-deleted"); // Batch 8 producer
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

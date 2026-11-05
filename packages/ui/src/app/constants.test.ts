import { describe, it, expect } from "vitest";
import { webhookEventOptions } from "./constants";

// Guard: the webhook picker may offer only events that Gator really sends to webhooks. Every webhook
// delivery goes through WebhookSubscriber.onEvent (packages/bbd/src/webhooks/WebhookSubscriber.ts);
// each value's producer is named next to it below, and bbd's own tests prove those paths
// (webhooks.test.ts, rcsOutbound.test.ts, composeBackendDomainWorkflows.test.ts,
// backupOperations.test.ts, backendSmoke.test.ts).
//
// This test pins the FULL offered set exactly (see EXPECTED_LIVE_EVENTS): adding an option fails here
// until it is listed with its producer. KNOWN_DEAD lists the values removed because they never reach a
// webhook, so putting one back fails with a message that says why. To bring one back, wire its producer
// in bbd first, then re-add its menu entry and move it from KNOWN_DEAD to EXPECTED_LIVE_EVENTS, so this
// test passes deliberately.
describe("webhookEventOptions", () => {
    const values = webhookEventOptions.map(o => o.value);

    const EXPECTED_LIVE_EVENTS = [
        "*",
        "new-message", // chat.db watcher (serialize/messageFanout.ts) and RCS listener
        "updated-message", // chat.db watcher (serialize/messageFanout.ts) and RCS listener
        "message-deleted", // Recently Deleted watcher (serialize/messageFanout.ts)
        "message-send-error", // failed RCS sends (rcs/composeRcsOutbound.ts)
        "chat-read-status-changed", // read on another device (data/imessage/IMessageListener.ts, serialize/messageFanout.ts)
        "typing-indicator", // Messages helper and RCS typing (private-api/composeHelperEventRelay.ts)
        "theme-backup-created", // backup save (api/operations/backupOperations.ts)
        "theme-backup-updated", // backup save
        "theme-backup-deleted", // backup delete
        "settings-backup-created", // backup save
        "settings-backup-updated", // backup save
        "settings-backup-deleted" // backup delete
    ];

    // Values removed because they never reach a webhook. bbd never sends any of them, except
    // new-server, which goes to connected apps and phone push only.
    const KNOWN_DEAD = [
        "scheduled-message-error",
        "server-update",
        "new-findmy-location",
        "hello-world",
        "imessage-alias-removed",
        // bbd only declares these names (events.ts); nothing sends them.
        "group-name-change",
        "group-icon-changed",
        "group-icon-removed",
        "participant-added",
        "participant-removed",
        "participant-left",
        // bbd relays no FaceTime helper events.
        "incoming-facetime",
        "ft-call-status-changed",
        // Sent to connected apps and phone push only (networking/composeZrok.ts), never to webhooks.
        "new-server"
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
        expect(values).toContain("message-send-error"); // failed RCS sends
        expect(webhookEventOptions).toContainEqual({
            label: "Read Status Changes",
            value: "chat-read-status-changed"
        }); // read on another device
        expect(values).toContain("typing-indicator"); // Messages helper and RCS typing
        expect(values).toContain("theme-backup-created"); // backup save
        expect(values).toContain("settings-backup-deleted"); // backup delete
    });

    it("does not advertise any event that never reaches a webhook", () => {
        for (const dead of KNOWN_DEAD) {
            expect(values, `"${dead}" is never sent to webhooks, so the menu must not offer it`).not.toContain(dead);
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

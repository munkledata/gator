import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migration = fs.readFileSync(path.join(repositoryRoot, "docs/ADMIN_COMMAND_MIGRATION.md"), "utf8");
const routesSource = fs.readFileSync(path.join(repositoryRoot, "packages/admin-contract/src/routes.ts"), "utf8");

const implementedCommands = `
get-config set-config toggle-tutorial get-findmy-keys-status import-findmy-keys get-chats
get-contacts get-scheduled-messages create-scheduled-message delete-scheduled-message
delete-scheduled-messages get-webhooks create-webhook delete-webhook update-webhook
get-private-api-status reinject-helper get-private-api-requirements send-test-notification
restart-imessage soft-restart hard-restart get-logs get-env get-message-count get-chat-count
get-handle-count get-chat-attachment-count get-chat-image-count get-chat-video-count
get-chat-location-count get-group-message-counts get-best-friend check-permissions
get-current-permissions contact-permission-status request-contact-permission set-fcm-server
clear-fcm set-fcm-oauth-client get-fcm-status get-rcs-status start-firebase-setup
get-firebase-setup-status generate-vapid-keys get-vapid-public-key set-webpush-subject
disable-webpush get-devices purge-devices get-alerts clear-alerts mark-alerts-as-read
set-zrok-token register-zrok-email start-zrok disable-zrok get-zrok-status save-lan-url
cloudflare-ddns-sync-now get-public-ip get-tls-status enable-tls disable-tls issue-letsencrypt
`
    .trim()
    .split(/\s+/);

const historicalFalseSuccessStrings = `
get-attachment-cache-info clear-attachment-caches message-backup-run-now message-backup-status
message-backup-test-connection purge-event-cache get-contacts-oauth-url restart-oauth-service
`
    .trim()
    .split(/\s+/);

const rowPattern = /^\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*`(typed|retired|follow-up)`\s*\|$/gm;

function rowsIn(sectionStart, sectionEnd) {
    const start = migration.indexOf(sectionStart);
    const end = migration.indexOf(sectionEnd, start + sectionStart.length);
    assert.notEqual(start, -1, `missing migration section: ${sectionStart}`);
    assert.notEqual(end, -1, `missing migration section boundary: ${sectionEnd}`);
    return [...migration.slice(start, end).matchAll(rowPattern)].map(match => ({
        command: match[1],
        disposition: match[3].trim(),
        classification: match[4]
    }));
}

function assertExactCommands(actualRows, expected, label) {
    const actual = actualRows.map(row => row.command);
    assert.equal(new Set(actual).size, actual.length, `${label} contains a duplicate command row`);
    assert.deepEqual([...actual].sort(), [...expected].sort(), `${label} drifted from the audited inventory`);
}

test("FP-010 migration table classifies every historical dispatcher string exactly once", () => {
    const implementedRows = rowsIn("## Complete implemented-command inventory", "## Historical false-success strings");
    const falseSuccessRows = rowsIn("## Historical false-success strings", "## External-consumer migration");

    assert.equal(implementedCommands.length, 65, "the reviewed dispatcher inventory must remain explicit");
    assert.equal(historicalFalseSuccessStrings.length, 8, "the reviewed false-success inventory must remain explicit");
    assertExactCommands(implementedRows, implementedCommands, "implemented-command table");
    assertExactCommands(falseSuccessRows, historicalFalseSuccessStrings, "false-success table");
});

test("every documented typed successor is still a declared current dashboard route", () => {
    const methodFor = { get: "GET", post: "POST", put: "PUT", del: "DELETE" };
    const currentRoutes = new Set(
        [...routesSource.matchAll(/\b(get|post|put|del)\("[^"]+", "([^"]+)"\)/g)].map(
            match => `${methodFor[match[1]]} ${match[2]}`
        )
    );
    assert.ok(currentRoutes.size > 50, "failed to read the current typed route inventory");

    const rows = [...migration.matchAll(rowPattern)].map(match => ({
        command: match[1],
        disposition: match[3].trim(),
        classification: match[4]
    }));
    assert.equal(
        rows.length,
        implementedCommands.length + historicalFalseSuccessStrings.length,
        "typed-route validation must parse the complete migration inventory"
    );
    for (const row of rows.filter(candidate => candidate.classification === "typed")) {
        const replacements = [...row.disposition.matchAll(/`(GET|POST|PUT|DELETE) (\/api\/v1\/[^`]+)`/g)].map(
            match => `${match[1]} ${match[2]}`
        );
        assert.ok(replacements.length > 0, `${row.command} has no explicit typed route`);
        for (const replacement of replacements) {
            assert.ok(currentRoutes.has(replacement), `${row.command} names an undeclared route: ${replacement}`);
        }
    }
});

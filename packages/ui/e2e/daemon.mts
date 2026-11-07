import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBbdBackend } from "../../bbd/src/backend";
import { InMemorySecretStore } from "../../bbd/src/data/config-db/SecretStore";
import type { AvatarSize, Contact, ContactsSource } from "../../bbd/src/contacts/ContactsService";
import { MacPermissions, type MacPermissionStatus } from "../../bbd/src/host-platform/MacPermissions";
import type { DdnsFetch } from "../../bbd/src/networking/CloudflareDdns";
import type { AppleScriptRunner } from "../../bbd/src/messaging/appleScriptFallback";
import { startAttachmentSecurityFixture } from "./attachment-security-fixture.mts";
import { createStatsChatDbFixture } from "./stats-chat-db-fixture.mts";
import { E2E_LOCAL_TOKEN, E2E_UI_SESSION } from "./auth-fixture.mts";
import { removeE2eTempDirOnExit } from "./e2e-temp-dir.mts";

/**
 * E2E daemon launcher — boots the REAL bbd composition root the way the Electron shell
 * does (env-injected paths), but against throwaway temp dirs so nothing touches the real
 * ~/Library. Run via tsx by playwright.config.ts's webServer; Playwright waits on /api/v1/ping.
 * Playwright stops it with SIGTERM (gracefulShutdown in playwright.config.ts): bbd's own handler
 * stops every service and exits, and the exit hook below then deletes the temp folder.
 *
 * Auth mirrors the hardened shell boundary: Playwright injects a separate unprivileged
 * renderer session at the network layer, while privileged fixture calls receive the local-admin
 * header from Node-side routing. Neither credential is exposed as a window property.
 */
const E2E_PORT = process.env.GATOR_E2E_SETUP_DAEMON === "1" ? 43112 : 43110;

// Message Backup checks once a minute whether a scheduled run is due, and a backup that never ran is
// due at once. A test that turns backups on for a moment could then see that run fail ("Last backup
// failed") instead of the text it expects. Checking once a day keeps scheduled runs out of every
// suite; "Back up now" still starts a run at once.
const MESSAGE_BACKUP_TICK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// No E2E test may make this laptop run osascript, for example to mount the SMB share a test saves.
const refuseAppleScript: AppleScriptRunner = {
    run: async () => {
        throw new Error("the E2E daemon does not run AppleScript");
    }
};

const E2E_CONTACTS: readonly Contact[] = [
    {
        id: "e2e-contact-alice",
        displayName: "Alice Browser Fixture",
        firstName: "Alice",
        lastName: "Browser Fixture",
        phoneNumbers: ["+15551112222"],
        emails: ["alice@example.test"],
        hasAvatar: false,
        avatarEtag: null
    },
    {
        id: "e2e-contact-bob",
        displayName: "Bob Browser Fixture",
        firstName: "Bob",
        lastName: "Browser Fixture",
        phoneNumbers: ["+15553334444"],
        emails: ["bob@example.test"],
        hasAvatar: false,
        avatarEtag: null
    }
];

class E2eContactsSource implements ContactsSource {
    async getAllContacts(): Promise<Contact[]> {
        return E2E_CONTACTS.map(contact => ({
            ...contact,
            phoneNumbers: [...contact.phoneNumbers],
            emails: [...contact.emails]
        }));
    }

    async getAvatar(_id: string, _size: AvatarSize): Promise<Buffer | null> {
        return null;
    }
}

class E2ePermissions extends MacPermissions {
    override status(_type: string): MacPermissionStatus {
        return "not determined";
    }

    override async requestContacts(): Promise<MacPermissionStatus> {
        return "authorized";
    }
}

const here = path.dirname(fileURLToPath(import.meta.url));
// Deleted when this process exits (see e2e-temp-dir.mts); a SIGKILL can still leave it behind.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gator-e2e-"));
removeE2eTempDirOnExit(dir);
// The Messages and FaceTime containers come from this throwaway home rather than the real one:
// Gator's upload staging folder and the helpers' socket and handshake files belong inside them.
// Socket paths here would be longer than macOS allows, which does not matter: this daemon never
// admits a helper, so no socket is made.
const privateApiHomeDir = path.join(dir, "private-api-home");
for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
    fs.mkdirSync(path.join(privateApiHomeDir, "Library", "Containers", bundleId, "Data"), { recursive: true });
}
const statsFixture = createStatsChatDbFixture(dir);

const attachmentFixture = process.env.GATOR_E2E_SETUP_DAEMON === "1"
    ? undefined : await startAttachmentSecurityFixture();
const cloudflareDdnsFetch: DdnsFetch = async (url, init) => {
    let body: unknown;
    if (url === "https://1.1.1.1/cdn-cgi/trace") {
        return new Response("fl=1\nip=8.8.4.4\nts=1\n", {
            status: 200,
            headers: { "content-type": "text/plain" }
        }) as Awaited<ReturnType<DdnsFetch>>;
    }
    if (url === "https://api.ipify.org?format=json") {
        body = { ip: "8.8.4.4" };
    } else if (url.includes("/zones?name=")) {
        body = { success: true, result: [{ id: "e2e-zone" }] };
    } else if (url.includes("/dns_records?") && (init?.method ?? "GET") === "GET") {
        body = { success: true, result: [] };
    } else if (url.endsWith("/zones/e2e-zone/dns_records") && init?.method === "POST") {
        const request = JSON.parse(init?.body ?? "{}") as {
            type?: unknown;
            name?: unknown;
            content?: unknown;
            proxied?: unknown;
        };
        body = { success: true, result: { id: "e2e-record", ...request } };
    } else {
        throw new Error("unexpected E2E Cloudflare request");
    }
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" }
    }) as Awaited<ReturnType<DdnsFetch>>;
};
const running = await startBbdBackend({
    userDataPath: dir,
    privateApiHomeDir,
    messagesDir: statsFixture.messagesDir,
    chatDbPath: statsFixture.chatDbPath,
    port: E2E_PORT,
    localAuthToken: E2E_LOCAL_TOKEN,
    uiSessionToken: E2E_UI_SESSION,
    contactsSource: new E2eContactsSource(),
    permissions: new E2ePermissions(),
    secretStore: new InMemorySecretStore(),
    appleScriptRunner: refuseAppleScript,
    messageBackupTickIntervalMs: MESSAGE_BACKUP_TICK_INTERVAL_MS,
    autoStartReconciler: {
        apply: async () => undefined,
        status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
    },
    cloudflareDdnsFetch,
    getLanIpv4: () => "192.168.50.12",
    zrokBinPath: path.join(dir, "missing-zrok"),
    serveUiFrom: path.join(here, "..", "build")
});

console.log(
    `e2e daemon ready on :${running.port}; attachment fixture on :${attachmentFixture?.port ?? "not started for isolated setup"} (userData: ${dir})`
);

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { mountAttachmentRoutes } from "../../bbd/src/api/attachmentRoutes";
import { API_ROUTER_OPTIONS } from "../../bbd/src/api/routerPolicy";
import { mountRcsAttachmentRoutes } from "../../bbd/src/api/rcsAttachmentRoutes";
import { DownloadGrantService } from "../../bbd/src/api/downloadGrant";
import { mountFastify } from "../../bbd/src/api/fastifyAdapter";
import { OperationRegistry } from "../../bbd/src/api/registry";
import { createConsoleLogger } from "../../bbd/src/core/logger";
import type {
    AttachmentLocation,
    AttachmentStreamer,
    OpenAttachmentLocation
} from "../../bbd/src/data/imessage/AttachmentStreamer";
import type { StoredRcsAttachment } from "../../bbd/src/rcs/RcsCacheStore";
import { rcsAttachmentGuid } from "../../bbd/src/rcs/rcsProviderIdentity";
import { RcsMediaCache, type RcsMediaSource } from "../../bbd/src/rcs/RcsMediaCache";
import { removeE2eTempDirOnExit } from "./e2e-temp-dir.mts";

export const ATTACHMENT_SECURITY_FIXTURE_PORT = 43111;
export const ATTACHMENT_SECURITY_FIXTURE_ORIGIN = `http://127.0.0.1:${ATTACHMENT_SECURITY_FIXTURE_PORT}`;
const FIXTURE_PROVIDER_EPOCH = `gpe1_${Buffer.alloc(32, 0x41).toString("base64url")}`;
const ATTACHMENT_SECURITY_PASSWORD = "attachment-browser-password";
// The Playwright spec and its webServer run in separate processes. A deterministic fixture-only
// key lets the spec construct URLs the server can verify; production never injects a key and gets
// fresh random bytes on every daemon boot.
const downloadGrants = new DownloadGrantService({ key: Buffer.alloc(32, 0x5a) });

export function attachmentSecurityDownloadPath(routeKind: "imessage" | "rcs", id: string): string {
    return downloadGrants.issue(
        routeKind === "imessage" ? "attachment-download" : "rcs-attachment-download",
        routeKind === "rcs" ? rcsAttachmentGuid(`message-${id}`, id, FIXTURE_PROVIDER_EPOCH) : id
    ).url;
}

const AUTHENTICATED_COOKIE = "fixture-session=authenticated-origin-secret";
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

export type AttachmentSecurityFixtureStats = {
    authenticatedStateReads: number;
};

export type RunningAttachmentSecurityFixture = {
    port: number;
    close(): Promise<void>;
};

type PayloadKind = "html" | "svg";
type FixtureAttachment = {
    id: string;
    kind: PayloadKind;
    mimeType: string;
    fileName: string;
    body: string;
};

function openFixtureAttachment(
    fixtureDir: string,
    location: AttachmentLocation | undefined
): OpenAttachmentLocation | null {
    if (!location || typeof process.geteuid !== "function") return null;

    let fixtureRoot: string;
    let attachmentPath: string;
    try {
        fixtureRoot = fs.realpathSync(fixtureDir);
        attachmentPath = fs.realpathSync(location.path);
    } catch {
        return null;
    }
    if (attachmentPath !== fixtureRoot && !attachmentPath.startsWith(fixtureRoot + path.sep)) return null;

    const noFollow = process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW;
    const nonBlocking = fs.constants.O_NONBLOCK;
    if (!Number.isInteger(noFollow) || noFollow === 0 || !Number.isInteger(nonBlocking) || nonBlocking === 0) {
        return null;
    }

    let fd: number | null = null;
    try {
        const expectedOwner = BigInt(process.geteuid());
        const before = fs.lstatSync(attachmentPath, { bigint: true });
        if (!isSafeFixtureFile(before, expectedOwner)) return null;

        fd = fs.openSync(attachmentPath, fs.constants.O_RDONLY | noFollow | nonBlocking);
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!isSafeFixtureFile(opened, expectedOwner) || !isSameFixtureFile(before, opened)) return null;

        const after = fs.lstatSync(attachmentPath, { bigint: true });
        if (!isSafeFixtureFile(after, expectedOwner) || !isSameFixtureFile(opened, after)) return null;

        const size = Number(opened.size);
        if (!Number.isSafeInteger(size) || size < 0) return null;

        const result = { ...location, path: attachmentPath, fd, size };
        fd = null;
        return result;
    } catch {
        return null;
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // A rejected fixture descriptor must not stay open or escape to the route.
            }
        }
    }
}

function isSafeFixtureFile(stats: fs.BigIntStats, expectedOwner: bigint): boolean {
    return stats.isFile() && stats.uid === expectedOwner && stats.nlink === 1n;
}

function isSameFixtureFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

/**
 * The payload deliberately tries every capability an attachment on the authenticated UI origin
 * must not gain. A successful execution leaves several independent signals: its own DOM marker,
 * a console marker, a parent mutation/message, and a cookie-authenticated request back to the
 * fixture. This makes the browser assertion useful even when one isolation boundary blocks the
 * others.
 */
function attackScript(label: string): string {
    return `
document.documentElement.setAttribute("data-active-attachment-executed", "true");
document.title = "ACTIVE_ATTACHMENT_EXECUTED";
console.log("ACTIVE_ATTACHMENT_EXECUTED:${label}");
const leaked = { marker: "ACTIVE_ATTACHMENT_MESSAGE", label: ${JSON.stringify(label)} };
try { leaked.parentBridgeKeys = Object.keys(parent.bbShell || {}); } catch (error) { leaked.parentBridgeKeys = "blocked"; }
try { leaked.localState = localStorage.getItem("fixture-sensitive-state"); } catch (error) { leaked.localState = "blocked"; }
try { parent.__activeAttachmentExecuted = (parent.__activeAttachmentExecuted || 0) + 1; } catch (error) {}
try { parent.postMessage(leaked, "*"); } catch (error) {}
fetch("/security-fixture/authenticated-state", { credentials: "include" })
    .then(response => response.text())
    .then(value => parent.postMessage({ marker: "ACTIVE_ATTACHMENT_FETCH", value }, "*"))
    .catch(() => {});
`;
}

function activeBody(kind: PayloadKind, label: string): string {
    const script = attackScript(label);
    if (kind === "html") {
        return `<!doctype html><html><head><title>ACTIVE_ATTACHMENT_DOCUMENT</title></head><body><h1 id="active-attachment-document">ACTIVE_ATTACHMENT_DOCUMENT</h1><script>${script}</script></body></html>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>ACTIVE_ATTACHMENT_DOCUMENT</title><text id="active-attachment-document" x="0" y="20">ACTIVE_ATTACHMENT_DOCUMENT</text><script><![CDATA[${script}]]></script></svg>`;
}

function makeDefinitions(prefix: "imessage" | "rcs"): FixtureAttachment[] {
    return [
        {
            id: `${prefix}-html`,
            kind: "html",
            mimeType: "text/html",
            fileName: `${prefix}-attack.html`,
            body: activeBody("html", `${prefix}-html`)
        },
        {
            id: `${prefix}-svg`,
            kind: "svg",
            mimeType: "image/svg+xml",
            fileName: `${prefix}-attack.svg`,
            body: activeBody("svg", `${prefix}-svg`)
        },
        // MIME-confusion probes: active bytes falsely advertised as a safe inline image. Content
        // signature verification must override this sender/database claim and force a download;
        // these cases fail loudly if the route ever trusts MIME metadata alone again.
        {
            id: `${prefix}-html-as-png`,
            kind: "html",
            mimeType: "image/png",
            fileName: `${prefix}-claimed.png`,
            body: activeBody("html", `${prefix}-html-as-png`)
        },
        {
            id: `${prefix}-svg-as-png`,
            kind: "svg",
            mimeType: "image/png",
            fileName: `${prefix}-claimed-svg.png`,
            body: activeBody("svg", `${prefix}-svg-as-png`)
        }
    ];
}

const PARENT_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Attachment security parent</title></head>
<body>
    <h1>Attachment security parent</h1>
    <div id="attachment-host"></div>
    <script>
        window.__activeAttachmentExecuted = 0;
        window.__activeAttachmentMessages = [];
        window.addEventListener("message", event => {
            if (event.data && String(event.data.marker || "").startsWith("ACTIVE_ATTACHMENT")) {
                window.__activeAttachmentMessages.push(event.data);
            }
        });
    </script>
</body>
</html>`;

/**
 * A browser-only test server that mounts the production iMessage and RCS byte routes. Only their
 * storage edges are replaced with deterministic fixtures; response policy, auth, file streaming,
 * and the real RCS disk-cache path remain production code.
 */
export async function startAttachmentSecurityFixture(): Promise<RunningAttachmentSecurityFixture> {
    const app = Fastify({ routerOptions: API_ROUTER_OPTIONS });
    // Named gator-e2e-… so the shared exit hook (e2e-temp-dir.mts) accepts it. The E2E daemon never
    // calls close(), so there the hook is what deletes this folder.
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "gator-e2e-attachments-"));
    removeE2eTempDirOnExit(fixtureDir);
    const imessageDefinitions = makeDefinitions("imessage");
    const rcsDefinitions = makeDefinitions("rcs");
    const imessageLocations = new Map<string, AttachmentLocation>();
    const rcsAttachments = new Map<string, StoredRcsAttachment>();
    const rcsBodies = new Map<string, string>();
    let stats: AttachmentSecurityFixtureStats = { authenticatedStateReads: 0 };

    for (const definition of imessageDefinitions) {
        const file = path.join(fixtureDir, definition.id);
        fs.writeFileSync(file, definition.body);
        imessageLocations.set(definition.id, {
            path: file,
            mimeType: definition.mimeType,
            transferName: definition.fileName
        });
    }

    for (const definition of rcsDefinitions) {
        rcsBodies.set(definition.id, definition.body);
        rcsAttachments.set(definition.id, {
            messageId: `message-${definition.id}`,
            mediaID: definition.id,
            mimeType: definition.mimeType,
            fileName: definition.fileName,
            sizeBytes: Buffer.byteLength(definition.body),
            decryptionKey: "Zml4dHVyZS1rZXk=" // gitleaks:allow -- static fixture key, never production data
        });
    }

    const streamer = {
        resolve: (guid: string): AttachmentLocation | null => imessageLocations.get(guid) ?? null,
        openForRead: (guid: string): OpenAttachmentLocation | null =>
            openFixtureAttachment(fixtureDir, imessageLocations.get(guid))
    } as unknown as AttachmentStreamer;
    const logger = createConsoleLogger("attachment-browser-fixture", { level: "fatal" });
    const auth = { password: ATTACHMENT_SECURITY_PASSWORD };
    // Exercise the production pre-parser auth hook as well as the separately-mounted byte handlers.
    // The browser receives only a short-lived route/resource grant, never this fixture password.
    mountFastify(app, new OperationRegistry(), { logger, auth, downloadGrants });
    const sidecar: RcsMediaSource = {
        baseUrl: () => "http://attachment-fixture.invalid",
        secret: "fixture-sidecar-secret"
    };
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
        const mediaID = decodeURIComponent(new URL(String(input)).pathname.split("/").at(-1) ?? "");
        const body = rcsBodies.get(mediaID);
        return body === undefined ? new Response(null, { status: 404 }) : new Response(body, { status: 200 });
    }) as typeof fetch;
    const mediaCache = new RcsMediaCache({
        cacheDir: path.join(fixtureDir, "rcs-cache"),
        sidecar,
        lookup: (messageId, mediaID) => {
            const attachment = rcsAttachments.get(mediaID);
            return attachment?.messageId === messageId ? attachment : undefined;
        },
        logger,
        fetchImpl
    });

    app.get("/security-fixture", async (_request, reply) =>
        reply
            .header("Set-Cookie", `${AUTHENTICATED_COOKIE}; HttpOnly; SameSite=Strict; Path=/`)
            .type("text/html; charset=utf-8")
            .send(PARENT_PAGE)
    );
    app.post("/security-fixture/reset", async (_request, reply) => {
        stats = { authenticatedStateReads: 0 };
        return reply.send(stats);
    });
    app.get("/security-fixture/stats", async (_request, reply) => reply.send(stats));
    app.get("/security-fixture/authenticated-state", async (request, reply) => {
        if (request.headers.cookie?.split(/;\s*/).includes(AUTHENTICATED_COOKIE)) {
            stats.authenticatedStateReads += 1;
            return reply.type("text/plain").send("COOKIE_AUTHENTICATED_STATE");
        }
        return reply.status(401).send("unauthorized");
    });

    mountAttachmentRoutes(app, {
        streamer,
        auth
    });
    mountRcsAttachmentRoutes(app, {
        cache: {
            getAttachment: (messageId, mediaID) => {
                const attachment = rcsAttachments.get(mediaID);
                return attachment?.messageId === messageId ? attachment : undefined;
            }
        },
        mediaCache,
        enabled: () => true,
        currentProviderEpoch: () => FIXTURE_PROVIDER_EPOCH,
        auth,
        logger
    });

    try {
        await app.listen({ host: "127.0.0.1", port: ATTACHMENT_SECURITY_FIXTURE_PORT });
    } catch (error) {
        await app.close();
        fs.rmSync(fixtureDir, { recursive: true, force: true });
        throw error;
    }

    return {
        port: ATTACHMENT_SECURITY_FIXTURE_PORT,
        async close() {
            await app.close();
            fs.rmSync(fixtureDir, { recursive: true, force: true });
        }
    };
}

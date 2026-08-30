import fs from "node:fs";
import { expect, test } from "@playwright/test";
import {
    ATTACHMENT_SECURITY_FIXTURE_ORIGIN,
    attachmentSecurityDownloadPath,
    type AttachmentSecurityFixtureStats
} from "./attachment-security-fixture.mts";

type RouteKind = "imessage" | "rcs";
type ActiveKind = "html" | "svg";
type SecurityCase = {
    routeKind: RouteKind;
    activeKind: ActiveKind;
    mimeConfused: boolean;
};

const cases: SecurityCase[] = (["imessage", "rcs"] as const).flatMap(routeKind =>
    (["html", "svg"] as const).flatMap(activeKind => [
        { routeKind, activeKind, mimeConfused: false },
        { routeKind, activeKind, mimeConfused: true }
    ])
);

function fixtureID({ routeKind, activeKind, mimeConfused }: SecurityCase): string {
    return `${routeKind}-${activeKind}${mimeConfused ? "-as-png" : ""}`;
}

function downloadURL(entry: SecurityCase): string {
    const id = fixtureID(entry);
    return `${ATTACHMENT_SECURITY_FIXTURE_ORIGIN}${attachmentSecurityDownloadPath(entry.routeKind, id)}`;
}

function expectedFileName(entry: SecurityCase): string {
    if (!entry.mimeConfused) return `${entry.routeKind}-attack.${entry.activeKind}`;
    return entry.activeKind === "html" ? `${entry.routeKind}-claimed.png` : `${entry.routeKind}-claimed-svg.png`;
}

for (const entry of cases) {
    const claim = entry.mimeConfused ? "falsely claimed as image/png" : "with its active MIME";

    test(`${entry.routeKind} ${entry.activeKind.toUpperCase()} bytes ${claim} cannot become active content`, async ({
        context,
        page,
        request
    }) => {
        const reset = await request.post(`${ATTACHMENT_SECURITY_FIXTURE_ORIGIN}/security-fixture/reset`);
        expect(reset.ok()).toBe(true);

        const executionConsoleMessages: string[] = [];
        page.on("console", message => {
            if (message.text().startsWith("ACTIVE_ATTACHMENT_EXECUTED:")) {
                executionConsoleMessages.push(message.text());
            }
        });

        await page.goto(`${ATTACHMENT_SECURITY_FIXTURE_ORIGIN}/security-fixture`);
        await page.evaluate(() => {
            localStorage.setItem("fixture-sensitive-state", "LOCAL_STORAGE_AUTHENTICATED_STATE");
            (window as typeof window & { bbShell: unknown }).bbShell = {
                shell: async () => ({}),
                adminRoute: async () => ({ status: 403, body: null }),
                onLog: () => undefined,
                offLog: () => undefined
            };
        });

        const url = downloadURL(entry);
        expect(url).toContain("?downloadGrant=");
        expect(url).not.toMatch(/[?&](?:password|guid|token)=/i);
        const directResponse = await request.get(url);
        expect(directResponse.status()).toBe(200);
        const directBody = await directResponse.text();
        expect(directBody).toContain("ACTIVE_ATTACHMENT_DOCUMENT");
        expect(directBody).toContain("ACTIVE_ATTACHMENT_EXECUTED");

        const headers = directResponse.headers();
        expect(headers["x-content-type-options"]).toBe("nosniff");
        expect(headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
        expect(headers["cache-control"]).toBe("no-store");
        expect(headers["content-type"]).toBe("application/octet-stream");
        expect(headers["content-disposition"]).toBe(`attachment; filename="${expectedFileName(entry)}"`);

        await page.evaluate(urlToOpen => {
            const host = document.querySelector("#attachment-host");
            if (!host) throw new Error("attachment fixture host is missing");
            host.replaceChildren();

            const frame = document.createElement("iframe");
            frame.id = "attachment-frame";
            frame.name = "attachment-frame";
            const link = document.createElement("a");
            link.id = "attachment-link";
            link.href = urlToOpen;
            link.target = frame.name;
            link.textContent = "Open attachment";
            host.append(frame, link);
        }, url);

        const downloadPromise = page.waitForEvent("download");
        await page.locator("#attachment-link").press("Enter");
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe(expectedFileName(entry));
        const downloadedPath = await download.path();
        expect(downloadedPath).not.toBeNull();
        expect(fs.readFileSync(downloadedPath!, "utf8")).toBe(directBody);

        // Let any script-created microtasks/messages and same-origin fetch settle before checking
        // the independent execution signals. The actual execution markers are synchronous.
        await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 100)));

        const browserState = await page.evaluate(() => {
            const currentWindow = window as typeof window & {
                __activeAttachmentExecuted: number;
                __activeAttachmentMessages: unknown[];
                bbShell: Record<string, unknown>;
            };
            const frame = document.querySelector<HTMLIFrameElement>("#attachment-frame");
            let frameAccessibleFromParent = true;
            try {
                // Reading the child location is enough to exercise the browser's origin check.
                void frame?.contentWindow?.location.href;
            } catch {
                frameAccessibleFromParent = false;
            }
            return {
                executed: currentWindow.__activeAttachmentExecuted,
                messages: currentWindow.__activeAttachmentMessages,
                bridgeKeys: Object.keys(currentWindow.bbShell).sort(),
                hasCredentialProperty: Object.hasOwn(currentWindow.bbShell, "localAuth"),
                localStorageState: localStorage.getItem("fixture-sensitive-state"),
                frameAccessibleFromParent
            };
        });
        const childFrame = page.frames().find(frame => frame !== page.mainFrame());
        expect(childFrame).toBeDefined();
        const childState = await childFrame!.evaluate(() => ({
            contentType: document.contentType,
            title: document.title,
            hasAttackDocument: Boolean(document.querySelector("#active-attachment-document")),
            hasExecutionMarker: Boolean(document.querySelector('[data-active-attachment-executed="true"]'))
        }));

        expect(page.url()).toBe(`${ATTACHMENT_SECURITY_FIXTURE_ORIGIN}/security-fixture`);
        expect(context.pages()).toHaveLength(1);
        expect(browserState.executed).toBe(0);
        expect(browserState.messages).toEqual([]);
        expect(browserState.bridgeKeys).toEqual(["adminRoute", "offLog", "onLog", "shell"]);
        expect(browserState.hasCredentialProperty).toBe(false);
        expect(browserState.localStorageState).toBe("LOCAL_STORAGE_AUTHENTICATED_STATE");
        expect(childState.title).not.toBe("ACTIVE_ATTACHMENT_EXECUTED");
        expect(childState.hasAttackDocument).toBe(false);
        expect(childState.hasExecutionMarker).toBe(false);
        expect(executionConsoleMessages).toEqual([]);

        // Content-Disposition made every active or signature-confused payload a download; none
        // replaced even the child frame with an inline document.
        expect(childFrame!.url()).toBe("about:blank");
        expect(childState.contentType).toBe("text/html");
        expect(browserState.frameAccessibleFromParent).toBe(true);

        const statsResponse = await request.get(`${ATTACHMENT_SECURITY_FIXTURE_ORIGIN}/security-fixture/stats`);
        expect(statsResponse.ok()).toBe(true);
        const stats = (await statsResponse.json()) as AttachmentSecurityFixtureStats;
        expect(stats.authenticatedStateReads).toBe(0);
    });
}

import { canonicalExternalHttpUrl } from "./openExternalUrl";

export type RendererNavigationKind = "top-level" | "new-window";

export type RendererNavigationAction = "allow" | "open-external" | "deny";

interface RendererNavigationEvent {
    url: string;
    isMainFrame: boolean;
    preventDefault(): void;
}

interface GuardedWebContents {
    on(event: "will-navigate" | "will-redirect", listener: (event: RendererNavigationEvent) => void): unknown;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): unknown;
}

/** Install one policy at every renderer-controlled top-level navigation boundary. */
export function installRendererNavigationGuards(
    webContents: GuardedWebContents,
    trustedOrigin: string | (() => string | null),
    openExternal: (url: string) => Promise<unknown> | unknown
): void {
    const currentTrustedOrigin = (): string | null =>
        typeof trustedOrigin === "function" ? trustedOrigin() : trustedOrigin;
    const dispatchExternal = (url: string): void => {
        const canonicalUrl = canonicalExternalHttpUrl(url);
        if (canonicalUrl === null) return;
        try {
            void Promise.resolve(openExternal(canonicalUrl)).catch(() => undefined);
        } catch {
            // Opening the user's browser is best-effort and must not crash the shell.
        }
    };

    const guardTopLevelNavigation = (event: RendererNavigationEvent): void => {
        if (!event.isMainFrame) return;
        const origin = currentTrustedOrigin();
        const action = origin ? rendererNavigationAction(event.url, origin, "top-level") : "deny";
        if (action === "allow") return;

        event.preventDefault();
        if (action === "open-external") dispatchExternal(event.url);
    };

    webContents.on("will-navigate", guardTopLevelNavigation);
    webContents.on("will-redirect", guardTopLevelNavigation);
    webContents.setWindowOpenHandler(({ url }) => {
        const origin = currentTrustedOrigin();
        if (origin && rendererNavigationAction(url, origin, "new-window") === "open-external") {
            dispatchExternal(url);
        }
        return { action: "deny" };
    });
}

/**
 * Decide what the Electron shell may do with a renderer-controlled URL.
 *
 * The local daemon serves the SPA and privileged API responses from one origin. A
 * same-origin check alone therefore is not enough: rendering an API or download
 * response as the window's top-level document could let active attachment bytes run
 * with the UI's origin. External http(s) links remain delegated to the system browser.
 */
export function rendererNavigationAction(
    target: string,
    trustedOrigin: string,
    kind: RendererNavigationKind
): RendererNavigationAction {
    const canonicalTarget = canonicalExternalHttpUrl(target);
    const canonicalTrustedOrigin = canonicalExternalHttpUrl(trustedOrigin);
    if (canonicalTarget === null || canonicalTrustedOrigin === null) return "deny";

    let targetUrl: URL;
    let appOrigin: string;
    try {
        targetUrl = new URL(canonicalTarget);
        appOrigin = new URL(canonicalTrustedOrigin).origin;
    } catch {
        return "deny";
    }

    if (targetUrl.origin !== appOrigin) return "open-external";
    if (isPrivilegedRendererPath(targetUrl.pathname)) return "deny";

    // Keep normal SPA navigation in the existing BrowserWindow. Electron child
    // windows remain disabled; a same-origin window.open keeps its prior behavior
    // of opening the harmless UI route in the user's default browser.
    return kind === "top-level" ? "allow" : "open-external";
}

/** Reject API and binary-resource paths, including percent-encoded spellings. */
export function isPrivilegedRendererPath(pathname: string): boolean {
    const decoded = decodePathname(pathname);
    if (decoded === null) return true;

    const segments = decoded.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);

    if (segments[0] === "api") return true;
    if (["attachment", "attachments", "download", "downloads"].includes(segments[0] ?? "")) return true;

    const isAttachmentDownload =
        segments.some(segment => segment === "attachment" || segment === "attachments") &&
        segments.some(segment => segment === "download" || segment === "downloads");
    return isAttachmentDownload;
}

function decodePathname(pathname: string): string | null {
    let decoded = pathname;

    // Decode more than once so `%2561pi` cannot become `/api` only after another
    // layer (the HTTP router or proxy) processes it. Four rounds are ample for a URL
    // path while keeping this policy deterministic and bounded.
    for (let i = 0; i < 4; i += 1) {
        try {
            const next = decodeURIComponent(decoded);
            if (next === decoded) return decoded;
            decoded = next;
        } catch {
            return null;
        }
    }

    // A path still changing after the bounded decode loop is suspicious. Deny it
    // instead of guessing how many times a downstream HTTP component may decode it.
    return null;
}

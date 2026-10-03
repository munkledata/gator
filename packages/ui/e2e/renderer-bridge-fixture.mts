import {
    expect,
    test as base,
    type APIRequestContext,
    type APIResponse,
    type BrowserContext,
    type Locator,
    type Page,
    type Request,
    type Response
} from "@playwright/test";
import {
    UI_SESSION_HEADER,
    applyRendererSessionHeader,
    isPrivilegedRoute,
    isSafeRendererUrl
} from "../../server/src/rendererBridgePolicy";
import { E2E_DAEMON_ORIGIN, E2E_LOCAL_AUTH_HEADERS, E2E_UI_SESSION } from "./auth-fixture.mts";

export { expect };
export type { APIRequestContext, APIResponse, BrowserContext, Locator, Page, Request, Response };

export { E2E_DAEMON_ORIGIN, E2E_LOCAL_AUTH_HEADERS, E2E_UI_SESSION };

export async function recordedShellChannels(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const fixture = (
            window as unknown as {
                __gatorE2eShellCalls?: { read(): readonly string[] };
            }
        ).__gatorE2eShellCalls;
        return fixture ? [...fixture.read()] : [];
    });
}

// Test-only provenance marker: it lets the Node route distinguish a call made through the
// emulated preload method from an ordinary page fetch. It is removed before the request leaves
// Playwright and grants no route beyond the same production allowlist enforced below.
const E2E_BRIDGE_CALL_HEADER = "x-gator-e2e-bridge-call";

function isMainAppFrame(page: Page, request: Request, expectedOrigin: string): boolean {
    try {
        return request.frame() === page.mainFrame() && isSafeRendererUrl(page.url(), expectedOrigin);
    } catch {
        return false;
    }
}

function isBridgeAdminRequest(request: Request, expectedOrigin: string): boolean {
    if (request.headers()[E2E_BRIDGE_CALL_HEADER] !== "1") return false;
    const url = new URL(request.url());
    if (url.origin !== expectedOrigin) return false;
    return isPrivilegedRoute(request.method(), `${url.pathname}${url.search}`);
}

/**
 * Emulate Electron's two enforcement points without placing either test token in page state:
 * the page receives only the closed bridge, while this Playwright/Node route injects headers.
 */
async function installRendererBoundary(page: Page, expectedOrigin: string): Promise<void> {
    // WebSocket upgrades are not routed through page.route(), so seed only the deliberately
    // unprivileged session here. The HTTP route below strips it from every ineligible destination.
    await page.setExtraHTTPHeaders({ [UI_SESSION_HEADER]: E2E_UI_SESSION });
    await page.route("**/*", async route => {
        const request = route.request();
        const headers = { ...request.headers() };
        for (const name of Object.keys(headers)) {
            const normalized = name.toLowerCase();
            if (
                normalized === UI_SESSION_HEADER ||
                normalized === "x-bbd-local-auth" ||
                normalized === E2E_BRIDGE_CALL_HEADER
            ) {
                delete headers[name];
            }
        }

        const mainAppFrame = isMainAppFrame(page, request, expectedOrigin);
        if (mainAppFrame && isBridgeAdminRequest(request, expectedOrigin)) {
            headers["x-bbd-local-auth"] = E2E_LOCAL_AUTH_HEADERS["x-bbd-local-auth"];
        } else {
            const result = applyRendererSessionHeader({
                url: request.url(),
                requestHeaders: headers,
                expectedOrigin,
                expectedWebContentsId: 1,
                requestWebContentsId: 1,
                requesterMatchesWindow: mainAppFrame,
                windowAlive: true,
                frameIsMain: mainAppFrame,
                frameUrl: page.url(),
                uiSessionToken: E2E_UI_SESSION
            });
            Object.keys(headers).forEach(name => delete headers[name]);
            Object.assign(headers, result.requestHeaders);
        }
        await route.continue({ headers });
    });

    await page.addInitScript(() => {
        const bridgeResponse = async (response: globalThis.Response): Promise<{ status: number; body: unknown }> => {
            let body: unknown = null;
            const text = await response.text();
            if (text) body = JSON.parse(text) as unknown;
            return { status: response.status, body };
        };
        const logListeners = new Set<(data: { message: string; type: string }) => void>();
        const shellCalls: string[] = [];
        const bridge = Object.freeze({
            shell: async (channel: string, data?: unknown): Promise<unknown> => {
                // Keep a concrete object boundary in the browser fixture. The Node-side route and
                // production policy tests enforce the actual allowlist; these harmless return
                // shapes match what the current browser scenarios need.
                shellCalls.push(channel);
                void data;
                if (channel === "pick-folder") return { path: null };
                if (channel === "get-binary-path") return "/Applications/Gator.app/Contents/MacOS/Gator";
                if (channel === "open-external") return { success: true };
                if (channel === "open-log-location") return "";
                if (channel === "reset-app" || channel === "erase-all-local-data") {
                    return { success: true };
                }
                return undefined;
            },
            adminRoute: async (method: string, path: string, data?: unknown) => {
                const hasBody = method === "POST" || method === "PUT";
                return bridgeResponse(
                    await fetch(path, {
                        method,
                        headers: {
                            ...(hasBody ? { "Content-Type": "application/json" } : {}),
                            "x-gator-e2e-bridge-call": "1"
                        },
                        redirect: "error",
                        ...(hasBody ? { body: JSON.stringify(data ?? {}) } : {})
                    })
                );
            },
            onLog: (listener: (data: { message: string; type: string }) => void): void => {
                if (typeof listener === "function") logListeners.add(listener);
            },
            offLog: (listener: (data: { message: string; type: string }) => void): void => {
                logListeners.delete(listener);
            }
        });
        Object.defineProperty(window, "bbShell", {
            configurable: false,
            enumerable: true,
            writable: false,
            value: bridge
        });
        Object.defineProperty(window, "__gatorE2eShellCalls", {
            configurable: false,
            enumerable: false,
            writable: false,
            value: Object.freeze({
                read: (): readonly string[] => Object.freeze([...shellCalls])
            })
        });
    });
}

export const test = base.extend({
    page: async ({ page, baseURL }, use) => {
        if (!baseURL) throw new Error("The renderer fixture requires an isolated daemon baseURL");
        await installRendererBoundary(page, new URL(baseURL).origin);
        await use(page);
    }
});

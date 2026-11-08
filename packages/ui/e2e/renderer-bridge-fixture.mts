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

/**
 * `METHOD /path` of each call the page made through the emulated preload bridge's `adminRoute`
 * since the page last loaded, in order. In the app, Electron main asks on the Mac before each
 * call it confirms (packages/server/src/rendererBridgePolicy.ts).
 */
export async function recordedAdminRoutes(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const fixture = (
            window as unknown as {
                __gatorE2eAdminRouteCalls?: { read(): readonly string[] };
            }
        ).__gatorE2eAdminRouteCalls;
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
        const adminRouteCalls: string[] = [];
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
                adminRouteCalls.push(`${method} ${path}`);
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
        Object.defineProperty(window, "__gatorE2eAdminRouteCalls", {
            configurable: false,
            enumerable: false,
            writable: false,
            value: Object.freeze({
                read: (): readonly string[] => Object.freeze([...adminRouteCalls])
            })
        });
    });
}

/**
 * The daemon lets the dashboard's session call only the dashboard's own routes
 * (packages/bbd/src/api/uiSessionAllowlist.ts) and answers anything else with 403
 * `ui_session_forbidden`. That answer during a test means the dashboard called a route missing
 * from the list, even where the page shows no error, so the fixture fails the test at its end.
 */
const UI_SESSION_REFUSAL_TYPE = "ui_session_forbidden";
const expectedUiSessionRefusals = new WeakMap<Page, Set<string>>();

/** For a test that checks on purpose that the daemon refuses the session one `METHOD /path`. */
export function expectUiSessionRefusal(page: Page, route: string): void {
    const routes = expectedUiSessionRefusals.get(page) ?? new Set<string>();
    routes.add(route);
    expectedUiSessionRefusals.set(page, routes);
}

function watchUiSessionRefusals(page: Page, expectedOrigin: string): () => Promise<string[]> {
    const checks: Array<Promise<string | null>> = [];
    page.on("response", response => {
        if (response.status() !== 403) return;
        const url = new URL(response.url());
        if (url.origin !== expectedOrigin || !url.pathname.startsWith("/api/")) return;
        const route = `${response.request().method()} ${url.pathname}`;
        checks.push(
            response.json().then(
                body =>
                    (body as { error?: { type?: unknown } } | null)?.error?.type === UI_SESSION_REFUSAL_TYPE
                        ? route
                        : null,
                // A body the browser no longer holds (the page navigated away first) cannot be checked.
                () => null
            )
        );
    });
    return async () => {
        const expected = expectedUiSessionRefusals.get(page) ?? new Set<string>();
        return (await Promise.all(checks)).filter((route): route is string => route !== null && !expected.has(route));
    };
}

export const test = base.extend({
    page: async ({ page, baseURL }, use) => {
        if (!baseURL) throw new Error("The renderer fixture requires an isolated daemon baseURL");
        const origin = new URL(baseURL).origin;
        await installRendererBoundary(page, origin);
        const uiSessionRefusals = watchUiSessionRefusals(page, origin);
        await use(page);
        expect(
            await uiSessionRefusals(),
            "the daemon refused the dashboard's session these routes (packages/bbd/src/api/uiSessionAllowlist.ts)"
        ).toEqual([]);
    }
});

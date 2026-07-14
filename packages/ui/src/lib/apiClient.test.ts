import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke, SHELL_CHANNELS } from "./apiClient";

// The daemon serves this bundle same-origin, so invokeHttp POSTs to the jsdom
// window.location.origin. We derive the expected URL from that rather than
// hardcoding a host.
const commandUrl = new URL("/api/v1/admin/command", window.location.origin).toString();

/** Build a fake fetch Response whose json() returns the given envelope. */
function fakeResponse(envelope: unknown) {
    return { json: async () => envelope } as unknown as Response;
}

describe("invoke - data (HTTP) channels", () => {
    beforeEach(() => {
        // Ensure a clean slate; individual tests set window.bbShell as needed.
        delete (window as { bbShell?: unknown }).bbShell;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (window as { bbShell?: unknown }).bbShell;
    });

    it("(a) POSTs the right URL/body and unwraps the envelope's data", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            fakeResponse({ status: 200, message: "OK", data: { hello: "world" } })
        );
        vi.stubGlobal("fetch", fetchMock);

        const result = await invoke<{ hello: string }>("get-something", { id: 7 });

        expect(result).toEqual({ hello: "world" });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(commandUrl);
        expect(init.method).toBe("POST");
        expect(init.headers["Content-Type"]).toBe("application/json");
        expect(JSON.parse(init.body)).toEqual({ channel: "get-something", data: { id: 7 } });
    });

    it("sends channel with undefined data when no data argument is passed", async () => {
        const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ status: 200, message: "OK", data: null }));
        vi.stubGlobal("fetch", fetchMock);

        await invoke("ping");

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        // data is undefined, so JSON.stringify drops the key entirely.
        expect(body).toEqual({ channel: "ping" });
        expect("data" in body).toBe(false);
    });

    it("(b) throws when the envelope body status is >= 400, using error.message", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            fakeResponse({ status: 400, message: "Bad Request", error: { message: "boom", type: "ValidationError" } })
        );
        vi.stubGlobal("fetch", fetchMock);

        await expect(invoke("do-thing")).rejects.toThrow("boom");
    });

    it("(b) falls back to envelope message when error.message is absent", async () => {
        const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ status: 500, message: "Server exploded" }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(invoke("do-thing")).rejects.toThrow("Server exploded");
    });

    it("does NOT throw for a body status in the 2xx-3xx range", async () => {
        const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ status: 399, message: "OK", data: 42 }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(invoke("do-thing")).resolves.toBe(42);
    });

    it("(e) includes the x-bbd-local-auth header when the token exists", async () => {
        const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ status: 200, message: "OK", data: 1 }));
        vi.stubGlobal("fetch", fetchMock);
        // localAuth is read from window.bbShell?.localAuth at call time.
        (window as { bbShell?: unknown }).bbShell = { invoke: vi.fn(), localAuth: "trust-token-123" };

        await invoke("get-something");

        expect(fetchMock.mock.calls[0][1].headers["x-bbd-local-auth"]).toBe("trust-token-123");
    });

    it("(e) omits the x-bbd-local-auth header when there is no token", async () => {
        const fetchMock = vi.fn().mockResolvedValue(fakeResponse({ status: 200, message: "OK", data: 1 }));
        vi.stubGlobal("fetch", fetchMock);
        // No window.bbShell at all -> localAuth() returns undefined.

        await invoke("get-something");

        expect("x-bbd-local-auth" in fetchMock.mock.calls[0][1].headers).toBe(false);
    });
});

describe("invoke - SHELL_CHANNELS", () => {
    beforeEach(() => {
        delete (window as { bbShell?: unknown }).bbShell;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (window as { bbShell?: unknown }).bbShell;
    });

    it("(c) routes to window.bbShell.invoke and never calls fetch", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const shellInvoke = vi.fn().mockResolvedValue("shell-result");
        (window as { bbShell?: unknown }).bbShell = { invoke: shellInvoke };

        // Pick a real shell channel from the exported set.
        const channel = "hot-restart";
        expect(SHELL_CHANNELS.has(channel)).toBe(true);

        const result = await invoke(channel, { some: "payload" });

        expect(result).toBe("shell-result");
        expect(shellInvoke).toHaveBeenCalledWith(channel, { some: "payload" });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("(d) throws a descriptive error for a shell channel when window.bbShell is absent", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        // No window.bbShell -> the guard in invoke() throws before any fetch.

        await expect(invoke("pick-folder")).rejects.toThrow(
            "shell channel pick-folder unavailable (not in the Electron host)"
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

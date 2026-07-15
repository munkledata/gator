import { describe, it, expect, vi, beforeEach } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
vi.mock("lib/apiClient", () => ({
    apiClient: { request: requestMock },
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn()
}));

import {
    getRcsStatus,
    getRcsPairStatus,
    startRcsPairing,
    unpairRcs,
    reauthRcsCookies
} from "./RcsActions";

beforeEach(() => {
    vi.clearAllMocks();
});

describe("RcsActions", () => {
    it("getRcsStatus GETs /api/v1/rcs/status and returns the response", async () => {
        const status = { enabled: true, running: true, paired: true, connected: true, state: "ready" };
        requestMock.mockResolvedValue(status);
        const result = await getRcsStatus();
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/rcs/status");
        expect(result).toBe(status);
    });

    it("getRcsPairStatus GETs /api/v1/rcs/pair/status", async () => {
        const pair = { state: "paired" };
        requestMock.mockResolvedValue(pair);
        const result = await getRcsPairStatus();
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/rcs/pair/status");
        expect(result).toBe(pair);
    });

    it("startRcsPairing POSTs cookies to /api/v1/rcs/pair/start", async () => {
        requestMock.mockResolvedValue({ state: "pairing" });
        await startRcsPairing("cookie-blob");
        expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/rcs/pair/start", { cookies: "cookie-blob" });
    });

    it("unpairRcs POSTs to /api/v1/rcs/unpair", async () => {
        requestMock.mockResolvedValue({ unpaired: true });
        const result = await unpairRcs();
        expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/rcs/unpair");
        expect(result).toEqual({ unpaired: true });
    });

    it("reauthRcsCookies POSTs cookies to /api/v1/rcs/reauth-cookies", async () => {
        requestMock.mockResolvedValue({ reauthed: true, connected: true });
        await reauthRcsCookies("fresh-cookies");
        expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/rcs/reauth-cookies", { cookies: "fresh-cookies" });
    });
});

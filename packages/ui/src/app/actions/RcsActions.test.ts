import { describe, it, expect, vi, beforeEach } from "vitest";

const {
    requestMock,
    getRcsStatusMock,
    getRcsPairStatusMock,
    startRcsPairingMock,
    unpairRcsMock,
    reauthRcsCookiesMock
} = vi.hoisted(() => ({
    requestMock: vi.fn(),
    getRcsStatusMock: vi.fn(),
    getRcsPairStatusMock: vi.fn(),
    startRcsPairingMock: vi.fn(),
    unpairRcsMock: vi.fn(),
    reauthRcsCookiesMock: vi.fn()
}));
vi.mock("lib/apiClient", () => ({
    apiClient: { request: requestMock },
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn()
}));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        getRcsStatus: getRcsStatusMock,
        getRcsPairStatus: getRcsPairStatusMock,
        startRcsPairing: startRcsPairingMock,
        unpairRcs: unpairRcsMock,
        reauthRcsCookies: reauthRcsCookiesMock
    }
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
    it("getRcsStatus delegates to the strict shared client", async () => {
        const status = {
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "paired",
            phoneID: "pixel-9",
            lastPhoneResponse: "2026-08-05T12:34:56Z",
            phoneResponding: true,
            browserActive: true
        } as const;
        getRcsStatusMock.mockResolvedValue(status);
        const result = await getRcsStatus();
        expect(getRcsStatusMock).toHaveBeenCalledExactlyOnceWith();
        expect(requestMock).not.toHaveBeenCalled();
        expect(result).toBe(status);
    });

    it("getRcsPairStatus delegates to the strict shared client", async () => {
        const pair = { state: "awaiting_emoji", emoji: "🍕" } as const;
        getRcsPairStatusMock.mockResolvedValue(pair);
        const result = await getRcsPairStatus();
        expect(getRcsPairStatusMock).toHaveBeenCalledExactlyOnceWith();
        expect(requestMock).not.toHaveBeenCalled();
        expect(result).toBe(pair);
    });

    it("startRcsPairing delegates raw cookies to the strict shared client", async () => {
        const result = { started: true, state: "pairing" } as const;
        startRcsPairingMock.mockResolvedValue(result);
        await expect(startRcsPairing("  cookie-blob  ")).resolves.toBe(result);
        expect(startRcsPairingMock).toHaveBeenCalledExactlyOnceWith({ cookies: "  cookie-blob  " });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("unpairRcs delegates to the strict shared client without a request body", async () => {
        const response = {
            unpaired: true,
            quiesced: true,
            resumed: true,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        };
        unpairRcsMock.mockResolvedValue(response);
        const result = await unpairRcs();
        expect(unpairRcsMock).toHaveBeenCalledExactlyOnceWith();
        expect(requestMock).not.toHaveBeenCalled();
        expect(result).toBe(response);
    });

    it("reauthRcsCookies delegates the raw cookies to the strict shared client", async () => {
        const result = { reauthed: true, ok: true, connected: true } as const;
        reauthRcsCookiesMock.mockResolvedValue(result);

        await expect(reauthRcsCookies("  fresh-cookies  ")).resolves.toBe(result);

        expect(reauthRcsCookiesMock).toHaveBeenCalledExactlyOnceWith({ cookies: "  fresh-cookies  " });
        expect(requestMock).not.toHaveBeenCalled();
    });
});

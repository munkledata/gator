import { beforeEach, describe, expect, it, vi } from "vitest";

const { clearAlertsRequest, markAlertsAsReadRequest } = vi.hoisted(() => ({
    clearAlertsRequest: vi.fn(),
    markAlertsAsReadRequest: vi.fn()
}));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        clearAlerts: clearAlertsRequest,
        markAlertsAsRead: markAlertsAsReadRequest
    }
}));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn() }));

import { showSuccessToast } from "../utils/ToastUtils";
import { clearAlerts, markAlertsAsRead } from "./NotificationActions";

const mockSuccess = vi.mocked(showSuccessToast);

beforeEach(() => {
    vi.clearAllMocks();
    clearAlertsRequest.mockResolvedValue(undefined);
    markAlertsAsReadRequest.mockResolvedValue(undefined);
});

describe("clearAlerts", () => {
    it("delegates to the contract client and shows a success toast", async () => {
        await clearAlerts();
        expect(clearAlertsRequest).toHaveBeenCalledExactlyOnceWith();
        expect(mockSuccess).toHaveBeenCalledWith({ id: "alerts", description: "Successfully cleared Alerts!" });
    });

    it("does not show success when the contract request fails", async () => {
        const failure = new Error("clear alerts failed");
        clearAlertsRequest.mockRejectedValueOnce(failure);

        await expect(clearAlerts()).rejects.toBe(failure);
        expect(clearAlertsRequest).toHaveBeenCalledExactlyOnceWith();
        expect(mockSuccess).not.toHaveBeenCalled();
    });
});

describe("markAlertsAsRead", () => {
    it("normalizes numeric ids before delegating to the contract client", async () => {
        await markAlertsAsRead([1, 2, 3]);
        expect(markAlertsAsReadRequest).toHaveBeenCalledExactlyOnceWith({ ids: ["1", "2", "3"] });
        expect(mockSuccess).not.toHaveBeenCalled();
    });

    it("propagates contract-client failures without showing a success toast", async () => {
        const failure = new Error("mark alerts read failed");
        markAlertsAsReadRequest.mockRejectedValueOnce(failure);

        await expect(markAlertsAsRead([1])).rejects.toBe(failure);
        expect(markAlertsAsReadRequest).toHaveBeenCalledExactlyOnceWith({ ids: ["1"] });
        expect(mockSuccess).not.toHaveBeenCalled();
    });
});

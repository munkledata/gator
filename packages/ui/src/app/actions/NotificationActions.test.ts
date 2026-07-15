import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("lib/apiClient", () => ({ invoke: vi.fn(), onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn() }));

import { invoke } from "lib/apiClient";
import { showSuccessToast } from "../utils/ToastUtils";
import { clearAlerts, markAlertsAsRead } from "./NotificationActions";

const mockInvoke = vi.mocked(invoke);
const mockSuccess = vi.mocked(showSuccessToast);

beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue(undefined);
});

describe("clearAlerts", () => {
    it("invokes clear-alerts and shows a success toast by default", async () => {
        await clearAlerts();
        expect(mockInvoke).toHaveBeenCalledWith("clear-alerts");
        expect(mockSuccess).toHaveBeenCalledWith({ id: "alerts", description: "Successfully cleared Alerts!" });
    });

    it("suppresses the toast when showToast is false", async () => {
        await clearAlerts(false);
        expect(mockInvoke).toHaveBeenCalledWith("clear-alerts");
        expect(mockSuccess).not.toHaveBeenCalled();
    });
});

describe("markAlertsAsRead", () => {
    it("invokes mark-alerts-as-read with the alert ids and shows no toast", async () => {
        await markAlertsAsRead([1, 2, 3]);
        expect(mockInvoke).toHaveBeenCalledWith("mark-alerts-as-read", [1, 2, 3]);
        expect(mockSuccess).not.toHaveBeenCalled();
    });
});

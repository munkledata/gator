import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLEAR_LOGS_SUCCESS_FIXTURE } from "@bluebubbles/admin-contract";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("lib/apiClient", () => ({ apiClient: { request } }));

import { clearServerLogs } from "./LogActions";

describe("clearServerLogs", () => {
    beforeEach(() => vi.clearAllMocks());

    it("uses the first-class local diagnostics DELETE endpoint", async () => {
        request.mockResolvedValue(CLEAR_LOGS_SUCCESS_FIXTURE);

        await expect(clearServerLogs()).resolves.toEqual(CLEAR_LOGS_SUCCESS_FIXTURE);
        expect(request).toHaveBeenCalledWith("DELETE", "/api/v1/diagnostics/logs");
    });

    it("rejects an incompatible diagnostics result before UI state is changed", async () => {
        request.mockResolvedValue({ ...CLEAR_LOGS_SUCCESS_FIXTURE, complete: "yes" });

        await expect(clearServerLogs()).rejects.toThrow("invalid response for diagnostics-clear-logs");
    });
});

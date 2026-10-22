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

    it("passes the daemon's rejection through before UI state is changed", async () => {
        const rejection = new Error("operation returned an invalid response");
        request.mockRejectedValue(rejection);

        await expect(clearServerLogs()).rejects.toBe(rejection);
    });
});

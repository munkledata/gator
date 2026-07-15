import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("lib/apiClient", () => ({ invoke: vi.fn(), onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }));

import { invoke } from "lib/apiClient";
import { toggleTutorialCompleted, resetApp } from "./GeneralActions";

const mockInvoke = vi.mocked(invoke);

beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue(undefined);
});

describe("GeneralActions", () => {
    it("toggleTutorialCompleted invokes toggle-tutorial with the toggle flag", async () => {
        await toggleTutorialCompleted(true);
        expect(mockInvoke).toHaveBeenCalledWith("toggle-tutorial", { toggle: true });
    });

    it("resetApp invokes reset-app", async () => {
        await resetApp();
        expect(mockInvoke).toHaveBeenCalledWith("reset-app");
    });
});

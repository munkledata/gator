import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));
vi.mock("../utils/IpcUtils", () => ({ updateConfig: vi.fn() }));

import { apiClient, invoke } from "lib/apiClient";
import { updateConfig } from "../utils/IpcUtils";
import { toggleTutorialCompleted, resetApp } from "./GeneralActions";

const mockInvoke = vi.mocked(invoke);
const requestMock = vi.mocked(apiClient.request);
const updateConfigMock = vi.mocked(updateConfig);

const legacyState = () => ({
    bootstrap: {
        configAuthorityMode: "legacy" as const,
        configLegacyCompatibilityConfirmed: true,
        configAuthorityRereadInFlight: false,
        configRevision: 0
    },
    config: { setup_state: "required" as "complete" | "required" }
});

const runToggle = (toggle: boolean, state: ReturnType<typeof legacyState>) =>
    toggleTutorialCompleted(toggle)(vi.fn() as never, () => state as never, undefined);

beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue({ success: true });
    requestMock.mockResolvedValue(undefined);
    updateConfigMock.mockResolvedValue({ setup_state: "complete" });
});

describe("GeneralActions", () => {
    it("toggleTutorialCompleted writes the authoritative setup state", async () => {
        const state = legacyState();
        updateConfigMock.mockImplementation(async patch => {
            state.config.setup_state = patch.setup_state as "complete" | "required";
            state.bootstrap.configRevision += 1;
            return { setup_state: state.config.setup_state } as never;
        });

        await runToggle(true, state);
        expect(updateConfigMock).toHaveBeenCalledWith({ setup_state: "complete" });

        await runToggle(false, state);
        expect(updateConfigMock).toHaveBeenLastCalledWith({ setup_state: "required" });
        expect(requestMock).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", undefined],
        ["wrong", { setup_state: "required" }],
        ["malformed", { setup_state: 1 }]
    ])("rejects a %s successful response that does not confirm completion", async (_label, result) => {
        const state = legacyState();
        updateConfigMock.mockResolvedValueOnce(result as never);

        await expect(runToggle(true, state)).rejects.toThrow(
            "The server did not confirm the requested setup state"
        );
    });

    it("resetApp invokes reset-app", async () => {
        await resetApp();
        expect(mockInvoke).toHaveBeenCalledWith("reset-app");
    });
});

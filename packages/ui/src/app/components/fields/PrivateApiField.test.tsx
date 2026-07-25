import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

// setConfig's reducer + the app store singleton import lib/apiClient.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

const getEnv = vi.fn();
const reinjectHelper = vi.fn();
const getPrivateApiRequirements = vi.fn();
const getPrivateApiStatus = vi.fn();

// PrivateApiField and its two children (PrivateApiRequirements, PrivateApiStatus) all
// import this same module, so one mock covers every IpcUtils call in the tree.
vi.mock("../../utils/IpcUtils", () => ({
    getEnv: (...a: any[]) => getEnv(...a),
    reinjectHelper: (...a: any[]) => reinjectHelper(...a),
    getPrivateApiRequirements: (...a: any[]) => getPrivateApiRequirements(...a),
    getPrivateApiStatus: (...a: any[]) => getPrivateApiStatus(...a)
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { store } from "../../store";
import { setConfig } from "../../slices/ConfigSlice";
import { PrivateApiField } from "./PrivateApiField";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getEnv.mockResolvedValue({ isMinMonterey: false });
    reinjectHelper.mockResolvedValue({ injected: ["Messages"] });
    getPrivateApiRequirements.mockResolvedValue([]);
    getPrivateApiStatus.mockResolvedValue({ connected: false, ft_connected: false });
});

describe("PrivateApiField", () => {
    test("renders both Private API toggles reflecting stored config", () => {
        renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_private_api: true, enable_ft_private_api: false } }
        });

        expect(screen.getByRole("checkbox", { name: "Messages Private API" })).toBeChecked();
        expect(screen.getByRole("checkbox", { name: "FaceTime Private API" })).not.toBeChecked();
    });

    test("uses custom help text when provided", () => {
        renderWithProviders(
            <PrivateApiField helpTextMessages="msg help" helpTextFaceTime="ft help" />
        );

        expect(screen.getByText("msg help")).toBeInTheDocument();
        expect(screen.getByText("ft help")).toBeInTheDocument();
    });

    test("shows the FaceTime Calling sub-field only when FT API is on and OS is Monterey+", async () => {
        getEnv.mockResolvedValue({ isMinMonterey: true });
        renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_ft_private_api: true } }
        });

        expect(
            await screen.findByRole("checkbox", { name: "FaceTime Calling (Experimental)" })
        ).toBeInTheDocument();
    });

    test("hides the FaceTime Calling sub-field when FT API is off", () => {
        renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_ft_private_api: false } }
        });

        expect(
            screen.queryByRole("checkbox", { name: "FaceTime Calling (Experimental)" })
        ).not.toBeInTheDocument();
    });

    test("hides the FaceTime Calling sub-field when FT API is on but OS is below Monterey", async () => {
        getEnv.mockResolvedValue({ isMinMonterey: false });
        renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_ft_private_api: true } }
        });

        // Wait for getEnv to resolve so the Monterey gate has had a chance to run.
        await waitFor(() => expect(getEnv).toHaveBeenCalled());

        expect(
            screen.queryByRole("checkbox", { name: "FaceTime Calling (Experimental)" })
        ).not.toBeInTheDocument();
    });

    test("re-inject reports the injected targets on success", async () => {
        renderWithProviders(<PrivateApiField />);

        await userEvent.click(screen.getByRole("button", { name: "Re-inject Helper" }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "Re-injecting helper into: Messages" })
            )
        );
    });

    test("re-inject reports nothing-to-inject when the list is empty", async () => {
        reinjectHelper.mockResolvedValue({ injected: [] });
        renderWithProviders(<PrivateApiField />);

        await userEvent.click(screen.getByRole("button", { name: "Re-inject Helper" }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("Nothing to inject") })
            )
        );
    });

    test("re-inject surfaces a failure as an error toast", async () => {
        reinjectHelper.mockRejectedValue(new Error("inject failed"));
        renderWithProviders(<PrivateApiField />);

        await userEvent.click(screen.getByRole("button", { name: "Re-inject Helper" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "inject failed" })
            )
        );
    });

    test("toggling the Messages Private API checkbox saves it", async () => {
        store.dispatch(setConfig({ name: "enable_private_api", value: false, saveToDb: false }));
        vi.clearAllMocks();

        renderWithProviders(<PrivateApiField />);
        await userEvent.click(screen.getByRole("checkbox", { name: "Messages Private API" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { enable_private_api: true });
    });
});

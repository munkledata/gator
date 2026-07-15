import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

const getEnv = vi.fn();
const getFindMyKeysStatus = vi.fn();
const importFindMyKeys = vi.fn();

vi.mock("../../utils/IpcUtils", () => ({
    getEnv: (...a: any[]) => getEnv(...a),
    getFindMyKeysStatus: (...a: any[]) => getFindMyKeysStatus(...a),
    importFindMyKeys: (...a: any[]) => importFindMyKeys(...a)
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { FindMyKeysField } from "./FindMyKeysField";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getEnv.mockResolvedValue({ findmyNeedsKeys: true });
    getFindMyKeysStatus.mockResolvedValue({
        LocalStorage: { present: true, valid: true },
        FMIP: { present: true, valid: false }
        // FMF omitted -> "Missing"
    });
    importFindMyKeys.mockResolvedValue({ canceled: true, result: null });
});

describe("FindMyKeysField", () => {
    test("renders nothing when the platform does not need keys", async () => {
        getEnv.mockResolvedValue({ findmyNeedsKeys: false });
        const { container } = renderWithProviders(<FindMyKeysField />);

        // Allow the getEnv effect to resolve, then confirm nothing rendered.
        await waitFor(() => expect(getEnv).toHaveBeenCalled());
        expect(container.querySelector("button")).toBeNull();
        expect(screen.queryByText("Find My Decryption Keys")).not.toBeInTheDocument();
    });

    test("renders per-key badges reflecting each key's status", async () => {
        renderWithProviders(<FindMyKeysField />);

        expect(await screen.findByText("Find My Decryption Keys")).toBeInTheDocument();
        expect(await screen.findByText("Imported")).toBeInTheDocument(); // LocalStorage
        expect(screen.getByText("Invalid")).toBeInTheDocument(); // FMIP present but not valid
        expect(screen.getByText("Missing")).toBeInTheDocument(); // FMF absent
    });

    test("a cancelled import triggers no toast", async () => {
        renderWithProviders(<FindMyKeysField />);
        await userEvent.click(await screen.findByRole("button", { name: /Import Keys/i }));

        await waitFor(() => expect(importFindMyKeys).toHaveBeenCalled());
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("a partial import shows both a success and an error toast", async () => {
        importFindMyKeys.mockResolvedValue({
            canceled: false,
            result: { LocalStorage: "imported", FMIP: "invalid" }
        });
        renderWithProviders(<FindMyKeysField />);
        await userEvent.click(await screen.findByRole("button", { name: /Import Keys/i }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("LocalStorage") })
            )
        );
        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("FMIP (invalid)") })
        );
        // Status is re-fetched after a successful import (mount + post-import).
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);
    });

    test("a thrown import shows an error toast", async () => {
        importFindMyKeys.mockRejectedValue(new Error("nope"));
        renderWithProviders(<FindMyKeysField />);
        await userEvent.click(await screen.findByRole("button", { name: /Import Keys/i }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("nope") })
            )
        );
    });
});

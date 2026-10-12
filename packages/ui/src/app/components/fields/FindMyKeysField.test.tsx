import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

const getEnv = vi.fn();
const getFindMyKeysStatus = vi.fn();
const importFindMyKeys = vi.fn();

vi.mock("../../utils/IpcUtils", () => ({
    getEnv: (...a: any[]) => getEnv(...a),
    getFindMyKeysStatus: (...a: any[]) => getFindMyKeysStatus(...a),
    importFindMyKeys: (...a: any[]) => importFindMyKeys(...a)
}));
vi.mock("../../capabilities", () => ({
    useCapability: vi.fn(() => ({
        status: "ready",
        capability: { availability: "available" },
        available: true
    }))
}));
vi.mock("lib/apiClient", () => ({
    isAdminRouteBridgeAvailable: vi.fn(() => true)
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { KEEP_AWAKE_CHECKBOX_ID } from "./FieldIds";
import { FindMyKeysField } from "./FindMyKeysField";

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => {
    vi.clearAllMocks();
    getEnv.mockResolvedValue({ findmyNeedsKeys: true });
    getFindMyKeysStatus.mockResolvedValue({
        LocalStorage: { present: true, valid: true },
        FMIP: { present: true, valid: false },
        FMF: { present: false, valid: false }
    });
    importFindMyKeys.mockResolvedValue({ canceled: true, result: null });
});

describe("FindMyKeysField", () => {
    test("renders nothing when the platform does not need keys", async () => {
        getEnv.mockResolvedValue({ findmyNeedsKeys: false });
        const { container } = renderWithProviders(<FindMyKeysField />);

        await waitFor(() =>
            expect(
                screen.queryByRole("region", { name: "Find My decryption key requirements" })
            ).not.toBeInTheDocument()
        );
        expect(container.querySelector("button")).toBeNull();
        expect(screen.queryByText("Find My Decryption Keys")).not.toBeInTheDocument();
        expect(getFindMyKeysStatus).not.toHaveBeenCalled();
    });

    test("renders per-key badges reflecting each key's status", async () => {
        renderWithProviders(<FindMyKeysField />);

        expect(await screen.findByRole("heading", { level: 3, name: "Find My Decryption Keys" })).toBeInTheDocument();
        expect(await screen.findByText("Imported")).toBeInTheDocument(); // LocalStorage
        expect(screen.getByText("Invalid")).toBeInTheDocument(); // FMIP present but not valid
        expect(screen.getByText("Missing")).toBeInTheDocument(); // FMF absent
    });

    test("uses Gator product wording and input-neutral import instructions", async () => {
        renderWithProviders(<FindMyKeysField />);

        const region = await screen.findByRole("region", { name: "Find My Decryption Keys" });
        expect(region).toHaveTextContent(
            "Gator needs the three decryption keys to read device and friend locations without code injection."
        );
        expect(region).toHaveTextContent(
            "then select Import Keys from Folder above and choose the generated keys folder."
        );
        expect(region).not.toHaveTextContent("BlueBubbles needs");
        expect(region).not.toHaveTextContent("click the button above");
    });

    test("a failed initial status check shows fixed retry guidance instead of false Missing badges", async () => {
        const rawFailure = "FIND_MY_STATUS_CANARY /Users/example/private/keys";
        getFindMyKeysStatus.mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<FindMyKeysField />);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Could not check Find My decryption key status. Try again.");
        expect(screen.queryByText("Missing")).not.toBeInTheDocument();
        expect(screen.queryByText("Imported")).not.toBeInTheDocument();
        expect(screen.queryByText("Invalid")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        let finishRetry: ((status: Record<string, unknown>) => void) | undefined;
        getFindMyKeysStatus.mockReturnValueOnce(
            new Promise(resolve => {
                finishRetry = resolve;
            })
        );
        const region = screen.getByRole("region", { name: "Find My Decryption Keys" });
        const retry = screen.getByRole("button", { name: "Retry key status check" });
        await userEvent.click(retry);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(retry).toBeDisabled();
        await userEvent.click(retry);
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);

        finishRetry?.({
            LocalStorage: { present: true, valid: true },
            FMIP: { present: true, valid: false },
            FMF: { present: false, valid: false }
        });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText("Imported")).toBeInTheDocument();
        expect(screen.getByText("Invalid")).toBeInTheDocument();
        expect(screen.getByText("Missing")).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole("button", { name: /Import Keys/i })).toHaveFocus());
    });

    test("contains an environment failure and retries without starting a premature key-status check", async () => {
        const rawFailure = "FIND_MY_ENV_CANARY token=private";
        getEnv.mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<FindMyKeysField />);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Could not determine whether Find My decryption keys are required. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(getFindMyKeysStatus).not.toHaveBeenCalled();

        let finishRetry: ((environment: Record<string, unknown>) => void) | undefined;
        getEnv.mockReturnValueOnce(
            new Promise(resolve => {
                finishRetry = resolve;
            })
        );
        const region = screen.getByRole("region", { name: "Find My Decryption Keys" });
        const retry = screen.getByRole("button", { name: "Retry requirement check" });
        await userEvent.click(retry);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(retry).toBeDisabled();
        await userEvent.click(retry);
        expect(getEnv).toHaveBeenCalledTimes(2);
        expect(getFindMyKeysStatus).not.toHaveBeenCalled();

        finishRetry?.({ findmyNeedsKeys: true });

        expect(await screen.findByText("Imported")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByRole("button", { name: /Import Keys/i })).toHaveFocus();
    });

    test("an environment retry that confirms keys are unnecessary moves focus to the next setting", async () => {
        getEnv.mockRejectedValueOnce(new Error("private environment failure"));
        renderWithProviders(
            <>
                <FindMyKeysField />
                <button id={KEEP_AWAKE_CHECKBOX_ID} type="button">
                    Keep macOS Awake
                </button>
            </>
        );

        const retry = await screen.findByRole("button", { name: "Retry requirement check" });
        getEnv.mockResolvedValueOnce({ findmyNeedsKeys: false });
        await userEvent.click(retry);

        const fallback = screen.getByRole("button", { name: "Keep macOS Awake" });
        await waitFor(() => expect(fallback).toHaveFocus());
        expect(screen.queryByRole("button", { name: /Import Keys/i })).not.toBeInTheDocument();
        expect(getFindMyKeysStatus).not.toHaveBeenCalled();
    });

    test("times out both read-only checks and ignores their late results after fresh retries", async () => {
        vi.useFakeTimers();
        const deferred = <T,>() => {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>(resolvePromise => {
                resolve = resolvePromise;
            });
            return { promise, resolve };
        };
        const oldEnvironment = deferred<{ findmyNeedsKeys: boolean }>();
        const oldStatus = deferred<Record<string, { present: boolean; valid: boolean }>>();
        const currentStatus = deferred<Record<string, { present: boolean; valid: boolean }>>();
        getEnv.mockReturnValueOnce(oldEnvironment.promise).mockResolvedValueOnce({ findmyNeedsKeys: true });
        getFindMyKeysStatus.mockReturnValueOnce(oldStatus.promise).mockReturnValueOnce(currentStatus.promise);

        renderWithProviders(<FindMyKeysField />);
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getEnv).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("region", { name: "Find My decryption key requirements" })).toHaveAttribute(
            "aria-busy",
            "true"
        );

        await act(async () => vi.advanceTimersByTimeAsync(4_000));

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Could not determine whether Find My decryption keys are required. Try again."
        );
        expect(getFindMyKeysStatus).not.toHaveBeenCalled();

        const environmentRetry = screen.getByRole("button", { name: "Retry requirement check" });
        await act(async () => {
            environmentRetry.click();
            await vi.advanceTimersByTimeAsync(0);
        });
        const region = screen.getByRole("region", { name: "Find My Decryption Keys" });
        expect(getEnv).toHaveBeenCalledTimes(2);
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(1);
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            oldEnvironment.resolve({ findmyNeedsKeys: false });
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByRole("region", { name: "Find My Decryption Keys" })).toBe(region);
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(1);
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => vi.advanceTimersByTimeAsync(4_000));

        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Could not check Find My decryption key status. Try again."
        );

        const statusRetry = screen.getByRole("button", { name: "Retry key status check" });
        await act(async () => {
            statusRetry.click();
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            oldStatus.resolve({
                LocalStorage: { present: false, valid: false },
                FMIP: { present: false, valid: false },
                FMF: { present: false, valid: false }
            });
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Could not check Find My decryption key status. Try again."
        );
        expect(screen.queryByText("Missing")).not.toBeInTheDocument();

        await act(async () => {
            currentStatus.resolve({
                LocalStorage: { present: true, valid: true },
                FMIP: { present: true, valid: true },
                FMF: { present: true, valid: true }
            });
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getAllByText("Imported")).toHaveLength(3);
        expect(screen.getByRole("button", { name: /Import Keys/i })).toHaveFocus();
    });

    test("a cancelled import triggers no toast", async () => {
        renderWithProviders(<FindMyKeysField />);
        await userEvent.click(await screen.findByRole("button", { name: /Import Keys/i }));

        await waitFor(() => expect(importFindMyKeys).toHaveBeenCalled());
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(1);
    });

    test("a partial import shows both a success and an error toast", async () => {
        importFindMyKeys.mockResolvedValue({
            canceled: false,
            result: { LocalStorage: "imported", FMIP: "invalid", FMF: "missing" }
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
        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("FMF (missing)") })
        );
        // Status is re-fetched after a successful import (mount + post-import).
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);
    });

    test("keeps the last confirmed badges when the post-import status refresh fails", async () => {
        const rawFailure = "FIND_MY_REFRESH_CANARY /Users/example/private/keys";
        getFindMyKeysStatus
            .mockResolvedValueOnce({
                LocalStorage: { present: true, valid: true },
                FMIP: { present: true, valid: false },
                FMF: { present: false, valid: false }
            })
            .mockRejectedValueOnce(new Error(rawFailure));
        importFindMyKeys.mockResolvedValue({
            canceled: false,
            result: { LocalStorage: "imported", FMIP: "invalid", FMF: "missing" }
        });
        renderWithProviders(<FindMyKeysField />);

        expect(await screen.findByText("Imported")).toBeInTheDocument();
        expect(screen.getByText("Invalid")).toBeInTheDocument();
        expect(screen.getByText("Missing")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: /Import Keys/i }));

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Could not check Find My decryption key status. Try again.");
        expect(screen.getByText("Imported")).toBeInTheDocument();
        expect(screen.getByText("Invalid")).toBeInTheDocument();
        expect(screen.getByText("Missing")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);
    });

    test("a thrown import shows a fixed error toast without backend details", async () => {
        importFindMyKeys.mockRejectedValue(new Error("private key path /Users/example/findmy"));
        getFindMyKeysStatus
            .mockResolvedValueOnce({
                LocalStorage: { present: false, valid: false },
                FMIP: { present: false, valid: false },
                FMF: { present: false, valid: false }
            })
            .mockResolvedValueOnce({
                LocalStorage: { present: true, valid: true },
                FMIP: { present: false, valid: false },
                FMF: { present: false, valid: false }
            });
        renderWithProviders(<FindMyKeysField />);
        expect(await screen.findAllByText("Missing")).toHaveLength(3);
        await userEvent.click(await screen.findByRole("button", { name: /Import Keys/i }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith({
                description: "Failed to import Find My keys. Try again."
            })
        );
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2));
        expect(screen.getByText("Imported")).toBeInTheDocument();
        expect(screen.getAllByText("Missing")).toHaveLength(2);
        expect(screen.queryByText(/private key path|Users\/example/i)).not.toBeInTheDocument();
    });

    test("a rejected import with a failed refresh retains badges and marks them stale", async () => {
        const initial = {
            LocalStorage: { present: true, valid: true },
            FMIP: { present: true, valid: false },
            FMF: { present: false, valid: false }
        };
        getFindMyKeysStatus.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error("private refresh"));
        importFindMyKeys.mockRejectedValue(new Error("private partial import"));
        renderWithProviders(<FindMyKeysField />);
        expect(await screen.findByText("Imported")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: /Import Keys/i }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not check Find My decryption key status. Try again."
        );
        expect(screen.getByText("Imported")).toBeInTheDocument();
        expect(screen.getByText("Invalid")).toBeInTheDocument();
        expect(screen.getByText("Missing")).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith({
            description: "Failed to import Find My keys. Try again."
        });
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(2);
    });

    test("synchronously fences duplicate import clicks", async () => {
        let finishImport!: (value: { canceled: boolean; result: null }) => void;
        importFindMyKeys.mockReturnValue(
            new Promise(resolve => {
                finishImport = resolve;
            })
        );
        renderWithProviders(<FindMyKeysField />);
        const button = await screen.findByRole("button", { name: /Import Keys/i });

        button.click();
        button.click();
        expect(importFindMyKeys).toHaveBeenCalledTimes(1);

        finishImport({ canceled: true, result: null });
        await waitFor(() => expect(button).not.toBeDisabled());
        expect(getFindMyKeysStatus).toHaveBeenCalledTimes(1);
    });
});

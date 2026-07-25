import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, waitFor, fireEvent, cleanup } from "../../../test/testUtils";

vi.mock("../../utils/IpcUtils", () => ({
    getVapidPublicKey: vi.fn(),
    generateVapidKeys: vi.fn(),
    setWebPushSubject: vi.fn().mockResolvedValue(undefined),
    disableWebPush: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import {
    getVapidPublicKey,
    generateVapidKeys,
    setWebPushSubject,
    disableWebPush
} from "../../utils/IpcUtils";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { WebPushField } from "./WebPushField";

const notConfigured = { publicKey: null, enabled: false, configured: false, subject: "" };
const configured = { publicKey: "PUBKEY123", enabled: true, configured: true, subject: "mailto:me@x.com" };

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getVapidPublicKey).mockResolvedValue(notConfigured as never);
    vi.mocked(generateVapidKeys).mockResolvedValue({ success: true, publicKey: "PUBKEY123" });
});

describe("WebPushField", () => {
    test("renders the not-configured state after loading status", async () => {
        renderWithProviders(<WebPushField />);

        expect(await screen.findByText("Not set up")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Generate VAPID keys" })).toBeInTheDocument();
        expect(screen.queryByText("PUBKEY123")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    });

    test("renders the configured state with the public key, copy, disable, and regenerate", async () => {
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        renderWithProviders(<WebPushField />);

        expect(await screen.findByText("Configured")).toBeInTheDocument();
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disable" })).toBeInTheDocument();
        expect(screen.getByText(/Regenerating invalidates existing browser subscriptions/)).toBeInTheDocument();
    });

    test("status load failure falls back to not-configured", async () => {
        // Start configured so "Not set up" is NOT the default first render — this way
        // only the .catch(() => setStatus(null)) fallback can produce it.
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Configured");

        // A subsequent refresh whose status load rejects must revert to not-configured.
        vi.mocked(getVapidPublicKey).mockRejectedValue(new Error("boom"));
        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        expect(await screen.findByText("Not set up")).toBeInTheDocument();
    });

    test("generate success toasts and refreshes status", async () => {
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Web Push keys generated." })
        );
        // refresh() calls getVapidPublicKey a second time (once on mount, once after generate).
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("generate failure toasts an error", async () => {
        vi.mocked(generateVapidKeys).mockResolvedValue({ success: false });
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "Failed to generate Web Push keys." })
            )
        );
    });

    test("generate throwing toasts the error message", async () => {
        vi.mocked(generateVapidKeys).mockRejectedValue(new Error("kaboom"));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: "kaboom" }))
        );
    });

    test("disable calls disableWebPush and refreshes", async () => {
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Configured");

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        await waitFor(() => expect(disableWebPush).toHaveBeenCalledTimes(1));
        // refresh() calls getVapidPublicKey a second time (once on mount, once after disable).
        await waitFor(() => expect(getVapidPublicKey).toHaveBeenCalledTimes(2));
    });

    test("blurring the subject with content saves it; empty does not", async () => {
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);

        // Empty blur: no save.
        fireEvent.blur(subject);
        expect(setWebPushSubject).not.toHaveBeenCalled();

        await userEvent.type(subject, "mailto:you@example.com");
        fireEvent.blur(subject);
        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith("mailto:you@example.com"));
    });

    test("blurring a whitespace-only subject does not save (trim guard)", async () => {
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);

        await userEvent.type(subject, "   ");
        fireEvent.blur(subject);

        // saveSubject() returns early on !subject.trim(), so no persistence occurs.
        await Promise.resolve();
        expect(setWebPushSubject).not.toHaveBeenCalled();
    });

    test("a rejected subject save is swallowed (no crash, no error toast)", async () => {
        vi.mocked(setWebPushSubject).mockRejectedValueOnce(new Error("save failed"));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);

        await userEvent.type(subject, "mailto:you@example.com");
        fireEvent.blur(subject);

        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith("mailto:you@example.com"));
        // The try/catch swallows the rejection: it must not surface as an error toast.
        expect(showErrorToast).not.toHaveBeenCalled();
    });
});

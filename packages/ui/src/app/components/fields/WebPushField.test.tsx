import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { act, renderWithProviders, screen, userEvent, waitFor, fireEvent, cleanup } from "../../../test/testUtils";

vi.mock("../../utils/IpcUtils", () => ({
    getVapidPublicKey: vi.fn(),
    generateVapidKeys: vi.fn(),
    setWebPushSubject: vi.fn().mockResolvedValue({ success: true }),
    disableWebPush: vi.fn().mockResolvedValue({ success: true })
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
const disabledWithKeys = {
    publicKey: "PUBKEY123",
    enabled: false,
    configured: true,
    subject: "mailto:me@x.com"
};

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getVapidPublicKey).mockResolvedValue(notConfigured as never);
    vi.mocked(generateVapidKeys).mockResolvedValue({ success: true, publicKey: "PUBKEY123" });
    vi.mocked(setWebPushSubject).mockResolvedValue({ success: true });
    vi.mocked(disableWebPush).mockResolvedValue({ success: true });
});

describe("WebPushField", () => {
    test("renders the not-configured state after loading status", async () => {
        renderWithProviders(<WebPushField />);

        expect(screen.getByRole("heading", { level: 2, name: "Web Push (browser / PWA)" }))
            .toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Web Push configuration" })).toHaveAttribute("aria-busy", "true");
        expect(await screen.findByText("Not set up")).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Web Push configuration" })).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Generate VAPID keys" })).toBeInTheDocument();
        expect(screen.queryByText("PUBKEY123")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    });

    test("coalesces Strict Mode startup status reads", async () => {
        const initialStatus = deferred<typeof configured>();
        vi.mocked(getVapidPublicKey).mockReturnValueOnce(initialStatus.promise as never);
        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );

        await waitFor(() => expect(getVapidPublicKey).toHaveBeenCalledTimes(1));
        initialStatus.resolve(configured);

        expect(await screen.findByText("Enabled")).toBeInTheDocument();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(1);
    });

    test("renders enabled delivery with the public key, copy, disable, and regenerate", async () => {
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        renderWithProviders(<WebPushField />);

        expect(await screen.findByText("Enabled")).toBeInTheDocument();
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disable" })).toBeInTheDocument();
        expect(screen.getByText(/Regenerating invalidates existing browser subscriptions/)).toBeInTheDocument();
    });

    test("distinguishes disabled delivery from missing keys and explains the re-enable tradeoff", async () => {
        vi.mocked(getVapidPublicKey).mockResolvedValue(disabledWithKeys as never);
        renderWithProviders(<WebPushField />);

        expect(await screen.findByText("Disabled — keys retained")).toBeInTheDocument();
        expect(screen.queryByText("Not set up")).not.toBeInTheDocument();
        expect(screen.queryByText("Configured")).not.toBeInTheDocument();
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Regenerate keys and enable" })).toBeInTheDocument();
        expect(screen.getByText(/Regenerating keys will enable it and invalidate/)).toHaveTextContent(
            "clients must re-subscribe"
        );
    });

    test("status load failure is distinct from not configured and can recover", async () => {
        vi.mocked(getVapidPublicKey).mockRejectedValueOnce(
            new Error("privateKey=must-never-be-rendered")
        );
        renderWithProviders(<WebPushField />);

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not load Web Push status. The displayed details may be stale; retry the status check."
        );
        expect(alert).not.toHaveTextContent("must-never-be-rendered");
        expect(screen.queryByText("Not set up")).not.toBeInTheDocument();
        expect(screen.getAllByRole("alert")).toHaveLength(1);

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));
        expect(await screen.findByText("Not set up")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("preserves committed-disable context across repeated failed status retries", async () => {
        const rawFailure = "VAPID_STATUS_CANARY privateKey=must-never-be-rendered";
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error(rawFailure))
            .mockRejectedValueOnce(new Error("SECOND_PRIVATE_STATUS_CANARY"))
            .mockResolvedValueOnce(disabledWithKeys as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
        expect(screen.queryByText("Not set up")).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Web Push was disabled, but the updated status could not be loaded. Retry the status check."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));
        await waitFor(() => expect(getVapidPublicKey).toHaveBeenCalledTimes(3));
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Web Push was disabled, but the updated status could not be loaded. Retry the status check."
        );
        expect(document.body).not.toHaveTextContent("SECOND_PRIVATE_STATUS_CANARY");

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));
        expect(await screen.findByText("Disabled — keys retained")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(4);
    });

    test("generate success toasts and refreshes status", async () => {
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(notConfigured as never)
            .mockResolvedValueOnce(configured as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Web Push keys generated." })
        );
        // refresh() calls getVapidPublicKey a second time (once on mount, once after generate).
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(screen.getByText("Enabled")).toBeInTheDocument();
    });

    test("a committed key rotation reports a stale snapshot honestly when its refresh fails", async () => {
        const rawFailure = "VAPID_REFRESH_CANARY privateKey=must-never-be-rendered";
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Web Push keys were generated, but the updated status could not be loaded. " +
            "The displayed key may be outdated; retry the status check."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("key generation is single-flight until its authoritative refresh settles", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const regenerate = screen.getByRole("button", { name: "Regenerate keys" });

        fireEvent.click(regenerate);
        fireEvent.click(regenerate);

        const region = screen.getByRole("region", { name: "Web Push configuration" });
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(regenerate).toBeDisabled();
        expect(screen.getByRole("button", { name: "Disable" })).toBeDisabled();
        expect(screen.getByLabelText(/Contact subject/)).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        generation.resolve({ success: true, publicKey: "ROTATED_KEY" });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(2));
    });

    test("clicks in one event, before React renders the first, start one write", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const regenerate = screen.getByRole("button", { name: "Regenerate keys" });
        const disable = screen.getByRole("button", { name: "Disable" });

        // One event, no render in between: the later clicks still find both buttons enabled.
        act(() => {
            regenerate.click();
            disable.click();
            regenerate.click();
        });
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(disableWebPush).not.toHaveBeenCalled();
        expect(regenerate).toBeDisabled();

        generation.resolve({ success: true, publicKey: "ROTATED_KEY" });
        await waitFor(() =>
            expect(screen.getByRole("region", { name: "Web Push configuration" })).toHaveAttribute("aria-busy", "false")
        );
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(disableWebPush).not.toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("clicking Generate from a focused edited subject performs the one atomic generation write", async () => {
        const updated = {
            ...configured,
            publicKey: "ROTATED_WITH_SUBJECT",
            subject: "mailto:new@example.com"
        };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(updated as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        await userEvent.clear(subject);
        await userEvent.type(subject, "  mailto:new@example.com  ");
        expect(screen.getByRole("button", { name: "Save subject" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Disable" })).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent(
            "Save this subject before disabling Web Push. Generating keys will save it with the new keys."
        );

        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));

        expect(generateVapidKeys).toHaveBeenCalledExactlyOnceWith("  mailto:new@example.com  ");
        expect(setWebPushSubject).not.toHaveBeenCalled();
        expect(await screen.findByText("ROTATED_WITH_SUBJECT")).toBeInTheDocument();
        expect(subject).toHaveValue("mailto:new@example.com");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("clicking Disable from the focused unchanged subject is not swallowed by blur", async () => {
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(disabledWithKeys as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);
        await userEvent.click(subject);

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        expect(disableWebPush).toHaveBeenCalledTimes(1);
        expect(setWebPushSubject).not.toHaveBeenCalled();
        expect(await screen.findByText("Disabled — keys retained")).toBeInTheDocument();
    });

    test("unmounting during key generation keeps reconciliation but suppresses late UI feedback", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        const { unmount } = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));

        unmount();
        await act(async () => {
            generation.resolve({ success: true, publicKey: "LATE_ROTATION" });
            await generation.promise;
        });

        await waitFor(() => expect(getVapidPublicKey).toHaveBeenCalledTimes(2));
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );

        expect(await screen.findByText("Enabled")).toBeInTheDocument();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "webpush",
            description: "Web Push keys generated."
        });
    });

    test("keeps one key rotation and its authoritative reconciliation across a route remount", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        const rotated = { ...configured, publicKey: "ROTATED_AFTER_REMOUNT" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValue(rotated as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        const firstMount = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        firstMount.unmount();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(1);

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );
        const region = screen.getByRole("region", { name: "Web Push configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByText("PUBKEY123")).toBeInTheDocument();
        const regenerate = screen.getByRole("button", { name: "Regenerate keys" });
        expect(regenerate).toBeDisabled();
        expect(screen.getByRole("button", { name: "Disable" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save subject" })).toBeDisabled();
        expect(screen.getByLabelText(/Contact subject/)).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        fireEvent.click(regenerate);
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(1);

        generation.resolve({ success: true, publicKey: "ROTATED_AFTER_REMOUNT" });

        expect(await screen.findByText("ROTATED_AFTER_REMOUNT")).toBeInTheDocument();
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "webpush",
            description: "Web Push keys generated."
        });

        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
    });

    test("a remount adopts ambiguous key rotation and displays the authoritative result", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        const rotated = { ...configured, publicKey: "ROTATED_AFTER_REJECTED_HANDOFF" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(rotated as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        const firstMount = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        firstMount.unmount();

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );
        expect(screen.getByRole("region", { name: "Web Push configuration" }))
            .toHaveAttribute("aria-busy", "true");

        generation.reject(new Error("PRIVATE_ROTATION_HANDOFF_CANARY"));

        expect(await screen.findByText("ROTATED_AFTER_REJECTED_HANDOFF")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Key generation did not return confirmation. Current status was reloaded; " +
            "review the public key before generating again."
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_ROTATION_HANDOFF_CANARY");
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("a remounted rejected rotation stays blocked when reconciliation fails, then recovers without rotating again", async () => {
        const generation = deferred<{ success: true; publicKey: string }>();
        const rotated = { ...configured, publicKey: "ROTATED_AFTER_RETRY" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error("PRIVATE_HANDOFF_STATUS_CANARY"))
            .mockResolvedValueOnce(rotated as never);
        vi.mocked(generateVapidKeys).mockReturnValueOnce(generation.promise);
        const firstMount = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));
        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledTimes(1));
        firstMount.unmount();

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );
        generation.reject(new Error("PRIVATE_HANDOFF_ROTATION_CANARY"));

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Key generation did not return confirmation, and current status could not be loaded. " +
            "Retry the status check before generating again."
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_HANDOFF_");
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));

        expect(await screen.findByText("ROTATED_AFTER_RETRY")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(3);
    });

    test("a pending disable keeps every Web Push write blocked across a route remount", async () => {
        const pendingDisable = deferred<{ success: true }>();
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(disabledWithKeys as never);
        vi.mocked(disableWebPush).mockReturnValueOnce(pendingDisable.promise);
        const firstMount = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        await userEvent.click(screen.getByRole("button", { name: "Disable" }));
        await waitFor(() => expect(disableWebPush).toHaveBeenCalledTimes(1));
        firstMount.unmount();

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );
        const region = screen.getByRole("region", { name: "Web Push configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        const generate = screen.getByRole("button", { name: "Regenerate keys" });
        const disable = screen.getByRole("button", { name: "Disable" });
        expect(generate).toBeDisabled();
        expect(disable).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save subject" })).toBeDisabled();
        expect(screen.getByLabelText(/Contact subject/)).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        fireEvent.click(generate);
        fireEvent.click(disable);
        expect(generateVapidKeys).not.toHaveBeenCalled();
        expect(disableWebPush).toHaveBeenCalledTimes(1);
        expect(setWebPushSubject).not.toHaveBeenCalled();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(1);

        pendingDisable.resolve({ success: true });

        expect(await screen.findByText("Disabled — keys retained")).toBeInTheDocument();
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(disableWebPush).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("a pending subject save blocks every Web Push mutation across a route remount", async () => {
        const subjectSave = deferred<{ success: true }>();
        const updated = { ...configured, subject: "mailto:new@example.com" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(updated as never);
        vi.mocked(setWebPushSubject).mockReturnValueOnce(subjectSave.promise);
        const firstMount = renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        fireEvent.change(screen.getByLabelText(/Contact subject/), {
            target: { value: "  mailto:new@example.com  " }
        });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));
        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledTimes(1));
        firstMount.unmount();

        renderWithProviders(
            <StrictMode>
                <WebPushField />
            </StrictMode>
        );
        const region = screen.getByRole("region", { name: "Web Push configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByLabelText(/Contact subject/)).toHaveValue("  mailto:new@example.com  ");
        expect(screen.getByLabelText(/Contact subject/)).toBeDisabled();
        const generate = screen.getByRole("button", { name: "Regenerate keys" });
        const disable = screen.getByRole("button", { name: "Disable" });
        expect(generate).toBeDisabled();
        expect(disable).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save subject" })).toBeDisabled();
        fireEvent.click(generate);
        fireEvent.click(disable);
        expect(generateVapidKeys).not.toHaveBeenCalled();
        expect(disableWebPush).not.toHaveBeenCalled();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(1);

        subjectSave.resolve({ success: true });

        expect(await screen.findByDisplayValue("mailto:new@example.com")).toBeInTheDocument();
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(setWebPushSubject).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("a rejected generation reconciles a durably rotated key without inviting another rotation", async () => {
        const rotated = { ...configured, publicKey: "ROTATED_AFTER_REJECTION" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(notConfigured as never)
            .mockResolvedValueOnce(rotated as never);
        vi.mocked(generateVapidKeys).mockRejectedValueOnce(new Error("privateKey=kaboom"));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        expect(await screen.findByText("ROTATED_AFTER_REJECTION")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Key generation did not return confirmation. Current status was reloaded; " +
            "review the public key before generating again."
        );
        expect(document.body).not.toHaveTextContent("kaboom");
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("a rejected generation with unavailable status blocks unsafe retry guidance until status recovers", async () => {
        const rotated = { ...configured, publicKey: "ROTATED_AFTER_RECOVERY" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error("PRIVATE_RECONCILE_FAILURE"))
            .mockResolvedValueOnce(rotated as never);
        vi.mocked(generateVapidKeys).mockRejectedValueOnce(new Error("PRIVATE_GENERATE_REJECTION"));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Regenerate keys" }));

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent(
            "Key generation did not return confirmation, and current status could not be loaded. " +
            "Retry the status check before generating again."
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_");
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));
        expect(await screen.findByText("ROTATED_AFTER_RECOVERY")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
    });

    test.each([
        ["BOM", "\uFEFF"],
        ["non-breaking space", "\u00A0"],
        ["Unicode em space", "\u2003"]
    ])("does not strip a leading %s before generation validation", async (_name, prefix) => {
        const rawSubject = `${prefix}mailto:you@example.com`;
        vi.mocked(generateVapidKeys).mockImplementationOnce(async received => {
            if (received === rawSubject) throw new Error("invalid Web Push subject");
            return { success: true, publicKey: "SHOULD_NOT_SUCCEED" };
        });
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");

        fireEvent.change(screen.getByLabelText(/Contact subject/), {
            target: { value: rawSubject }
        });
        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));

        await waitFor(() => expect(generateVapidKeys).toHaveBeenCalledWith(rawSubject));
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Key generation did not return confirmation. Current status was reloaded; " +
            "review the public key before generating again."
        );
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });

    test("passes a nonempty ASCII-space-padded subject raw and blocks an ASCII-spaces-only draft", async () => {
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: "  mailto:you@example.com  " } });
        await userEvent.click(screen.getByRole("button", { name: "Generate VAPID keys" }));
        await waitFor(() =>
            expect(generateVapidKeys).toHaveBeenLastCalledWith("  mailto:you@example.com  ")
        );

        fireEvent.change(subject, { target: { value: "   " } });
        expect(screen.getByRole("button", { name: "Generate VAPID keys" })).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "The contact subject cannot be empty or only spaces."
        );
        expect(generateVapidKeys).toHaveBeenCalledTimes(1);
    });

    test("disable refreshes into the truthful retained-key disabled state", async () => {
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(disabledWithKeys as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        await waitFor(() => expect(disableWebPush).toHaveBeenCalledTimes(1));
        // refresh() calls getVapidPublicKey a second time (once on mount, once after disable).
        await waitFor(() => expect(getVapidPublicKey).toHaveBeenCalledTimes(2));
        expect(await screen.findByText("Disabled — keys retained")).toBeInTheDocument();
        expect(screen.queryByText("Configured")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Regenerate keys and enable" })).toBeInTheDocument();
    });

    test("marks the named region busy while disable is pending", async () => {
        const pendingDisable = deferred<{ success: true }>();
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        vi.mocked(disableWebPush).mockReturnValueOnce(pendingDisable.promise);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        const region = screen.getByRole("region", { name: "Web Push configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeDisabled();

        pendingDisable.resolve({ success: true });
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
    });

    test("a rejected disable reconciles the current server state without rendering backend details", async () => {
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(disabledWithKeys as never);
        vi.mocked(disableWebPush).mockRejectedValueOnce(
            new Error("privateKey=must-never-be-rendered")
        );
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");

        await userEvent.click(screen.getByRole("button", { name: "Disable" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "The disable request did not return confirmation. Current status was reloaded; " +
            "review it before trying again."
        );
        expect(alert).not.toHaveTextContent("must-never-be-rendered");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.getByText("Disabled — keys retained")).toBeInTheDocument();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("subject changes require the explicit Save subject action", async () => {
        const updated = { ...notConfigured, subject: "mailto:you@example.com" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(notConfigured as never)
            .mockResolvedValueOnce(updated as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);
        const save = screen.getByRole("button", { name: "Save subject" });

        expect(save).toBeDisabled();
        fireEvent.blur(subject);
        expect(setWebPushSubject).not.toHaveBeenCalled();

        await userEvent.type(subject, "mailto:you@example.com");
        fireEvent.blur(subject);
        expect(setWebPushSubject).not.toHaveBeenCalled();
        expect(save).toBeEnabled();
        await userEvent.click(save);
        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith("mailto:you@example.com"));
        expect(subject).toHaveValue("mailto:you@example.com");
    });

    test("a cleared subject blocks every write with accurate recovery guidance", async () => {
        vi.mocked(getVapidPublicKey).mockResolvedValue(configured as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        await userEvent.clear(subject);

        expect(screen.getByRole("button", { name: "Save subject" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Disable" })).toBeDisabled();
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent(
            "The contact subject cannot be empty or only spaces. " +
            "Restore the saved subject or enter a valid value."
        );
        expect(subject).toHaveAttribute("aria-invalid", "true");
        expect(alert.id).not.toBe("");
        expect(subject.getAttribute("aria-describedby")?.split(/\s+/)).toContain(alert.id);
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(setWebPushSubject).not.toHaveBeenCalled();
        expect(generateVapidKeys).not.toHaveBeenCalled();
        expect(disableWebPush).not.toHaveBeenCalled();
    });

    test("a rejected subject save reconciles the authoritative current value", async () => {
        const updated = { ...configured, subject: "mailto:you@example.com" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockResolvedValueOnce(updated as never);
        vi.mocked(setWebPushSubject).mockRejectedValueOnce(
            new Error("privateKey=must-never-be-rendered")
        );
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: "mailto:you@example.com" } });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));

        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith("mailto:you@example.com"));
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "The subject save did not return confirmation. Current status was reloaded; " +
            "review the value before trying again."
        );
        expect(alert).not.toHaveTextContent("must-never-be-rendered");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(subject).toHaveAttribute("aria-invalid", "true");
        expect(subject).toHaveValue("mailto:you@example.com");
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("button", { name: "Save subject" })).toBeDisabled();
    });

    test("a rejected subject save with unavailable status keeps outcome-neutral guidance until recovery", async () => {
        const updated = { ...configured, subject: "mailto:new@example.com" };
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error("PRIVATE_SUBJECT_RECONCILE_FAILURE"))
            .mockResolvedValueOnce(updated as never);
        vi.mocked(setWebPushSubject).mockRejectedValueOnce(new Error("PRIVATE_SUBJECT_SAVE_REJECTION"));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: "mailto:new@example.com" } });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));

        expect(await screen.findByText("Status unavailable")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "The subject save did not return confirmation, and current status could not be loaded. " +
            "Retry the status check before editing again."
        );
        expect(subject).toHaveValue("mailto:me@x.com");
        expect(document.body).not.toHaveTextContent("PRIVATE_");

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));

        expect(await screen.findByDisplayValue("mailto:new@example.com")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(getVapidPublicKey).toHaveBeenCalledTimes(3);
    });

    test("subject save stays busy through refresh and renders only the normalized confirmed value", async () => {
        const refreshedStatus = deferred<typeof configured>();
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockReturnValueOnce(refreshedStatus.promise as never);
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: "  mailto:new@example.com  " } });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));

        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith("  mailto:new@example.com  "));
        const region = screen.getByRole("region", { name: "Web Push configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(subject).toBeDisabled();
        expect(screen.getByRole("button", { name: "Regenerate keys" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Disable" })).toBeDisabled();

        refreshedStatus.resolve({ ...configured, subject: "mailto:new@example.com" });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(subject).toHaveValue("mailto:new@example.com");
        expect(subject).toBeEnabled();
    });

    test("a committed subject save rolls back the display when status reload fails", async () => {
        const rawFailure = "VAPID_SUBJECT_REFRESH_CANARY privateKey=must-never-be-rendered";
        vi.mocked(getVapidPublicKey)
            .mockResolvedValueOnce(configured as never)
            .mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<WebPushField />);
        await screen.findByText("Enabled");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: "mailto:new@example.com" } });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "The Web Push contact subject was saved, but the updated status could not be loaded. " +
            "Retry the status check."
        );
        expect(subject).toHaveValue("mailto:me@x.com");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(setWebPushSubject).toHaveBeenCalledTimes(1);
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test.each([
        ["BOM", "\uFEFF"],
        ["non-breaking space", "\u00A0"],
        ["Unicode em space", "\u2003"]
    ])("passes a leading %s raw to subject validation", async (_name, prefix) => {
        const rawSubject = `${prefix}mailto:you@example.com`;
        vi.mocked(setWebPushSubject).mockImplementationOnce(async received => {
            if (received === rawSubject) throw new Error("invalid Web Push subject");
            return { success: true };
        });
        renderWithProviders(<WebPushField />);
        await screen.findByText("Not set up");
        const subject = screen.getByLabelText(/Contact subject/);

        fireEvent.change(subject, { target: { value: rawSubject } });
        await userEvent.click(screen.getByRole("button", { name: "Save subject" }));

        await waitFor(() => expect(setWebPushSubject).toHaveBeenCalledWith(rawSubject));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The subject save did not return confirmation. Current status was reloaded; " +
            "review the value before trying again."
        );
        expect(getVapidPublicKey).toHaveBeenCalledTimes(2);
    });
});

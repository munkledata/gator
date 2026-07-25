import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// testUtils' store imports slices that pull in lib/apiClient; stub it so nothing hits a socket.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));

// Toasts render via @mantine/notifications; stub so we can assert without a provider.
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

// The bridge/pairing API seams — the layout's whole behaviour is driven off these.
const { getRcsStatus, getRcsPairStatus, startRcsPairing, unpairRcs, reauthRcsCookies } = vi.hoisted(() => ({
    getRcsStatus: vi.fn(),
    getRcsPairStatus: vi.fn(),
    startRcsPairing: vi.fn(),
    unpairRcs: vi.fn(),
    reauthRcsCookies: vi.fn()
}));
vi.mock("../../actions/RcsActions", () => ({
    getRcsStatus,
    getRcsPairStatus,
    startRcsPairing,
    unpairRcs,
    reauthRcsCookies
}));

import { RcsLayout } from "./RcsLayout";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getRcsPairStatus.mockResolvedValue({ state: "idle" });
});

describe("RcsLayout", () => {
    test("shows a loading state until the first status arrives", () => {
        getRcsStatus.mockReturnValue(new Promise(() => {})); // never resolves
        renderWithProviders(<RcsLayout />);

        expect(screen.getByText(/Loading RCS bridge status/i)).toBeInTheDocument();
    });

    test("when disabled, offers to enable the bridge", async () => {
        getRcsStatus.mockResolvedValue({ enabled: false, running: false, paired: false, connected: false, state: "disabled" });
        renderWithProviders(<RcsLayout />);

        const enableBtn = await screen.findByRole("button", { name: "Enable RCS bridge" });
        await userEvent.click(enableBtn);

        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("when paired and connected, shows status and can unpair", async () => {
        getRcsStatus.mockResolvedValue({
            enabled: true, running: true, paired: true, connected: true, state: "connected", phoneID: "phone-abc"
        });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText("Paired")).toBeInTheDocument();
        expect(screen.getByText("Connected")).toBeInTheDocument();
        expect(screen.getByText("phone-abc")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Unpair" }));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(unpairRcs).toHaveBeenCalled();
    });

    test("unpaired shows the cookie form and starts pairing", async () => {
        getRcsStatus.mockResolvedValue({ enabled: true, running: true, paired: false, connected: false, state: "unpaired" });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        startRcsPairing.mockResolvedValue({ state: "pairing" });
        renderWithProviders(<RcsLayout />);

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        await userEvent.click(screen.getByRole("button", { name: "Start pairing" }));

        expect(startRcsPairing).toHaveBeenCalledWith("curl 'https://messages.google.com/' -H 'cookie: SID=x'");
    });

    test("when start-pairing rejects, surfaces an error toast and no success toast", async () => {
        getRcsStatus.mockResolvedValue({ enabled: true, running: true, paired: false, connected: false, state: "unpaired" });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        startRcsPairing.mockRejectedValue(new Error("boom"));
        renderWithProviders(<RcsLayout />);

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        await userEvent.click(screen.getByRole("button", { name: "Start pairing" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("boom") })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("when the pair state is 'failed', shows the failure alert and a Retry pairing form", async () => {
        getRcsStatus.mockResolvedValue({ enabled: true, running: true, paired: false, connected: false, state: "unpaired" });
        getRcsPairStatus.mockResolvedValue({ state: "failed", error: "cookies rejected by Google" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText("cookies rejected by Google")).toBeInTheDocument();
        expect(await screen.findByRole("button", { name: "Retry pairing" })).toBeInTheDocument();
    });

    test("when paired but disconnected, re-authenticates with fresh cookies", async () => {
        getRcsStatus.mockResolvedValue({
            enabled: true, running: true, paired: true, connected: false, state: "disconnected", phoneID: "phone-abc"
        });
        reauthRcsCookies.mockResolvedValue(undefined);
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText(/Session expired — re-authenticate/i)).toBeInTheDocument();

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=fresh'");
        await userEvent.click(screen.getByRole("button", { name: "Re-authenticate" }));

        expect(reauthRcsCookies).toHaveBeenCalledWith("curl 'https://messages.google.com/' -H 'cookie: SID=fresh'");
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("when re-authentication rejects, surfaces an error toast", async () => {
        getRcsStatus.mockResolvedValue({
            enabled: true, running: true, paired: true, connected: false, state: "disconnected", phoneID: "phone-abc"
        });
        reauthRcsCookies.mockRejectedValue(new Error("stale"));
        renderWithProviders(<RcsLayout />);

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        await userEvent.click(screen.getByRole("button", { name: "Re-authenticate" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("stale") })
        );
    });

    test("when enabled but the sidecar is not yet running, shows the starting spinner", async () => {
        getRcsStatus.mockResolvedValue({ enabled: true, running: false, paired: false, connected: false, state: "starting" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText(/Starting the RCS sidecar/i)).toBeInTheDocument();
    });

    test("when unpair rejects, surfaces an error toast", async () => {
        getRcsStatus.mockResolvedValue({
            enabled: true, running: true, paired: true, connected: true, state: "connected", phoneID: "phone-abc"
        });
        unpairRcs.mockRejectedValue(new Error("nope"));
        renderWithProviders(<RcsLayout />);

        await userEvent.click(await screen.findByRole("button", { name: "Unpair" }));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("nope") })
        );
    });

    test("awaiting the emoji tap, renders the emoji prompt", async () => {
        getRcsStatus.mockResolvedValue({ enabled: true, running: true, paired: false, connected: false, state: "pairing" });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_emoji", emoji: "🎉" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText(/Tap this emoji on your phone/i)).toBeInTheDocument();
        expect(screen.getByText("🎉")).toBeInTheDocument();
    });
});

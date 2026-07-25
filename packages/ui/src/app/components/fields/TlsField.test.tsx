import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, waitFor, fireEvent, cleanup } from "../../../test/testUtils";

// TlsField calls invoke('get-tls-status') / invoke('issue-letsencrypt') directly, and
// setConfig also fires invoke('set-config', ...). One mock serves all; we route by channel.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { TlsField } from "./TlsField";

// Module-level knobs the mocked invoke reads.
let tlsStatus: any = null;
let issueResult: any = { success: true };

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    tlsStatus = null;
    issueResult = { success: true };
    vi.mocked(invoke).mockImplementation(async (channel: string) => {
        if (channel === "get-tls-status") return tlsStatus;
        if (channel === "issue-letsencrypt") return issueResult;
        return undefined; // set-config and anything else
    });
});

const enabled = (extra: Record<string, unknown> = {}) => ({
    preloadedState: { config: { tls_enabled: true, ...extra } }
});

describe("TlsField", () => {
    test("disabled: shows only the switch + blurb, no cert-type controls", () => {
        renderWithProviders(<TlsField />);

        expect(screen.getByLabelText(/Serve HTTPS/i)).not.toBeChecked();
        expect(screen.queryByLabelText("HTTPS port")).not.toBeInTheDocument();
    });

    test("toggling the switch on saves tls_enabled=true", async () => {
        renderWithProviders(<TlsField />);

        await userEvent.click(screen.getByLabelText(/Serve HTTPS/i));

        expect(invoke).toHaveBeenCalledWith("set-config", { tls_enabled: true });
    });

    test("enabled self-signed: shows cert type, port, domain; no cert yet", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "self-signed" }));

        expect(await screen.findByText("None yet")).toBeInTheDocument();
        expect(screen.getByLabelText("HTTPS port")).toHaveValue("1235");
        expect(screen.getByPlaceholderText("bb.example.com")).toBeInTheDocument();
        // get-tls-status is queried on mount.
        expect(invoke).toHaveBeenCalledWith("get-tls-status");
    });

    test("changing the HTTPS port saves it", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "self-signed" }));
        await screen.findByText("None yet");

        fireEvent.change(screen.getByLabelText("HTTPS port"), { target: { value: "8443" } });

        await waitFor(() => expect(invoke).toHaveBeenCalledWith("set-config", { tls_port: 8443 }));
    });

    test("blurring the domain saves the trimmed value", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "self-signed" }));
        await screen.findByText("None yet");
        const domain = screen.getByPlaceholderText("bb.example.com");

        await userEvent.type(domain, "  bb.example.org  ");
        fireEvent.blur(domain);

        await waitFor(() => expect(invoke).toHaveBeenCalledWith("set-config", { tls_domain: "bb.example.org" }));
    });

    test("custom mode: shows cert + key path inputs and saves on blur", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "custom" }));
        await screen.findByText(/A certificate will be generated\/loaded/);
        const cert = screen.getByPlaceholderText("/path/to/fullchain.pem");

        await userEvent.type(cert, "/etc/cert.pem");
        fireEvent.blur(cert);

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("set-config", { tls_cert_path: "/etc/cert.pem" })
        );
        expect(screen.getByPlaceholderText("/path/to/privkey.pem")).toBeInTheDocument();
    });

    test("letsencrypt mode: rejects issuing with no domain/email", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "letsencrypt" }));

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Enter a domain and an account email first." })
        );
        expect(invoke).not.toHaveBeenCalledWith("issue-letsencrypt", expect.anything());
    });

    test("letsencrypt mode: issues a certificate on success and toasts", async () => {
        issueResult = { success: true };
        renderWithProviders(
            <TlsField />,
            enabled({ tls_mode: "letsencrypt", tls_domain: "bb.example.com", acme_email: "me@example.com" })
        );

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("issue-letsencrypt", {
                domain: "bb.example.com",
                email: "me@example.com",
                staging: false
            })
        );
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: expect.stringContaining("Certificate issued!") })
        );
    });

    test("letsencrypt mode: surfaces an issuance failure message", async () => {
        issueResult = { success: false, message: "dns challenge failed" };
        renderWithProviders(
            <TlsField />,
            enabled({ tls_mode: "letsencrypt", tls_domain: "bb.example.com", acme_email: "me@example.com" })
        );

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "dns challenge failed" })
            )
        );
    });

    test("letsencrypt mode: surfaces a thrown/rejected invoke via the catch block", async () => {
        // Unlike the {success:false} path, this exercises the try/catch: invoke itself rejects.
        renderWithProviders(
            <TlsField />,
            enabled({ tls_mode: "letsencrypt", tls_domain: "bb.example.com", acme_email: "me@example.com" })
        );
        // Only reject the issuance call; get-tls-status must still resolve for the mount.
        vi.mocked(invoke).mockImplementation(async (channel: string) => {
            if (channel === "get-tls-status") return tlsStatus;
            if (channel === "issue-letsencrypt") throw new Error("network down");
            return undefined;
        });

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "network down" })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("shows a valid certificate's details and a green badge", async () => {
        const future = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
        tlsStatus = {
            enabled: true,
            port: 1235,
            mode: "letsencrypt",
            domain: "bb.example.com",
            hasCert: true,
            certExpiry: future,
            issuer: "Let's Encrypt",
            subjectAltName: "bb.example.com, www.bb.example.com"
        };
        renderWithProviders(<TlsField />, enabled({ tls_mode: "letsencrypt" }));

        expect(await screen.findByText("Valid")).toBeInTheDocument();
        expect(screen.getByText("bb.example.com")).toBeInTheDocument();
        expect(screen.getByText("Let's Encrypt")).toBeInTheDocument();
        expect(screen.getByText(/Covers:/)).toBeInTheDocument();
        // With a cert already present in LE mode, the button offers a renewal.
        expect(screen.getByRole("button", { name: "Renew certificate now" })).toBeInTheDocument();
    });

    test("shows an 'Expiring soon' (yellow) badge for a cert inside the 14-day window", async () => {
        const soon = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        tlsStatus = {
            enabled: true, port: 1235, mode: "letsencrypt", domain: "bb.example.com",
            hasCert: true, certExpiry: soon, issuer: "Let's Encrypt", subjectAltName: null
        };
        renderWithProviders(<TlsField />, enabled({ tls_mode: "letsencrypt" }));

        // The boundary branch: not expired, not plain "Valid", but the yellow "Expiring soon".
        expect(await screen.findByText("Expiring soon")).toBeInTheDocument();
        expect(screen.queryByText("Valid")).not.toBeInTheDocument();
        expect(screen.queryByText("Expired")).not.toBeInTheDocument();
        // The Expires line reflects the near-term countdown.
        expect(screen.getByText(/in 7 days/)).toBeInTheDocument();
    });

    test("shows an expired badge for a past expiry", async () => {
        const past = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
        tlsStatus = {
            enabled: true, port: 1235, mode: "self-signed", domain: "bb.example.com",
            hasCert: true, certExpiry: past, issuer: "self", subjectAltName: null
        };
        renderWithProviders(<TlsField />, enabled({ tls_mode: "self-signed" }));

        expect(await screen.findByText("Expired")).toBeInTheDocument();
    });

    test("Refresh re-queries the certificate status", async () => {
        renderWithProviders(<TlsField />, enabled({ tls_mode: "self-signed" }));
        await screen.findByText("None yet");
        const before = vi.mocked(invoke).mock.calls.filter(c => c[0] === "get-tls-status").length;

        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        await waitFor(() => {
            const after = vi.mocked(invoke).mock.calls.filter(c => c[0] === "get-tls-status").length;
            expect(after).toBeGreaterThan(before);
        });
    });
});

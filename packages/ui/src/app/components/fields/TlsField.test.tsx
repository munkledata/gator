import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { act, renderWithProviders, screen, userEvent, waitFor, fireEvent, cleanup } from "../../../test/testUtils";

const canonicalTlsOverrides = (patch: Record<string, unknown>): Record<string, unknown> => {
    const canonical: Record<string, unknown> = {};
    const echoedFields = [
        "tlsEnabled",
        "tlsPort",
        "tlsMode",
        "tlsCertPath",
        "tlsKeyPath",
        "tlsDomain",
        "acmeEmail",
        "acmeStaging"
    ] as const;
    for (const key of echoedFields) {
        if (Object.hasOwn(patch, key)) canonical[key] = patch[key];
    }
    return canonical;
};

let confirmedTlsConfig: Record<string, unknown> = {};

// TlsField uses typed TLS routes; invoke remains only for unrelated shell actions.
vi.mock("lib/apiClient", () => ({
    ApiError: class ApiError extends Error {
        constructor(
            message: string,
            readonly status: number,
            readonly type?: string
        ) {
            super(message);
        }
    },
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {
        request: vi.fn(async (_method: string, _path: string, patch: Record<string, unknown>) => {
            confirmedTlsConfig = {
                ...confirmedTlsConfig,
                ...canonicalTlsOverrides(patch)
            };
            return { ...SANITIZED_CONFIG_FIXTURE, ...confirmedTlsConfig };
        })
    }
}));
const getTlsStatus = vi.fn();
const issueLetsEncrypt = vi.fn();
vi.mock("lib/adminContractClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/adminContractClient")>();
    return {
        ...actual,
        adminContractClient: {
            ...actual.adminContractClient,
            getTlsStatus: (...args: unknown[]) => getTlsStatus(...args),
            issueLetsEncrypt: (...args: unknown[]) => issueLetsEncrypt(...args)
        }
    };
});
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ApiError, apiClient, invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { configItem } from "../../configContract";
import { setConfig } from "../../slices/ConfigSlice";
import { TLS_STATUS_VISIBLE_TIMEOUT_MS, TlsField } from "./TlsField";

const PORT_ERROR = "Enter a whole number from 1 to 65535. The saved port was kept.";

/** The body of every config write, in order. */
const configWritePatches = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config")
        .map(([, , patch]) => patch);

const runtimeStatus = (overrides: Record<string, unknown> = {}) => ({
    configuredEnabled: true,
    configuredPort: 1235,
    configuredMode: "self-signed",
    configuredCertificateSource: "self-signed",
    serving: false,
    boundPort: null,
    effectiveCertificateSource: null,
    certificate: null,
    fallback: false,
    degraded: false,
    restartRequired: true,
    ...overrides
});

const servingStatus = (overrides: Record<string, unknown> = {}) =>
    runtimeStatus({
        serving: true,
        boundPort: 1235,
        effectiveCertificateSource: "self-signed",
        certificate: {
            domain: "bb.example.com",
            certExpiry: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
            issuer: "Example issuer",
            subjectAltName: "DNS:bb.example.com"
        },
        restartRequired: false,
        ...overrides
    });

let tlsStatus: any = runtimeStatus();
let issueResult: any = {
    success: true,
    certExpiry: "2030-01-01T00:00:00.000Z",
    status: runtimeStatus()
};

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => {
    vi.clearAllMocks();
    confirmedTlsConfig = { tlsEnabled: true, tlsMode: "self-signed" };
    tlsStatus = runtimeStatus();
    issueResult = {
        success: true,
        certExpiry: "2030-01-01T00:00:00.000Z",
        status: runtimeStatus()
    };
    getTlsStatus.mockImplementation(async () => structuredClone(tlsStatus));
    issueLetsEncrypt.mockImplementation(async () => structuredClone(issueResult));
    vi.mocked(invoke).mockImplementation(async (channel: string) => {
        if (channel === "issue-letsencrypt") return issueResult;
        return undefined;
    });
});

const enabled = (extra: Record<string, unknown> = {}) => {
    confirmedTlsConfig = {
        tlsEnabled: true,
        ...canonicalTlsOverrides(extra)
    };
    return { preloadedState: { config: { tlsEnabled: true, ...extra } } };
};

describe("TlsField", () => {
    test("disabled: hides desired-setting controls but still shows actual runtime status", async () => {
        tlsStatus = runtimeStatus({ configuredEnabled: false, restartRequired: false });
        renderWithProviders(<TlsField />);

        const enabledSwitch = screen.getByLabelText(/Serve HTTPS/i);
        expect(enabledSwitch).not.toBeChecked();
        expect(enabledSwitch).toHaveAccessibleDescription(/terminate TLS itself on a dedicated port/i);
        expect(screen.queryByLabelText("HTTPS port")).not.toBeInTheDocument();
        expect(await screen.findByText("Not serving")).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "HTTPS runtime status" })).toBeInTheDocument();
    });

    test("toggling the switch on saves tlsEnabled=true", async () => {
        renderWithProviders(<TlsField />);

        await userEvent.click(screen.getByLabelText(/Serve HTTPS/i));

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { tlsEnabled: true });
    });

    test("enabled self-signed: shows cert type, port, domain; no cert yet", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByText("Not serving")).toBeInTheDocument();
        const certificateType = screen.getByRole("combobox", { name: "Certificate type" });
        expect(certificateType.tagName).toBe("SELECT");
        expect(screen.getByLabelText("HTTPS port")).toHaveValue(1235);
        expect(screen.getByLabelText("Domain")).toHaveAccessibleDescription(/The hostname clients use to connect/);
        await userEvent.selectOptions(certificateType, "custom");
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { tlsMode: "custom" });
        certificateType.append(new Option("Unsupported", "unsupported"));
        await userEvent.selectOptions(certificateType, "unsupported");
        expect(apiClient.request).not.toHaveBeenCalledWith("POST", "/api/v1/admin/config", { tlsMode: "unsupported" });
        expect(getTlsStatus).toHaveBeenCalledWith();
        expect(invoke).not.toHaveBeenCalledWith("get-tls-status");
    });

    test("changing the HTTPS port saves it when the box is left, and refuses invalid ports", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");

        const portInput = screen.getByRole("spinbutton", { name: "HTTPS port" });
        expect(portInput).toHaveAttribute("min", "1");
        expect(portInput).toHaveAttribute("max", "65535");
        expect(portInput).toHaveAttribute("step", "1");
        fireEvent.change(portInput, { target: { value: "8443" } });
        fireEvent.blur(portInput);

        await waitFor(() => expect(configWritePatches()).toEqual([{ tlsPort: 8443 }]));
        await waitFor(() => expect(portInput).toHaveValue(8443));

        // Out-of-range and non-whole ports are refused, never clamped: no write, saved value back.
        for (const value of ["70000", "0.5", "-1", "0"]) {
            fireEvent.change(portInput, { target: { value } });
            fireEvent.blur(portInput);
            expect(portInput).toHaveValue(8443);
            expect(screen.getByText(PORT_ERROR)).toHaveAttribute("role", "alert");
            expect(portInput).toHaveAttribute("aria-invalid", "true");
        }
        expect(configWritePatches()).toEqual([{ tlsPort: 8443 }]);

        // Typing again clears the error.
        fireEvent.change(portInput, { target: { value: "9443" } });
        expect(screen.queryByText(PORT_ERROR)).not.toBeInTheDocument();
    });

    test("the HTTPS port saves exactly the typed value once, on Enter", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed", tlsPort: 8443 }));
        await screen.findByText("Not serving");
        const portInput = screen.getByRole("spinbutton", { name: "HTTPS port" });
        expect(portInput).toHaveValue(8443);

        await userEvent.clear(portInput);
        expect(portInput).toHaveValue(null);
        await userEvent.type(portInput, "9443");
        expect(portInput).toHaveValue(9443);
        expect(configWritePatches()).toEqual([]);

        await userEvent.keyboard("{Enter}");
        expect(portInput).not.toHaveFocus();
        await waitFor(() => expect(configWritePatches()).toEqual([{ tlsPort: 9443 }]));
        expect(portInput).toHaveValue(9443);
    });

    test.each(["", "0", "70000"])("leaving the HTTPS port as %j saves nothing and keeps the port", async typed => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed", tlsPort: 8443 }));
        await screen.findByText("Not serving");
        const portInput = screen.getByRole("spinbutton", { name: "HTTPS port" });

        await userEvent.clear(portInput);
        if (typed !== "") await userEvent.type(portInput, typed);
        await userEvent.tab();

        expect(portInput).toHaveValue(8443);
        expect(screen.getByText(PORT_ERROR)).toHaveAttribute("role", "alert");
        expect(portInput).toHaveAccessibleDescription(PORT_ERROR);
        expect(configWritePatches()).toEqual([]);
        expect(screen.queryByText(/HTTPS settings were edited/)).not.toBeInTheDocument();
    });

    test("rejects a fractional HTTPS port without marking TLS status stale", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        vi.mocked(apiClient.request).mockClear();

        const portInput = screen.getByRole("spinbutton", { name: "HTTPS port" });
        fireEvent.change(portInput, { target: { value: "8443.5" } });
        fireEvent.blur(portInput);

        expect(portInput).toHaveValue(1235);
        expect(screen.getByText(PORT_ERROR)).toHaveAttribute("role", "alert");
        expect(apiClient.request).not.toHaveBeenCalled();
        expect(
            screen.queryByText(/HTTPS settings were edited\. Refresh after the save settles/i)
        ).not.toBeInTheDocument();
    });

    test("blurring the domain saves the trimmed value", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        const domain = screen.getByLabelText("Domain");

        await userEvent.type(domain, "  bb.example.org  ");
        fireEvent.blur(domain);

        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
                tlsDomain: "bb.example.org"
            })
        );
    });

    test("disables a setting's control while it saves, and only that control", async () => {
        const defaultRequest = vi.mocked(apiClient.request).getMockImplementation();
        let finishSave!: () => void;
        const held = new Promise<void>(resolve => {
            finishSave = resolve;
        });
        vi.mocked(apiClient.request).mockImplementation(async (method, path, body) => {
            if (method === "POST" && path === "/api/v1/admin/config") await held;
            return defaultRequest?.(method, path, body);
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        const domain = screen.getByLabelText("Domain");

        await userEvent.type(domain, "bb.example.org");
        fireEvent.blur(domain);

        await waitFor(() => expect(domain).toBeDisabled());
        expect(screen.getByLabelText("HTTPS port")).toBeEnabled();
        expect(screen.getByLabelText(/Serve HTTPS/i)).toBeEnabled();
        finishSave();
        await waitFor(() => expect(domain).toBeEnabled());
        expect(configWritePatches()).toEqual([{ tlsDomain: "bb.example.org" }]);
    });

    test.each([
        { mode: "letsencrypt", labels: ["Domain", "Account email"] },
        { mode: "custom", labels: ["Certificate file (PEM)", "Private key file (PEM)"] }
    ])("leaving unchanged $mode fields saves nothing and keeps the status current", async ({ mode, labels }) => {
        renderWithProviders(
            <TlsField />,
            enabled({
                tlsMode: mode,
                tlsDomain: "bb.example.com",
                acmeEmail: "me@example.com",
                tlsCertPath: "/etc/gator/cert.pem",
                tlsKeyPath: "/etc/gator/key.pem"
            })
        );
        await screen.findByText("Not serving");

        for (const label of labels) {
            await userEvent.click(screen.getByLabelText(label));
            await userEvent.tab();
        }

        expect(configWritePatches()).toEqual([]);
        expect(screen.queryByText(/HTTPS settings were edited/)).not.toBeInTheDocument();
        expect(screen.getByText("HTTPS status is current.")).toBeInTheDocument();
    });

    test("after a rejected domain write, leaving the unchanged Domain field re-saves it once", async () => {
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const domain = screen.getByLabelText("Domain");
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error("PRIVATE_DOMAIN_WRITE_CANARY"));

        await userEvent.clear(domain);
        await userEvent.type(domain, "changed.example.test");
        await userEvent.tab();
        expect(await screen.findByText(/An HTTPS setting change could not be confirmed/)).toBeInTheDocument();
        await waitFor(() => expect(domain).toHaveValue("bb.example.com"));
        expect(configWritePatches()).toEqual([{ tlsDomain: "changed.example.test" }]);

        await userEvent.click(domain);
        await userEvent.tab();

        await waitFor(() =>
            expect(configWritePatches()).toEqual([
                { tlsDomain: "changed.example.test" },
                { tlsDomain: "bb.example.com" }
            ])
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_DOMAIN_WRITE_CANARY");
    });

    test("custom mode: shows cert + key path inputs and saves on blur", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "custom" }));
        await screen.findByText("Not serving");
        const cert = screen.getByLabelText("Certificate file (PEM)");

        await userEvent.type(cert, "/etc/cert.pem");
        fireEvent.blur(cert);

        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
                tlsCertPath: "/etc/cert.pem"
            })
        );
        expect(screen.getByLabelText("Private key file (PEM)")).toBeInTheDocument();
    });

    test("letsencrypt mode: rejects issuing with no domain/email", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "letsencrypt" }));

        const issueButton = await screen.findByRole("button", { name: "Issue certificate" });
        issueButton.focus();
        await userEvent.keyboard("{Enter}");

        const domain = screen.getByLabelText("Domain");
        const email = screen.getByLabelText("Account email");
        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Enter a domain and an account email first." })
        );
        expect(domain).toHaveAttribute("aria-invalid", "true");
        expect(domain).toHaveAccessibleDescription(/Enter a domain\./);
        expect(email).toHaveAttribute("aria-invalid", "true");
        expect(email).toHaveAccessibleDescription(/Enter an account email\./);
        expect(domain).toHaveFocus();
        expect(issueLetsEncrypt).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalledWith("issue-letsencrypt", expect.anything());
    });

    test("letsencrypt mode: focuses email when it is the first missing field", async () => {
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "" })
        );

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        const domain = screen.getByLabelText("Domain");
        const email = screen.getByLabelText("Account email");
        expect(domain).not.toHaveAttribute("aria-invalid", "true");
        expect(email).toHaveAttribute("aria-invalid", "true");
        expect(email).toHaveAccessibleDescription(/Enter an account email\./);
        expect(email).toHaveFocus();
    });

    test("letsencrypt mode: uses the typed result as the authoritative status snapshot", async () => {
        issueResult = {
            success: true,
            certExpiry: "2030-01-01T00:00:00.000Z",
            status: servingStatus({
                configuredMode: "letsencrypt",
                configuredCertificateSource: "letsencrypt",
                effectiveCertificateSource: "letsencrypt",
                certificate: {
                    domain: "issued.example.test",
                    certExpiry: "2030-01-01T00:00:00.000Z",
                    issuer: "Let's Encrypt",
                    subjectAltName: "DNS:issued.example.test"
                }
            })
        };
        renderWithProviders(
            <TlsField />,
            enabled({
                tlsMode: "letsencrypt",
                tlsDomain: "  bb.example.com  ",
                acmeEmail: "  me@example.com  "
            })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));

        await waitFor(() =>
            expect(issueLetsEncrypt).toHaveBeenCalledExactlyOnceWith({
                domain: "bb.example.com",
                email: "me@example.com",
                staging: false
            })
        );
        expect(await screen.findByText("issued.example.test")).toBeInTheDocument();
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        expect(invoke).not.toHaveBeenCalledWith("issue-letsencrypt", expect.anything());
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Certificate issued. Check HTTPS status."
            })
        );
        expect(JSON.stringify(vi.mocked(showSuccessToast).mock.calls)).not.toMatch(/restart the server/i);
        await waitFor(() => expect(screen.getByRole("button", { name: "Renew certificate now" })).toHaveFocus());
    });

    test("letsencrypt mode: synchronously blocks duplicate certificate requests while pending", async () => {
        let resolveIssue!: (value: typeof issueResult) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveIssue = resolve;
                })
        );
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        const settings = screen.getByRole("group", { name: "Let's Encrypt certificate settings" });
        const button = await screen.findByRole("button", { name: "Issue certificate" });

        act(() => {
            button.click();
            button.click();
        });
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);
        expect(settings).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            resolveIssue(issueResult);
        });
        await waitFor(() => expect(settings).toHaveAttribute("aria-busy", "false"));
    });

    test("letsencrypt mode: manual refresh cannot supersede a pending issuance", async () => {
        let resolveIssue!: (value: typeof issueResult) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveIssue = resolve;
                })
        );
        issueResult = {
            success: true,
            certExpiry: "2030-01-01T00:00:00.000Z",
            status: servingStatus({
                configuredMode: "letsencrypt",
                configuredCertificateSource: "letsencrypt",
                effectiveCertificateSource: "letsencrypt",
                certificate: {
                    domain: "issued-after-pending.example.test",
                    certExpiry: "2030-01-01T00:00:00.000Z",
                    issuer: "Let's Encrypt",
                    subjectAltName: null
                }
            })
        };
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;
        const settings = screen.getByRole("group", { name: "Let's Encrypt certificate settings" });

        await userEvent.click(screen.getByRole("button", { name: "Issue certificate" }));
        await waitFor(() => expect(settings).toHaveAttribute("aria-busy", "true"));
        const refresh = screen.getByRole("button", { name: "Refresh" });
        const disabledDuringIssue = refresh.hasAttribute("disabled");
        refresh.removeAttribute("disabled");
        await act(async () => {
            fireEvent.click(refresh);
            await Promise.resolve();
            resolveIssue(issueResult);
        });

        await waitFor(() => expect(settings).toHaveAttribute("aria-busy", "false"));
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        expect(await screen.findByText("issued-after-pending.example.test")).toBeInTheDocument();
        expect(disabledDuringIssue).toBe(true);
    });

    test("letsencrypt mode: a TLS save keeps a later issuance success stale", async () => {
        let resolveIssue!: (value: typeof issueResult) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveIssue = resolve;
                })
        );
        issueResult = {
            success: true,
            certExpiry: "2030-01-01T00:00:00.000Z",
            status: servingStatus({
                configuredMode: "letsencrypt",
                configuredCertificateSource: "letsencrypt",
                effectiveCertificateSource: "letsencrypt",
                certificate: {
                    domain: "late-issued.example.test",
                    certExpiry: "2030-01-01T00:00:00.000Z",
                    issuer: "Let's Encrypt",
                    subjectAltName: null
                }
            })
        };
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;
        const settings = screen.getByRole("group", { name: "Let's Encrypt certificate settings" });

        await userEvent.click(screen.getByRole("button", { name: "Issue certificate" }));
        fireEvent.change(screen.getByLabelText("HTTPS port"), { target: { value: "8443" } });
        fireEvent.blur(screen.getByLabelText("HTTPS port"));
        expect(
            await screen.findByText(/HTTPS settings were edited\. Refresh after the save settles/i)
        ).toBeInTheDocument();

        await act(async () => {
            resolveIssue(issueResult);
        });

        await waitFor(() => expect(settings).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText(/HTTPS settings were edited\. Refresh after the save settles/i)).toBeInTheDocument();
        expect(screen.getByText(/snapshot may be stale/i)).toBeInTheDocument();
        expect(screen.queryByText("late-issued.example.test")).not.toBeInTheDocument();
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                description: "Certificate issued. Check HTTPS status."
            })
        );
    });

    test("letsencrypt mode: a TLS save prevents a later issuance failure from refreshing status", async () => {
        let rejectIssue!: (error: Error) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectIssue = reject;
                })
        );
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;
        const settings = screen.getByRole("group", { name: "Let's Encrypt certificate settings" });
        const button = screen.getByRole("button", { name: "Issue certificate" });

        await userEvent.click(button);
        fireEvent.change(screen.getByLabelText("HTTPS port"), { target: { value: "8443" } });
        fireEvent.blur(screen.getByLabelText("HTTPS port"));
        expect(
            await screen.findByText(/HTTPS settings were edited\. Refresh after the save settles/i)
        ).toBeInTheDocument();

        await act(async () => {
            rejectIssue(new Error("PRIVATE_LATE_ISSUANCE_CANARY"));
        });

        await waitFor(() => expect(settings).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText(/HTTPS settings were edited\. Refresh after the save settles/i)).toBeInTheDocument();
        expect(screen.getByText(/snapshot may be stale/i)).toBeInTheDocument();
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Certificate issuance failed. Check the TLS and Cloudflare settings, then try again."
            })
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_LATE_ISSUANCE_CANARY");

        await userEvent.click(button);
        await waitFor(() => expect(issueLetsEncrypt).toHaveBeenCalledTimes(2));
    });

    test("letsencrypt mode: a typed success fences an older manual status response", async () => {
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");

        let resolveOlder!: (value: ReturnType<typeof servingStatus>) => void;
        getTlsStatus.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveOlder = resolve;
                })
        );
        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        issueResult = {
            success: true,
            certExpiry: "2030-01-01T00:00:00.000Z",
            status: servingStatus({
                configuredMode: "letsencrypt",
                configuredCertificateSource: "letsencrypt",
                effectiveCertificateSource: "letsencrypt",
                certificate: {
                    domain: "new-issued.example.test",
                    certExpiry: "2030-01-01T00:00:00.000Z",
                    issuer: "Let's Encrypt",
                    subjectAltName: null
                }
            })
        };
        await userEvent.click(screen.getByRole("button", { name: "Issue certificate" }));
        expect(await screen.findByText("new-issued.example.test")).toBeInTheDocument();

        await act(async () => {
            resolveOlder(
                servingStatus({
                    certificate: {
                        domain: "older.example.test",
                        certExpiry: null,
                        issuer: null,
                        subjectAltName: null
                    }
                })
            );
        });
        expect(screen.queryByText("older.example.test")).not.toBeInTheDocument();
        expect(screen.getByText("new-issued.example.test")).toBeInTheDocument();
    });

    test.each([
        {
            error: new ApiError("PRIVATE_CONFLICT_CANARY", 409, "tls_issuance_conflict"),
            description: "Another certificate request is already running. Check HTTPS status before retrying."
        },
        {
            error: new ApiError("PRIVATE_UNCONFIRMED_CANARY", 503, "tls_issuance_unconfirmed"),
            description: "Certificate issuance was not confirmed. Check HTTPS status before retrying."
        },
        {
            error: new Error("PRIVATE_TLS_REJECTION /Users/alice/account.key"),
            description: "Certificate issuance failed. Check the TLS and Cloudflare settings, then try again."
        }
    ])("letsencrypt mode: replaces $error with fixed guidance and refreshes possible partial effects", async entry => {
        tlsStatus = servingStatus({
            certificate: {
                domain: "before.example.test",
                certExpiry: null,
                issuer: null,
                subjectAltName: null
            }
        });
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("before.example.test");
        tlsStatus = servingStatus({
            certificate: {
                domain: "after-attempt.example.test",
                certExpiry: null,
                issuer: null,
                subjectAltName: null
            }
        });
        issueLetsEncrypt.mockRejectedValueOnce(entry.error);

        await userEvent.click(await screen.findByRole("button", { name: "Issue certificate" }));
        expect(await screen.findByText("after-attempt.example.test")).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: entry.description }));
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toMatch(/PRIVATE_|Users\/alice|account\.key/);
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("letsencrypt mode: a failed uncertainty refresh retains the snapshot and marks it stale", async () => {
        tlsStatus = servingStatus({
            configuredMode: "letsencrypt",
            configuredCertificateSource: "letsencrypt",
            effectiveCertificateSource: "letsencrypt",
            certificate: {
                domain: "confirmed-before.example.test",
                certExpiry: null,
                issuer: null,
                subjectAltName: null
            }
        });
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("confirmed-before.example.test");
        issueLetsEncrypt.mockRejectedValueOnce(
            new ApiError("PRIVATE_UNCONFIRMED_CANARY", 503, "tls_issuance_unconfirmed")
        );
        getTlsStatus.mockRejectedValueOnce(new Error("PRIVATE_REFRESH_CANARY /Users/alice/private.key"));

        await userEvent.click(screen.getByRole("button", { name: "Renew certificate now" }));

        expect(await screen.findByText(/HTTPS status unavailable.*snapshot may be stale/i)).toBeInTheDocument();
        expect(screen.getByText("confirmed-before.example.test")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(/PRIVATE_|Users\/alice|private\.key/);
    });

    test("letsencrypt mode: an issuance rejection after unmount is reported once on return, with no recovery read", async () => {
        let rejectIssue!: (error: Error) => void;
        const issueRequest = new Promise<never>((_resolve, reject) => {
            rejectIssue = reject;
        });
        issueLetsEncrypt.mockReturnValueOnce(issueRequest);
        const rendered = renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;

        await userEvent.click(screen.getByRole("button", { name: "Issue certificate" }));
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);
        rendered.unmount();

        await act(async () => {
            rejectIssue(new Error("PRIVATE_UNMOUNTED_ISSUANCE_CANARY"));
            await issueRequest.catch(() => undefined);
            await Promise.resolve();
        });

        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);

        // Shown again, the field reports the answer once; its own mount read is the only read.
        renderWithProviders(
            <StrictMode>
                <TlsField />
            </StrictMode>,
            { store: rendered.store }
        );
        expect(await screen.findByText("Not serving")).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                description: "Certificate issuance failed. Check the TLS and Cloudflare settings, then try again."
            })
        );
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads + 1);
        expect(screen.getByRole("button", { name: "Issue certificate" })).toBeEnabled();
        expect(document.body).not.toHaveTextContent("PRIVATE_UNMOUNTED_ISSUANCE_CANARY");
    });

    test("letsencrypt mode: a running certificate request stays busy after leaving the page and coming back", async () => {
        let resolveIssue!: (value: typeof issueResult) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveIssue = resolve;
                })
        );
        issueResult = {
            success: true,
            certExpiry: "2030-01-01T00:00:00.000Z",
            status: servingStatus({
                configuredMode: "letsencrypt",
                configuredCertificateSource: "letsencrypt",
                effectiveCertificateSource: "letsencrypt",
                certificate: {
                    domain: "issued-after-return.example.test",
                    certExpiry: "2030-01-01T00:00:00.000Z",
                    issuer: "Let's Encrypt",
                    subjectAltName: null
                }
            })
        };
        const first = renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        await userEvent.click(screen.getByRole("button", { name: "Issue certificate" }));
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);
        first.unmount();
        const statusReads = getTlsStatus.mock.calls.length;

        renderWithProviders(
            <StrictMode>
                <TlsField />
            </StrictMode>,
            { store: first.store }
        );
        const settings = screen.getByRole("group", { name: "Let's Encrypt certificate settings" });
        expect(settings).toHaveAttribute("aria-busy", "true");
        const issue = screen.getByRole("button", { name: "Issue certificate" });
        expect(issue).toBeDisabled();
        // The field shown again reads the status for itself; Refresh waits for the request.
        expect(await screen.findByText("Not serving")).toBeInTheDocument();
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads + 1);
        expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
        act(() => {
            issue.click();
        });
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);

        await act(async () => {
            resolveIssue(issueResult);
        });
        expect(await screen.findByText("issued-after-return.example.test")).toBeInTheDocument();
        expect(settings).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Renew certificate now" })).toBeEnabled();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ description: "Certificate issued. Check HTTPS status." })
        );
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads + 1);
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);
    });

    test("letsencrypt mode: a setting saved in the same event as Issue sends no certificate request", async () => {
        const { store } = renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const issue = screen.getByRole("button", { name: "Issue certificate" });

        // One event, no render in between: the click handler still sees the field as before the save.
        act(() => {
            store.dispatch(setConfig(configItem("tlsPort", 8443)));
            issue.click();
        });
        expect(issueLetsEncrypt).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.getByLabelText("HTTPS port")).toBeEnabled());
        expect(configWritePatches()).toEqual([{ tlsPort: 8443 }]);
        expect(issueLetsEncrypt).not.toHaveBeenCalled();
    });

    test("letsencrypt mode: Refresh in the same event as Issue reads nothing", async () => {
        let resolveIssue!: (value: typeof issueResult) => void;
        issueLetsEncrypt.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveIssue = resolve;
                })
        );
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;

        act(() => {
            screen.getByRole("button", { name: "Issue certificate" }).click();
            screen.getByRole("button", { name: "Refresh" }).click();
        });
        await act(async () => {
            await Promise.resolve();
        });
        expect(issueLetsEncrypt).toHaveBeenCalledTimes(1);
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);

        await act(async () => {
            resolveIssue(issueResult);
        });
        await waitFor(() =>
            expect(screen.getByRole("group", { name: "Let's Encrypt certificate settings" })).toHaveAttribute(
                "aria-busy",
                "false"
            )
        );
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
    });

    test("Refresh in the same event as a settings save reads nothing", async () => {
        const { store } = renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        const statusReads = getTlsStatus.mock.calls.length;
        const refresh = screen.getByRole("button", { name: "Refresh" });

        act(() => {
            store.dispatch(setConfig(configItem("tlsPort", 8443)));
            refresh.click();
        });
        await act(async () => {
            await Promise.resolve();
        });
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        await waitFor(() => expect(screen.getByLabelText("HTTPS port")).toBeEnabled());
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
    });

    test("a Refresh whose focus move saves a field again reads nothing", async () => {
        renderWithProviders(
            <TlsField />,
            enabled({ tlsMode: "letsencrypt", tlsDomain: "bb.example.com", acmeEmail: "me@example.com" })
        );
        await screen.findByText("Not serving");
        const domain = screen.getByLabelText("Domain");
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error("PRIVATE_DOMAIN_WRITE_CANARY"));
        await userEvent.clear(domain);
        await userEvent.type(domain, "changed.example.test");
        await userEvent.tab();
        expect(await screen.findByText(/An HTTPS setting change could not be confirmed/)).toBeInTheDocument();
        await waitFor(() => expect(domain).toHaveValue("bb.example.com"));
        const statusReads = getTlsStatus.mock.calls.length;
        const refresh = screen.getByRole("button", { name: "Refresh" });
        expect(refresh).toBeEnabled();

        // Pressed without moving focus (as a screen reader can), Refresh moves focus to the status
        // region; leaving the domain field saves it again, unchanged, because its last save failed.
        act(() => {
            domain.focus();
        });
        act(() => {
            refresh.click();
        });
        await act(async () => {
            await Promise.resolve();
        });
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
        await waitFor(() =>
            expect(configWritePatches()).toEqual([
                { tlsDomain: "changed.example.test" },
                { tlsDomain: "bb.example.com" }
            ])
        );
        expect(screen.getByText(/HTTPS settings were edited\. Refresh after the save settles/i)).toBeInTheDocument();
        await waitFor(() => expect(domain).toBeEnabled());
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
    });

    test("shows the active certificate, configured/effective source, and bound port", async () => {
        tlsStatus = servingStatus({
            configuredPort: 8443,
            configuredMode: "letsencrypt",
            configuredCertificateSource: "letsencrypt",
            boundPort: 1235,
            effectiveCertificateSource: "letsencrypt",
            restartRequired: true,
            certificate: {
                domain: "bb.example.com",
                certExpiry: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
                issuer: "Let's Encrypt",
                subjectAltName: "DNS:bb.example.com, DNS:www.bb.example.com"
            }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "letsencrypt" }));

        expect(await screen.findByText("Valid")).toBeInTheDocument();
        expect(screen.getByText("bb.example.com")).toBeInTheDocument();
        expect(screen.getByText("Let's Encrypt")).toBeInTheDocument();
        expect(screen.getByText(/Covers:/)).toBeInTheDocument();
        expect(screen.getByText(/Configured: Let's Encrypt on port 8443/)).toBeInTheDocument();
        expect(screen.getByText(/Serving: Let's Encrypt on port 1235/)).toBeInTheDocument();
        expect(screen.getByText(/Restart required for current TLS settings/i)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Renew certificate now" })).toBeInTheDocument();
    });

    test("shows an 'Expiring soon' (yellow) badge for a cert inside the 14-day window", async () => {
        const soon = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        tlsStatus = servingStatus({
            configuredMode: "letsencrypt",
            configuredCertificateSource: "letsencrypt",
            effectiveCertificateSource: "letsencrypt",
            certificate: {
                domain: "bb.example.com",
                certExpiry: soon,
                issuer: "Let's Encrypt",
                subjectAltName: null
            }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "letsencrypt" }));

        // The boundary branch: not expired, not plain "Valid", but the yellow "Expiring soon".
        expect(await screen.findByText("Expiring soon")).toBeInTheDocument();
        expect(screen.queryByText("Valid")).not.toBeInTheDocument();
        expect(screen.queryByText("Expired")).not.toBeInTheDocument();
        // The Expires line reflects the near-term countdown.
        expect(screen.getByText(/in 7 days/)).toBeInTheDocument();
    });

    test("shows an expired badge for a past expiry", async () => {
        const past = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
        tlsStatus = servingStatus({
            certificate: { domain: "bb.example.com", certExpiry: past, issuer: "self", subjectAltName: null }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByText("Expired")).toBeInTheDocument();
    });

    test("uses the raw expiry instant for a certificate that expired less than twelve hours ago", async () => {
        const justExpired = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        tlsStatus = servingStatus({
            certificate: {
                domain: "bb.example.com",
                certExpiry: justExpired,
                issuer: "self",
                subjectAltName: null
            }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByText("Expired")).toBeInTheDocument();
        expect(screen.getByText(/0 days ago/)).toBeInTheDocument();
        expect(screen.queryByText("Expiring soon")).not.toBeInTheDocument();
    });

    test("does not label an active certificate valid when expiry metadata is unavailable", async () => {
        tlsStatus = servingStatus({
            certificate: { domain: null, certExpiry: null, issuer: null, subjectAltName: null },
            degraded: true
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByText("Active")).toBeInTheDocument();
        expect(screen.queryByText("Valid")).not.toBeInTheDocument();
        expect(screen.getByText(/Expires: unknown/)).toBeInTheDocument();
        expect(screen.getByText(/degraded while serving/i)).toBeInTheDocument();
    });

    test("shows source-substitution fallback and restart truth without offering renewal", async () => {
        tlsStatus = servingStatus({
            configuredMode: "letsencrypt",
            configuredCertificateSource: "letsencrypt",
            effectiveCertificateSource: "self-signed",
            fallback: true,
            degraded: true,
            restartRequired: true
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "letsencrypt" }));

        expect(await screen.findByText(/Fallback: Self-signed; configured: Let's Encrypt/i)).toBeInTheDocument();
        expect(screen.getByText(/Restart required for current TLS settings/i)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Issue certificate" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Renew certificate now" })).not.toBeInTheDocument();
    });

    test("uses generic degraded recovery copy for same-source fallback without claiming restart", async () => {
        tlsStatus = servingStatus({
            fallback: true,
            degraded: true,
            restartRequired: false
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByText(/Degraded fallback certificate in use/i)).toBeInTheDocument();
        expect(screen.queryByText(/instead of the configured/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Restart required/i)).not.toBeInTheDocument();
    });

    test("shows a live listener even after desired TLS has been disabled", async () => {
        tlsStatus = servingStatus({ configuredEnabled: false, restartRequired: true });
        renderWithProviders(<TlsField />);

        expect(screen.queryByLabelText("HTTPS port")).not.toBeInTheDocument();
        expect(await screen.findByText("Valid")).toBeInTheDocument();
        expect(screen.getByText(/Configured: Disabled/)).toBeInTheDocument();
        expect(screen.getByText(/Serving: Self-signed on port 1235/)).toBeInTheDocument();
        expect(screen.getByText(/Restart required for current TLS settings/i)).toBeInTheDocument();
    });

    test("shows an honest not-serving state and restart requirement", async () => {
        tlsStatus = runtimeStatus({
            configuredMode: "letsencrypt",
            configuredCertificateSource: "letsencrypt",
            degraded: true
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "letsencrypt" }));

        expect(await screen.findByText("Not serving")).toBeInTheDocument();
        expect(screen.getByText(/HTTPS is not serving/)).toBeInTheDocument();
        expect(screen.getByText(/HTTPS is degraded and not serving/i)).toBeInTheDocument();
        expect(screen.queryByText(/^HTTPS is degraded while serving\.$/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Restart required for current TLS settings/i)).toBeInTheDocument();
    });

    test("Refresh re-queries typed TLS status without using the compatibility channel", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        const before = getTlsStatus.mock.calls.length;

        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        await waitFor(() => expect(getTlsStatus.mock.calls.length).toBeGreaterThan(before));
        expect(invoke).not.toHaveBeenCalledWith("get-tls-status");
        expect(screen.getByText("HTTPS status is current.")).toBeInTheDocument();
    });

    test.each([
        {
            name: "port",
            options: enabled({ tlsMode: "self-signed" }),
            label: "HTTPS port",
            value: "8443",
            patch: { tlsPort: 8443 }
        },
        {
            name: "domain",
            options: enabled({ tlsMode: "self-signed" }),
            label: "Domain",
            value: "changed.example.test",
            patch: { tlsDomain: "changed.example.test" }
        },
        {
            name: "certificate path",
            options: enabled({ tlsMode: "custom" }),
            label: "Certificate file (PEM)",
            value: "/tmp/changed-cert.pem",
            patch: { tlsCertPath: "/tmp/changed-cert.pem" }
        },
        {
            name: "key path",
            options: enabled({ tlsMode: "custom" }),
            label: "Private key file (PEM)",
            value: "/tmp/changed-key.pem",
            patch: { tlsKeyPath: "/tmp/changed-key.pem" }
        }
    ])("marks the last snapshot stale after a $name save without racing persistence", async entry => {
        renderWithProviders(<TlsField />, entry.options);
        await screen.findByText("Not serving");
        expect(screen.getByRole("status")).toHaveTextContent("HTTPS status is current.");
        const statusReads = getTlsStatus.mock.calls.length;

        const control = screen.getByLabelText(entry.label);
        fireEvent.change(control, { target: { value: entry.value } });
        fireEvent.blur(control);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            /HTTPS settings were edited. Refresh after the save settles/i
        );
        expect(screen.getByRole("alert")).toHaveTextContent(/snapshot may be stale/i);
        expect(screen.queryByText("HTTPS status is current.")).not.toBeInTheDocument();
        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", entry.patch)
        );
        expect(getTlsStatus).toHaveBeenCalledTimes(statusReads);
    });

    test("marks certificate status busy while a manual refresh is pending", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");

        let resolveStatus!: (value: ReturnType<typeof runtimeStatus>) => void;
        getTlsStatus.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveStatus = resolve;
                })
        );

        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        const region = screen.getByRole("region", { name: "HTTPS runtime status" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Checking HTTPS status…");

        resolveStatus(runtimeStatus());
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
    });

    test("a timed-out status read permits one fresh retry and ignores its late physical result", async () => {
        tlsStatus = servingStatus({
            certificate: { domain: "initial.example.test", certExpiry: null, issuer: null, subjectAltName: null }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        expect(await screen.findByText("initial.example.test")).toBeInTheDocument();

        vi.useFakeTimers();
        let resolveOld!: (value: ReturnType<typeof servingStatus>) => void;
        const oldRequest = new Promise<ReturnType<typeof servingStatus>>(resolve => {
            resolveOld = resolve;
        });
        getTlsStatus.mockReturnValueOnce(oldRequest).mockResolvedValueOnce(
            servingStatus({
                certificate: { domain: "newer.example.test", certExpiry: null, issuer: null, subjectAltName: null }
            })
        );
        const region = screen.getByRole("region", { name: "HTTPS runtime status" });
        const refresh = screen.getByRole("button", { name: "Refresh" });

        await act(async () => {
            fireEvent.click(refresh);
            await Promise.resolve();
        });
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(TLS_STATUS_VISIBLE_TIMEOUT_MS);
        });
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("alert")).toHaveTextContent(/HTTPS status unavailable.*snapshot may be stale/i);

        await act(async () => {
            fireEvent.click(refresh);
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(getTlsStatus).toHaveBeenCalledTimes(3);
        expect(screen.getByText("newer.example.test")).toBeInTheDocument();

        await act(async () => {
            resolveOld(
                servingStatus({
                    certificate: { domain: "older.example.test", certExpiry: null, issuer: null, subjectAltName: null }
                })
            );
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.queryByText("older.example.test")).not.toBeInTheDocument();
        expect(screen.getByText("newer.example.test")).toBeInTheDocument();
        expect(getTlsStatus).toHaveBeenCalledTimes(3);
    });

    test("shows fixed guidance when TLS status cannot be loaded", async () => {
        const rawDetail = "TLS_STATUS_CANARY /Users/alice/private.key";
        getTlsStatus.mockRejectedValue(new Error(rawDetail));

        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "HTTPS status unavailable. Check the connection and retry."
        );
        expect(screen.getByText("Unavailable")).toBeInTheDocument();
        expect(document.body.textContent).not.toContain(rawDetail);
    });

    test("keeps the last confirmed snapshot but marks it stale after refresh failure", async () => {
        tlsStatus = servingStatus();
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        expect(await screen.findByText("bb.example.com")).toBeInTheDocument();

        getTlsStatus.mockRejectedValueOnce(new Error("PRIVATE_TLS_REFRESH_CANARY"));
        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(/snapshot may be stale/i);
        expect(screen.getByText("bb.example.com")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("PRIVATE_TLS_REFRESH_CANARY");
    });

    test("a save drops a status read in flight at once, without waiting for its deadline", async () => {
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        await screen.findByText("Not serving");
        let resolveOlder!: (value: ReturnType<typeof runtimeStatus>) => void;
        getTlsStatus.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveOlder = resolve;
                })
        );
        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
        const region = screen.getByRole("region", { name: "HTTPS runtime status" });
        expect(region).toHaveAttribute("aria-busy", "true");

        fireEvent.change(screen.getByLabelText("HTTPS port"), { target: { value: "8443" } });
        fireEvent.blur(screen.getByLabelText("HTTPS port"));

        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByText(/HTTPS settings were edited\. Refresh after the save settles/i)).toBeInTheDocument();
        await act(async () => {
            resolveOlder(runtimeStatus({ configuredPort: 9999 }));
        });
        expect(screen.queryByText(/port 9999/)).not.toBeInTheDocument();
    });

    test("a save fences an older refresh until a later manual refresh confirms current status", async () => {
        tlsStatus = servingStatus({
            certificate: {
                domain: "initial.example.test",
                certExpiry: null,
                issuer: null,
                subjectAltName: null
            }
        });
        renderWithProviders(<TlsField />, enabled({ tlsMode: "self-signed" }));
        expect(await screen.findByText("initial.example.test")).toBeInTheDocument();

        let resolveOlder!: (value: ReturnType<typeof servingStatus>) => void;
        getTlsStatus.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    resolveOlder = resolve;
                })
        );

        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
        fireEvent.change(screen.getByLabelText("HTTPS port"), { target: { value: "8443" } });
        fireEvent.blur(screen.getByLabelText("HTTPS port"));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            /HTTPS settings were edited. Refresh after the save settles/i
        );

        await act(async () => {
            resolveOlder(
                servingStatus({
                    certificate: {
                        domain: "older.example.test",
                        certExpiry: null,
                        issuer: null,
                        subjectAltName: null
                    }
                })
            );
        });
        expect(screen.queryByText("older.example.test")).not.toBeInTheDocument();
        expect(screen.getByText("initial.example.test")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(/snapshot may be stale/i);
        expect(screen.queryByText("HTTPS status is current.")).not.toBeInTheDocument();

        tlsStatus = servingStatus({
            certificate: {
                domain: "newer.example.test",
                certExpiry: null,
                issuer: null,
                subjectAltName: null
            }
        });
        await userEvent.click(screen.getByRole("button", { name: "Refresh" }));

        expect(await screen.findByText("newer.example.test")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText("HTTPS status is current.")).toBeInTheDocument();
    });
});

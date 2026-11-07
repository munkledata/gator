import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import axe from "axe-core";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";

const { finishRequestMock, invokeMock, requestMock } = vi.hoisted(() => ({
    finishRequestMock: vi.fn(),
    invokeMock: vi.fn(),
    requestMock: vi.fn()
}));
vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return { ...actual, invoke: invokeMock, apiClient: { request: requestMock } };
});
vi.mock("../../actions/GeneralActions", () => ({
    toggleTutorialCompleted: (toggle: boolean) => async () => {
        const requestedState = toggle ? "complete" : "required";
        const result = await finishRequestMock("POST", "/api/v1/admin/config", { setupState: requestedState });
        if (
            !result ||
            typeof result !== "object" ||
            !("setupState" in result) ||
            result.setupState !== requestedState
        ) {
            throw new Error("The server did not confirm the requested setup state");
        }
    }
}));

vi.mock("../../components/fields/PrivateApiField", () => ({ PrivateApiField: () => null }));
vi.mock("../../components/fields/ProxySetupField", () => ({ ProxySetupField: () => null }));
vi.mock("../../components/fields/ServerPasswordField", () => ({ ServerPasswordField: () => null }));
vi.mock("../../components/fields/FcmServiceAccountField", () => ({ FcmServiceAccountField: () => null }));
vi.mock("../../components/PermissionRequirements", () => ({ PermissionRequirements: () => null }));
vi.mock("app/components/fields/CloudflareDdnsField", () => ({ CloudflareDdnsField: () => null }));
vi.mock("app/components/stats", () => ({ StatsSnapshotCards: () => null }));
vi.mock("app/components/fields/TimeframeDropdownField", () => ({ TimeframeDropdownField: () => null }));

import { HomeLayout } from "../home/HomeLayout";
import { ConfigurationsWalkthrough } from "./configurations/ConfigurationsWalkthrough";
import { ConnectionWalkthrough } from "./connection/ConnectionWalkthrough";
import { IntroWalkthrough } from "./intro/IntroWalkthrough";
import { PermissionsWalkthrough } from "./permissions/PermissionsWalkthrough";
import { PrivateApiWalkthrough } from "./privateApi/PrivateApiWalkthrough";
import { WalkthroughLayout } from "./WalkthroughLayout";

beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    finishRequestMock.mockReset();
    finishRequestMock.mockResolvedValue(undefined);
    requestMock.mockReset();
    requestMock.mockImplementation((method: string, routePath: string, data?: unknown) => {
        if (method === "GET" && routePath === "/api/v1/system/keep-awake/status") {
            return Promise.resolve({ configuredEnabled: false, state: "disabled" });
        }
        if (method === "GET" && routePath === "/api/v1/system/auto-start/status") {
            return Promise.resolve({ configuredMethod: "unset", state: "disabled_next_login" });
        }
        if (method === "POST" && routePath === "/api/v1/admin/config") {
            return finishRequestMock(method, routePath, data);
        }
        return Promise.resolve(undefined);
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const configuredSetupState = {
    config: { proxyService: "lan" },
    configMutations: { password: { status: "confirmed" as const, error: null } }
};

const completedConfigResponse = () => ({
    ...SANITIZED_CONFIG_FIXTURE,
    setupState: "complete" as const,
    tutorialIsDone: true,
    // ROUND7-STEP-C: the daemon still sends this computed alias; the dashboard ignores it.
    tutorial_is_done: true
});

const INTRO_RESOURCE_MATRIX = [
    {
        title: "Installation Guide",
        url: "https://bluebubbles.app/install",
        body: "The BlueBubbles installation guide shows the original server-and-client setup flow. Use this Gator walkthrough for server setup because its screens and connection options differ."
    },
    {
        title: "Documentation & User Guide",
        url: "https://docs.bluebubbles.app",
        body: "Browse the BlueBubbles documentation for compatible client features and general concepts. Use Gator's in-app guidance for server-specific settings."
    },
    {
        title: "FAQ",
        url: "https://bluebubbles.app/faq",
        body: "Check the BlueBubbles FAQ for common client and ecosystem questions. Some server answers describe features or setup options that differ in Gator."
    }
] as const;

const advanceToFinish = async (): Promise<HTMLButtonElement> => {
    for (let index = 0; index < 5; index += 1) {
        await userEvent.click(screen.getByRole("button", { name: /Next/ }));
    }
    expect(screen.getByRole("heading", { level: 1, name: "Setup Complete!" })).toBeInTheDocument();
    return screen.getByRole("button", { name: /Finish/ }) as HTMLButtonElement;
};

describe("walkthrough content", () => {
    test("has no automatically detectable WCAG A/AA violations", async () => {
        renderWithProviders(<WalkthroughLayout />);
        expect(screen.getByRole("heading", { level: 1, name: "Welcome to Gator!" })).toBeInTheDocument();

        const results = await axe.run(document.body, {
            runOnly: {
                type: "tag",
                values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"]
            },
            // jsdom cannot calculate rendered colors or inline-link contrast. Real Chromium Axe and
            // computed-color checks remain authoritative for these two visual rules.
            rules: {
                "color-contrast": { enabled: false },
                "link-in-text-block": { enabled: false }
            }
        });

        expect(results.violations).toEqual([]);
    });

    test("preserves the complete ordered intro-resource matrix and presentation", () => {
        renderWithProviders(<IntroWalkthrough />);

        expect(screen.getByRole("heading", { level: 1, name: "Welcome to Gator!" })).toBeInTheDocument();
        expect(screen.getByRole("heading", { level: 2, name: "Useful Resources" })).toBeInTheDocument();
        expect(
            screen.getByText(
                "These BlueBubbles resources cover compatible clients and the original BlueBubbles Server. " +
                    "Gator's setup screens and supported server options may differ.",
                { exact: true }
            )
        ).toBeInTheDocument();

        const links = screen.getAllByRole("link");
        expect(links).toHaveLength(INTRO_RESOURCE_MATRIX.length);
        expect(links.map(link => link.textContent)).toEqual(INTRO_RESOURCE_MATRIX.map(resource => resource.title));
        for (const resource of INTRO_RESOURCE_MATRIX) {
            const link = screen.getByRole("link", { name: resource.title });
            expect(link).toHaveAttribute("href", resource.url);
            expect(link).toHaveAttribute("target", "_blank");
            expect(screen.getByText(resource.url, { exact: true })).toHaveStyle({
                color: "var(--mantine-color-dark-1)"
            });
            expect(screen.getByText(resource.body, { exact: true })).toBeInTheDocument();
        }

        const grid = links[0].parentElement?.parentElement;
        expect(grid).not.toBeNull();
        expect(grid?.style.marginTop).toBe("");
        expect(screen.queryByRole("link", { name: "Private API Setup Guide" })).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "Source Code" })).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "Gator Web" })).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "BlueBubbles Web" })).not.toBeInTheDocument();
        expect(screen.queryByRole("link", { name: /donate|sponsor/i })).not.toBeInTheDocument();
        expect(
            screen.getByText(/Gator lets you use iMessage on your Android phone through the Gator app\./)
        ).toBeInTheDocument();
        expect(screen.getByText(/hub for all your connected devices, allowing you/i)).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("devices; allowing");
        expect(document.body).not.toHaveTextContent("Android, Web, and PC");
    });

    test("renders the legacy Private API boundary without an obsolete setup link", () => {
        renderWithProviders(<PrivateApiWalkthrough />);

        expect(screen.getByRole("heading", { level: 1, name: "Legacy Private API Mode" })).toBeInTheDocument();
        expect(screen.queryByRole("link", { name: /Private API Documentation/i })).not.toBeInTheDocument();
        expect(
            screen.getByText(/does include one reviewed Messages helper, limited to separately approved features/)
        ).toBeInTheDocument();
        expect(screen.getByText(/No reviewed FaceTime helper is included/)).toBeInTheDocument();
    });

    test("explains that the legacy switch does not control reviewed helper requirements", () => {
        renderWithProviders(<PrivateApiWalkthrough />);

        expect(screen.getByText(/reviewed Messages helper has separate documented Mac requirements/)).toHaveTextContent(
            "This legacy switch neither controls that helper nor changes its System Integrity Protection (SIP) or AMFI requirements."
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "An older saved setting controls only the retired all-purpose mode."
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "doing so does not disable the reviewed Messages features in this build."
        );
    });

    test("keeps missing connection requirements visible and associated with disabled Next", async () => {
        renderWithProviders(<WalkthroughLayout />, {
            preloadedState: { config: { password: "", proxyService: "" } }
        });

        for (let index = 0; index < 3; index += 1) {
            await userEvent.click(screen.getByRole("button", { name: /Next/ }));
        }

        const next = screen.getByRole("button", { name: /Next/ });
        expect(next).toBeDisabled();
        expect(next).toHaveAccessibleDescription(
            "Before continuing, save a server password and choose and save a connection method."
        );
    });

    test("accepts the server's configured-password signal without retaining the secret", async () => {
        renderWithProviders(<WalkthroughLayout />, {
            preloadedState: {
                config: { proxyService: "lan", passwordConfigured: true }
            }
        });

        for (let index = 0; index < 3; index += 1) {
            await userEvent.click(screen.getByRole("button", { name: /Next/ }));
        }

        expect(screen.getByRole("button", { name: /Next/ })).toBeEnabled();
        expect(screen.queryByText(/Before continuing/)).not.toBeInTheDocument();
    });

    test("does not treat an optimistic password write as configured", async () => {
        renderWithProviders(<WalkthroughLayout />, {
            preloadedState: {
                config: { password: "temporary-secret", proxyService: "lan" },
                configMutations: { password: { status: "pending", error: null } }
            }
        });

        for (let index = 0; index < 3; index += 1) {
            await userEvent.click(screen.getByRole("button", { name: /Next/ }));
        }

        const next = screen.getByRole("button", { name: /Next/ });
        expect(next).toBeDisabled();
        expect(next).toHaveAccessibleDescription("Before continuing, save a server password.");
    });

    test("focuses and scrolls the new step heading while respecting reduced motion", async () => {
        const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
        vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
            matches: query === "(prefers-reduced-motion: reduce)",
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn()
        }));

        renderWithProviders(<WalkthroughLayout />);

        const firstProgress = screen.getByRole("progressbar", { name: "Setup progress: step 1 of 6" });
        expect(firstProgress).toHaveAttribute("aria-valuenow", "17");
        expect(firstProgress).toHaveAttribute("aria-valuetext", "Step 1 of 6");
        const next = screen.getByRole("button", { name: /Next/ });
        next.focus();
        await userEvent.keyboard("{Enter}");

        const heading = await screen.findByRole("heading", { level: 1, name: "Permissions" });
        await waitFor(() => expect(heading).toHaveFocus());
        expect(heading).toHaveAttribute("tabindex", "-1");
        expect(scrollSpy).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
        const secondProgress = screen.getByRole("progressbar", { name: "Setup progress: step 2 of 6" });
        expect(secondProgress).toHaveAttribute("aria-valuenow", "33");
        expect(secondProgress).toHaveAttribute("aria-valuetext", "Step 2 of 6");
    });

    test("keeps Finish pending, busy, and single-submit through the confirmed navigation handoff", async () => {
        let resolveFinish!: (value: unknown) => void;
        finishRequestMock.mockReturnValue(
            new Promise<unknown>(resolve => {
                resolveFinish = resolve;
            })
        );
        renderWithProviders(<WalkthroughLayout />, { preloadedState: configuredSetupState });
        const finish = await advanceToFinish();
        const back = screen.getByRole("button", { name: /Back/ });
        const controls = screen.getByRole("group", { name: "Setup step controls" });

        await userEvent.click(finish);

        expect(finishRequestMock).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", {
            setupState: "complete"
        });
        expect(controls).toHaveAttribute("aria-busy", "true");
        expect(finish).toBeDisabled();
        expect(back).toBeDisabled();
        await userEvent.click(finish);
        expect(finishRequestMock).toHaveBeenCalledTimes(1);

        resolveFinish(completedConfigResponse());
        await waitFor(() => expect(finishRequestMock).toHaveBeenCalledTimes(1));
        expect(controls).toHaveAttribute("aria-busy", "true");
        expect(finish).toBeDisabled();
        expect(back).toBeDisabled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByRole("heading", { level: 1, name: "Setup Complete!" })).toBeInTheDocument();
    });

    test("focuses fixed Finish guidance without exposing rejection detail and allows retry", async () => {
        const rawDetail = "SETUP_FINISH_CANARY /Users/alice/Library/Application Support/Gator/config.db token=private";
        finishRequestMock.mockRejectedValueOnce(new Error(rawDetail)).mockResolvedValueOnce(completedConfigResponse());
        renderWithProviders(<WalkthroughLayout />, { preloadedState: configuredSetupState });
        const finish = await advanceToFinish();
        const controls = screen.getByRole("group", { name: "Setup step controls" });

        await userEvent.click(finish);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Could not finish setup. Try again.");
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawDetail);
        expect(finish).toHaveAccessibleDescription("Could not finish setup. Try again.");
        expect(controls).toHaveAttribute("aria-busy", "false");
        expect(finish).toBeEnabled();
        expect(screen.getByRole("button", { name: /Back/ })).toBeEnabled();

        await userEvent.click(finish);

        await waitFor(() => expect(finishRequestMock).toHaveBeenCalledTimes(2));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawDetail);
    });

    test.each([
        ["missing", undefined],
        ["wrong", { setupState: "required" }],
        ["malformed", { setupState: 7 }]
    ])("rejects a %s 2xx Finish result and accepts a later confirmed retry", async (_label, result) => {
        finishRequestMock.mockResolvedValueOnce(result).mockResolvedValueOnce(completedConfigResponse());
        renderWithProviders(<WalkthroughLayout />, { preloadedState: configuredSetupState });
        const finish = await advanceToFinish();

        await userEvent.click(finish);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Could not finish setup. Try again.");
        expect(finishRequestMock).toHaveBeenCalledTimes(1);

        await userEvent.click(finish);

        await waitFor(() => expect(finishRequestMock).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    test("describes LAN and remote connection modes without requiring a proxy", () => {
        renderWithProviders(<ConnectionWalkthrough />);

        expect(
            screen.getByText(
                "Choose how clients will connect to this Gator server. LAN URL keeps connections on your local " +
                    "network and does not require a public tunnel. For remote access, configure Dynamic DNS / Custom URL " +
                    "or use Zrok. Zrok creates a public tunnel and routes your server traffic through its service.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "To protect your Gator server, we have set up password-based authentication. Each client must provide " +
                    "the password to use the Gator Server API.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(
            screen.getByText("Below, set a password and choose a connection mode.", { exact: true })
        ).toBeInTheDocument();
        expect(
            screen.getByText("To continue, set a password and choose a connection mode.", { exact: true })
        ).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("you'll need to either setup");
        expect(document.body).not.toHaveTextContent("we have setup password-based authentication");
        expect(document.body).not.toHaveTextContent("set a password and a proxy service");
    });

    test("explains the public-only Zrok boundary without promising reservation changes", () => {
        renderWithProviders(<ConnectionWalkthrough />, {
            preloadedState: { config: { proxyService: "zrok" } }
        });

        expect(screen.getByText(/Zrok uses the v2 profile already enrolled on this Mac/)).toBeInTheDocument();
        expect(screen.getByText(/Gator creates open public shares only/)).toBeInTheDocument();
        expect(screen.getByText(/provider-assigned URL is.*not reserved.*may change/s)).toBeInTheDocument();
        expect(screen.getByText(/never requests or stores an enrollment token/)).toBeInTheDocument();
        expect(screen.getByText(/does not alter names in your profile/)).toBeInTheDocument();
        expect(screen.queryByRole("checkbox", { name: /reserved/i })).not.toBeInTheDocument();
        expect(screen.queryByRole("textbox", { name: /reserved/i })).not.toBeInTheDocument();
    });

    test("uses current text-only System Settings guidance without stale app screenshots", () => {
        renderWithProviders(<PermissionsWalkthrough />);

        expect(screen.getByText("Full Disk Access", { selector: "strong" }).parentElement).toHaveTextContent(
            "Gator requires Full Disk Access to read the Messages database and detect new iMessage activity. " +
                "Accessibility is optional and is not required for basic messaging."
        );
        expect(
            screen.getByText(
                "The permission check below reports this Mac's current status. Full Disk Access must pass before " +
                    "Gator can read or serve iMessage data.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "Contacts access is optional and requested separately. After setup, open Contacts in this desktop " +
                    "app, choose Permissions > Request Permission, and approve the macOS prompt. If access was denied, " +
                    "enable Gator in System Settings > Privacy & Security > Contacts, then refresh the status. Phones " +
                    "and remote browsers cannot open this Mac privacy prompt.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "Use the labelled settings shortcuts to open the relevant System Settings page. Opening a shortcut " +
                    "does not grant access. For Full Disk Access, turn on Gator in the app list. If Gator is not listed, " +
                    "use the add button and choose Gator from Applications.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "Return to Gator and choose Refresh macOS permissions. If macOS asks you to quit and reopen Gator " +
                    "after changing Full Disk Access, do so before continuing.",
                { exact: true }
            )
        ).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("able to use Gator");
        expect(document.body).not.toHaveTextContent("System Preferences");
        expect(document.body).not.toHaveTextContent("BlueBubble App");
        expect(screen.queryByRole("img")).not.toBeInTheDocument();
    });

    test("uses the two-word check out verb in the completion guidance", () => {
        renderWithProviders(<ConfigurationsWalkthrough />);

        expect(screen.getByText(/you may want to check out to customize your Gator experience/i)).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("you may want to checkout");
    });

    test("names the generated server connection QR image", async () => {
        requestMock.mockImplementation(async (method: string, routePath: string) => {
            if (method === "GET" && routePath === "/api/v1/system/identity") {
                return {
                    computerId: "test-computer",
                    imessageAccount: { status: "detected", address: "user@example.test" }
                };
            }
            return undefined;
        });
        renderWithProviders(<HomeLayout />, {
            preloadedState: {
                config: {
                    serverAddress: "https://example.test",
                    socketPort: 1234
                }
            }
        });

        await userEvent.click(screen.getByRole("button", { name: "Show QR Code" }));
        await userEvent.type(await screen.findByLabelText("Current server password"), "test-password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));

        expect(await screen.findByRole("img", { name: "Server connection QR code" })).toBeInTheDocument();
    });
});

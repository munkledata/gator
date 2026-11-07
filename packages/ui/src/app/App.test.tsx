import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));
vi.mock("./containers/navigation/Navigation", () => ({
    Navigation: () => <div>Dashboard navigation</div>
}));
vi.mock("./containers/setup/Setup", () => ({
    Setup: () => <div>First-run setup</div>
}));

import App, { AppBootstrapGate } from "./App";
import {
    BOOTSTRAP_RESOURCES,
    resourceSucceeded,
    type BootstrapResource,
    type BootstrapResourceState,
    type BootstrapState
} from "./bootstrap";
import { configWriteSettlementChanged } from './configPersistence';
import { setConfig } from "./slices/ConfigSlice";
import { act, cleanup, renderWithProviders, screen } from "../test/testUtils";

afterEach(cleanup);

const resource = (
    status: BootstrapResourceState["status"],
    overrides: Partial<BootstrapResourceState> = {}
): BootstrapResourceState => ({
    status,
    retrying: false,
    error: null,
    diagnostics: [],
    ...overrides
});

const bootstrapState = (
    status: BootstrapResourceState["status"],
    overrides: Partial<Record<BootstrapResource, BootstrapResourceState>> = {}
): BootstrapState => ({
    resources: Object.fromEntries(
        BOOTSTRAP_RESOURCES.map(name => [name, overrides[name] ?? resource(status)])
    ) as BootstrapState["resources"]
});

describe("App bootstrap gate", () => {
    it("explains a slow settings change and clears the message once the change settles", () => {
        const rendered = renderWithProviders(<AppBootstrapGate />, {
            preloadedState: { bootstrap: bootstrapState("ready"), config: { setupState: "complete" } }
        });
        act(() => rendered.store.dispatch(configWriteSettlementChanged(true)));
        expect(screen.getByRole("alert", { name: "Waiting for a settings change" })).toHaveTextContent("Its outcome is not yet confirmed.");
        expect(screen.getByRole("alert", { name: "Waiting for a settings change" })).toHaveTextContent(
            "That setting stays unavailable until the server Mac answers."
        );
        expect(screen.queryByRole("button", { name: /retry.*change/i })).not.toBeInTheDocument();
        act(() => rendered.store.dispatch(configWriteSettlementChanged(false)));
        expect(screen.queryByText("Waiting for a settings change")).not.toBeInTheDocument();
    });

    it("shows only configuration guidance while the first bootstrap effect leaves idle", () => {
        renderWithProviders(<AppBootstrapGate />, {
            preloadedState: { bootstrap: bootstrapState("idle") }
        });

        expect(screen.getByRole("status")).toHaveTextContent("Loading Gator configuration");
        expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
        expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();
    });

    it("never flashes onboarding while an established user configuration is still loading", () => {
        const rendered = renderWithProviders(<App />, {
            preloadedState: { bootstrap: bootstrapState("loading") }
        });

        expect(screen.getByRole("status")).toHaveTextContent("Loading Gator configuration");
        expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
        expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();

        act(() => {
            rendered.store.dispatch(setConfig({
                name: "setupState",
                value: "complete",
                saveToDb: false
            }));
            for (const name of BOOTSTRAP_RESOURCES) {
                rendered.store.dispatch(resourceSucceeded({ resource: name }));
            }
        });

        expect(screen.getByText("Dashboard navigation")).toBeInTheDocument();
        expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
    });

    it.each([
        ["ready", "complete"],
        ["ready", "required"],
        ["degraded", "complete"]
    ] as const)(
        "keeps incomplete resource data behind remaining-startup guidance for %s/%s config authority",
        (configStatus, setupState) => {
            renderWithProviders(<App />, {
                preloadedState: {
                    bootstrap: bootstrapState("ready", {
                        config: resource(configStatus, configStatus === "degraded"
                            ? { diagnostics: ["startup.config.legacy_fields_quarantined"] }
                            : {}),
                        webhooks: resource("loading")
                    }),
                    config: { setupState, tutorialIsDone: setupState === "complete" }
                }
            });

            expect(screen.getByRole("status")).toHaveTextContent(
                "Loading remaining Gator startup information"
            );
            expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();
            expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
        }
    );

    it("opens setup only after a ready snapshot explicitly requires it", async () => {
        renderWithProviders(<App />, {
            preloadedState: {
                bootstrap: bootstrapState("ready"),
                config: { setupState: "required", tutorialIsDone: true }
            }
        });

        expect(await screen.findByText("First-run setup")).toBeInTheDocument();
        expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();
    });

    it("blocks both setup and dashboard when configuration failed and shows retry diagnostics", () => {
        renderWithProviders(<App />, {
            preloadedState: {
                bootstrap: bootstrapState("ready", {
                    config: resource("retryable-error", {
                        error: "Could not load the saved configuration.",
                        diagnostics: ["startup.config.load_failed"]
                    })
                })
            }
        });

        expect(screen.getByRole("alert")).toHaveTextContent("Gator could not finish starting");
        expect(screen.getByRole("alert")).toHaveTextContent("startup.config.load_failed");
        expect(screen.getByRole("button", { name: "Retry startup checks" })).toBeInTheDocument();
        expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
        expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();
    });

    it.each([
        ["complete", "Dashboard navigation", "First-run setup"],
        ["required", "First-run setup", "Dashboard navigation"]
    ] as const)(
        "renders the %s surface with neutral guidance when a non-critical resource fails",
        async (setupState, expectedSurface, absentSurface) => {
            renderWithProviders(<App />, {
                preloadedState: {
                    bootstrap: bootstrapState("ready", {
                        webhooks: resource("retryable-error", {
                            error: "Could not load registered webhooks.",
                            diagnostics: ["startup.webhooks.load_failed"]
                        })
                    }),
                    config: { setupState, tutorialIsDone: setupState === "complete" }
                }
            });

            expect(await screen.findByText(expectedSurface)).toBeInTheDocument();
            expect(screen.queryByText(absentSurface)).not.toBeInTheDocument();
            expect(screen.getByRole("alert")).toHaveTextContent("Some startup checks need attention");
            expect(screen.getByRole("alert")).toHaveTextContent(
                "Gator is usable, but the following startup checks need attention."
            );
            expect(screen.getByRole("alert")).toHaveTextContent("Webhooks");
            expect(screen.getByRole("alert")).toHaveTextContent("startup.webhooks.load_failed");
        }
    );

    it("keeps a diagnostic-only config usable without claiming its refresh failed", () => {
        renderWithProviders(<App />, {
            preloadedState: {
                bootstrap: bootstrapState("ready", {
                    config: resource("degraded", {
                        diagnostics: ["startup.config.legacy_fields_quarantined"]
                    })
                }),
                config: { setupState: "complete", tutorialIsDone: false }
            }
        });

        expect(screen.getByText("Dashboard navigation")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent("Some startup checks need attention");
        expect(screen.getByRole("alert")).toHaveTextContent("startup.config.legacy_fields_quarantined");
        expect(screen.getByRole("alert")).not.toHaveTextContent(/could not be refreshed/i);
    });

    it("fails closed when a ready phase lacks authoritative setup state", () => {
        renderWithProviders(<App />, {
            preloadedState: {
                bootstrap: bootstrapState("ready", {
                    webhooks: resource("retryable-error", {
                        error: "Could not load registered webhooks.",
                        diagnostics: ["startup.webhooks.load_failed"]
                    })
                }),
                config: { tutorialIsDone: true }
            }
        });

        expect(screen.getByRole("alert")).toHaveTextContent("Gator could not finish starting");
        expect(screen.getByRole("alert")).toHaveTextContent("The saved setup state is unavailable.");
        expect(screen.getByRole("alert")).toHaveTextContent("Webhooks");
        expect(screen.getByRole("alert")).toHaveTextContent("startup.webhooks.load_failed");
        expect(screen.getByRole("button", { name: "Retry startup checks" })).toBeInTheDocument();
        expect(screen.queryByText("Dashboard navigation")).not.toBeInTheDocument();
        expect(screen.queryByText("First-run setup")).not.toBeInTheDocument();
    });
});

import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));

import { apiClient, invoke } from "lib/apiClient";
import { AppleScreeningField } from "./AppleScreeningField";

const confirmed = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    exposeAppleScreening: value
});

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmed(true));
});

const LABEL = "Apple spam screening";

describe("AppleScreeningField", () => {
    test("reflects the stored state and says that Gator only passes on Apple's marks", () => {
        renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { expose_apple_screening: true } }
        });

        const checkbox = screen.getByRole("checkbox", { name: LABEL });
        expect(checkbox).toBeChecked();
        expect(checkbox).toHaveAccessibleDescription(
            "When enabled, paired apps also receive the marks Apple's Messages app keeps: which chats it " +
                "filtered and which messages it flagged as spam, so the apps can sort them out. " +
                "Gator only passes on Apple's own marks; it does not judge messages itself. The change applies " +
                "right away; no restart is needed."
        );
    });

    test("renders an omitted setting as off (the server default)", () => {
        renderWithProviders(<AppleScreeningField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("turns the setting on and off through the admin config call", async () => {
        vi.mocked(apiClient.request).mockResolvedValueOnce(confirmed(true)).mockResolvedValueOnce(confirmed(false));
        const { store } = renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { expose_apple_screening: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            expose_apple_screening: true
        });
        await waitFor(() => expect(store.getState().configMutations.expose_apple_screening?.status).toBe("confirmed"));
        expect(store.getState().config.expose_apple_screening).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent("Apple spam screening setting saved.");

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(apiClient.request).toHaveBeenLastCalledWith("POST", "/api/v1/admin/config", {
            expose_apple_screening: false
        });
        await waitFor(() => expect(store.getState().config.expose_apple_screening).toBe(false));
        expect(invoke).not.toHaveBeenCalled();
    });

    test("restores the previous value and shows fixed guidance when the save fails", async () => {
        const privateCanary = "private-apple-screening-transport-detail";
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error(privateCanary));
        const { store } = renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { expose_apple_screening: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Apple spam screening setting could not be confirmed. This page restored the previous " +
                "confirmed value, but the server may already have saved the change. Reload the dashboard to see " +
                "the saved value."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.expose_apple_screening).toBe(false);
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });
});

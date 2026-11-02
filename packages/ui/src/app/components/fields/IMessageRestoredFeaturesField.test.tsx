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
import { IMessageRestoredFeaturesField } from "./IMessageRestoredFeaturesField";

const confirmed = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    imessageRestoredFeaturesEnabled: value
});

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmed(true));
});

const LABEL = "Restored iMessage features";

describe("IMessageRestoredFeaturesField", () => {
    test("reflects the stored state and says what else the features need", () => {
        renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessage_restored_features_enabled: true } }
        });

        const checkbox = screen.getByRole("checkbox", { name: LABEL });
        expect(checkbox).toBeChecked();
        expect(checkbox).toHaveAccessibleDescription(
            "When enabled, paired apps can use the restored iMessage group reactions, replies, edits, " +
                "unsends, effects and richer attachments sent through the Messages helper. " +
                "These features work only while the approved Messages helper is connected. The change applies " +
                "right away; no restart is needed."
        );
    });

    test("renders an omitted setting as off (the server default)", () => {
        renderWithProviders(<IMessageRestoredFeaturesField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("turns the setting on and off through the admin config call", async () => {
        vi.mocked(apiClient.request).mockResolvedValueOnce(confirmed(true)).mockResolvedValueOnce(confirmed(false));
        const { store } = renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessage_restored_features_enabled: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            imessage_restored_features_enabled: true
        });
        await waitFor(() =>
            expect(store.getState().configMutations.imessage_restored_features_enabled?.status).toBe("confirmed")
        );
        expect(store.getState().config.imessage_restored_features_enabled).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent("Restored iMessage features setting saved.");

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(apiClient.request).toHaveBeenLastCalledWith("POST", "/api/v1/admin/config", {
            imessage_restored_features_enabled: false
        });
        await waitFor(() => expect(store.getState().config.imessage_restored_features_enabled).toBe(false));
        expect(invoke).not.toHaveBeenCalled();
    });

    test("restores the previous value and shows fixed guidance when the save fails", async () => {
        const privateCanary = "private-restored-features-transport-detail";
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error(privateCanary));
        const { store } = renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessage_restored_features_enabled: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Restored iMessage features setting could not be confirmed. This page restored the previous " +
                "confirmed value, but the server may already have saved the change. Reload the dashboard to see " +
                "the saved value."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.imessage_restored_features_enabled).toBe(false);
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });
});

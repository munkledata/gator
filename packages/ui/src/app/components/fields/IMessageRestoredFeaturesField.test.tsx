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

const configWriteCalls = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config");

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
            preloadedState: { config: { imessageRestoredFeaturesEnabled: true } }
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
        const { store } = renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessageRestoredFeaturesEnabled: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            imessageRestoredFeaturesEnabled: true
        });
        await waitFor(() =>
            expect(store.getState().configMutations.imessageRestoredFeaturesEnabled?.status).toBe("confirmed")
        );
        expect(store.getState().config.imessageRestoredFeaturesEnabled).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent("Restored iMessage features setting saved.");

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(configWriteCalls()[1]).toEqual(["POST", "/api/v1/admin/config", { imessageRestoredFeaturesEnabled: false }]);
        await waitFor(() => expect(store.getState().config.imessageRestoredFeaturesEnabled).toBe(false));
        expect(invoke).not.toHaveBeenCalled();
    });

    test("disables the checkbox while its save is pending, so a second change cannot start", async () => {
        let finishSave!: () => void;
        vi.mocked(apiClient.request).mockReturnValueOnce(
            new Promise(resolve => {
                finishSave = () => resolve(confirmed(true));
            })
        );
        const { store } = renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessageRestoredFeaturesEnabled: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving Restored iMessage features setting…");
        await userEvent.click(checkbox);
        expect(configWriteCalls()).toHaveLength(1);

        finishSave();
        await waitFor(() => expect(store.getState().configMutations.imessageRestoredFeaturesEnabled?.status).toBe("confirmed"));
        expect(checkbox).toBeEnabled();
        expect(checkbox).toBeChecked();
    });

    test("restores the previous value and shows fixed guidance when the save fails", async () => {
        const privateCanary = "private-restored-features-transport-detail";
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error(privateCanary));
        const { store } = renderWithProviders(<IMessageRestoredFeaturesField />, {
            preloadedState: { config: { imessageRestoredFeaturesEnabled: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Restored iMessage features setting could not be confirmed. This page restored the previous " +
                "confirmed value, but the server may already have saved the change. Reload the dashboard to see " +
                "the saved value."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.imessageRestoredFeaturesEnabled).toBe(false);
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });
});

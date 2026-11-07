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

const LABEL = "Apple spam screening";

describe("AppleScreeningField", () => {
    test("reflects the stored state and says that Gator only passes on Apple's marks", () => {
        renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { exposeAppleScreening: true } }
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
        const { store } = renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { exposeAppleScreening: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            exposeAppleScreening: true
        });
        await waitFor(() => expect(store.getState().configMutations.exposeAppleScreening?.status).toBe("confirmed"));
        expect(store.getState().config.exposeAppleScreening).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent("Apple spam screening setting saved.");

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(configWriteCalls()[1]).toEqual(["POST", "/api/v1/admin/config", { exposeAppleScreening: false }]);
        await waitFor(() => expect(store.getState().config.exposeAppleScreening).toBe(false));
        expect(invoke).not.toHaveBeenCalled();
    });

    test("disables the checkbox while its save is pending, so a second change cannot start", async () => {
        let finishSave!: () => void;
        vi.mocked(apiClient.request).mockReturnValueOnce(
            new Promise(resolve => {
                finishSave = () => resolve(confirmed(true));
            })
        );
        const { store } = renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { exposeAppleScreening: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving Apple spam screening setting…");
        await userEvent.click(checkbox);
        expect(configWriteCalls()).toHaveLength(1);

        finishSave();
        await waitFor(() => expect(store.getState().configMutations.exposeAppleScreening?.status).toBe("confirmed"));
        expect(checkbox).toBeEnabled();
        expect(checkbox).toBeChecked();
    });

    test("restores the previous value and shows fixed guidance when the save fails", async () => {
        const privateCanary = "private-apple-screening-transport-detail";
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error(privateCanary));
        const { store } = renderWithProviders(<AppleScreeningField />, {
            preloadedState: { config: { exposeAppleScreening: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Apple spam screening setting could not be confirmed. This page restored the previous " +
                "confirmed value, but the server may already have saved the change. Reload the dashboard to see " +
                "the saved value."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.exposeAppleScreening).toBe(false);
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });
});

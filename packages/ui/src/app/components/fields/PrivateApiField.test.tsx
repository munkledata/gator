import {
    PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    SANITIZED_CONFIG_FIXTURE,
    type PrivateApiStatus
} from "@bluebubbles/admin-contract";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    act,
    cleanup,
    renderWithProviders,
    screen,
    userEvent,
    waitFor,
    within
} from "../../../test/testUtils";

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));

const { getPrivateApiRequirementsMock, getPrivateApiStatusMock, updateConfigMock } = vi.hoisted(() => ({
    getPrivateApiRequirementsMock: vi.fn(),
    getPrivateApiStatusMock: vi.fn(),
    updateConfigMock: vi.fn()
}));
vi.mock("../../utils/IpcUtils", () => ({
    getPrivateApiRequirements: getPrivateApiRequirementsMock,
    getPrivateApiStatus: getPrivateApiStatusMock,
    updateConfig: updateConfigMock
}));

import { apiClient } from "lib/apiClient";
import { PrivateApiField } from "./PrivateApiField";

const privateApiToggleCases = [
    {
        label: "Messages",
        accessibleName: "Legacy all-purpose Messages API",
        otherAccessibleName: "Legacy all-purpose FaceTime API",
        configKey: "enable_private_api"
    },
    {
        label: "FaceTime",
        accessibleName: "Legacy all-purpose FaceTime API",
        otherAccessibleName: "Legacy all-purpose Messages API",
        configKey: "enable_ft_private_api"
    }
] as const;

const PREFERENCES_GROUP = "Legacy Private API preferences";

const retiredStatus = (
    enabled = false,
    faceTimeEnabled = false
): PrivateApiStatus => ({
    ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    enabled,
    ft_enabled: faceTimeEnabled
});

const confirmedPrivateApiPreferences = (messages: boolean, faceTime: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    enablePrivateApi: messages,
    enableFtPrivateApi: faceTime
});

afterEach(() => {
    cleanup();
    document.body.removeAttribute("tabindex");
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockImplementation(async (_method, _path, input) => {
        const patch = input as Record<string, unknown>;
        return confirmedPrivateApiPreferences(
            Object.hasOwn(patch, "enable_private_api")
                ? patch.enable_private_api === true
                : SANITIZED_CONFIG_FIXTURE.enablePrivateApi,
            Object.hasOwn(patch, "enable_ft_private_api")
                ? patch.enable_ft_private_api === true
                : SANITIZED_CONFIG_FIXTURE.enableFtPrivateApi
        );
    });
    updateConfigMock.mockImplementation(async patch => {
        const response = await apiClient.request("POST", "/api/v1/admin/config", patch);
        if (!response || typeof response !== "object" || Array.isArray(response)) {
            throw new Error("The server returned an invalid configuration response");
        }
        const isMessagesPatch = Object.hasOwn(patch, "enable_private_api");
        const canonicalKey = isMessagesPatch ? "enablePrivateApi" : "enableFtPrivateApi";
        const confirmed = (response as Record<string, unknown>)[canonicalKey];
        if (typeof confirmed !== "boolean") {
            throw new Error("The server returned an invalid configuration response");
        }
        return {
            [isMessagesPatch ? "enable_private_api" : "enable_ft_private_api"]: confirmed
        } as never;
    });
    getPrivateApiRequirementsMock.mockResolvedValue(PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE);
    getPrivateApiStatusMock.mockResolvedValue(retiredStatus());
});

describe("PrivateApiField", () => {
    test("renders the retirement-only surface and preserves older saved toggle state", async () => {
        renderWithProviders(<PrivateApiField />, {
            preloadedState: {
                config: {
                    enable_private_api: true,
                    enable_ft_private_api: false
                }
            }
        });

        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        const faceTime = screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" });
        expect(messages).toBeChecked();
        expect(messages).toBeEnabled();
        expect(faceTime).not.toBeChecked();
        expect(faceTime).toBeDisabled();
        expect(messages).toHaveAccessibleDescription(
            /legacy all-purpose Messages Private API switch is retired.*reviewed Messages helper/i
        );
        expect(faceTime).toHaveAccessibleDescription(
            /legacy all-purpose FaceTime Private API switch is retired.*no reviewed FaceTime helper/i
        );

        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
        expect(screen.getByRole("status")).toHaveTextContent(
            "The legacy all-purpose Private API mode is retired. This build includes a reviewed " +
                "Messages helper for separately approved features."
        );
        expect(screen.queryByRole("link", { name: /Private API Setup Docs/i }))
            .not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Re-inject Helper/i }))
            .not.toBeInTheDocument();
        expect(screen.queryByRole("checkbox", { name: "FaceTime Calling (Experimental)" }))
            .not.toBeInTheDocument();
    });

    test("associates custom help text with each retained safe-off toggle", () => {
        renderWithProviders(
            <PrivateApiField helpTextMessages="msg help" helpTextFaceTime="ft help" />
        );

        const messagesHelp = screen.getByText("msg help");
        const faceTimeHelp = screen.getByText("ft help");
        expect(screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" }))
            .toHaveAttribute("aria-describedby", messagesHelp.id);
        expect(screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" }))
            .toHaveAttribute("aria-describedby", faceTimeHelp.id);
    });

    test("keeps retirement permission requirements visible and keyboard-refreshable", async () => {
        const requirements = PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE.map(item => ({ ...item }));
        renderWithProviders(<PrivateApiField />, {
            preloadedState: {
                runtimeStatus: {
                    permissions: [],
                    privateApiRequirements: requirements
                }
            }
        });

        const region = screen.getByRole("region", { name: "Legacy Private API Requirements" });
        expect(region).toBeInTheDocument();
        expect(screen.getByText("Legacy all-purpose Messages mode available")).toBeInTheDocument();
        expect(screen.getAllByText("Fail").length).toBeGreaterThan(0);
        const refresh = screen.getByRole("button", {
            name: "Refresh legacy Private API requirements"
        });
        refresh.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(getPrivateApiRequirementsMock).toHaveBeenCalledTimes(1));
        expect(region).toHaveFocus();
    });

    test("blocks all new enablement after the strict unavailable result", async () => {
        renderWithProviders(<PrivateApiField />);

        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        const faceTime = screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" });
        expect(messages).not.toBeChecked();
        expect(faceTime).not.toBeChecked();
        expect(messages).toBeDisabled();
        expect(faceTime).toBeDisabled();

        await userEvent.click(messages);
        await userEvent.click(faceTime);
        expect(apiClient.request).not.toHaveBeenCalled();
    });

    test("keeps new enablement blocked while the first status request is unconfirmed", async () => {
        const request = deferred<PrivateApiStatus>();
        getPrivateApiStatusMock.mockReturnValueOnce(request.promise);
        renderWithProviders(<PrivateApiField />);

        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        const faceTime = screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" });
        expect(screen.getByRole("region", { name: "Legacy Private API Status" }))
            .toHaveAttribute("aria-busy", "true");
        expect(messages).toBeDisabled();
        expect(faceTime).toBeDisabled();

        await act(async () => request.resolve(retiredStatus()));

        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
        expect(messages).toBeDisabled();
        expect(faceTime).toBeDisabled();
    });

    test.each(privateApiToggleCases)(
        "allows only safe-off for an older stored $label preference while status is pending",
        async ({ accessibleName, otherAccessibleName, configKey }) => {
            const request = deferred<PrivateApiStatus>();
            getPrivateApiStatusMock.mockReturnValueOnce(request.promise);
            const { store } = renderWithProviders(<PrivateApiField />, {
                preloadedState: { config: { [configKey]: true } }
            });

            const checkedToggle = screen.getByRole("checkbox", { name: accessibleName });
            const otherToggle = screen.getByRole("checkbox", { name: otherAccessibleName });
            expect(checkedToggle).toBeChecked();
            expect(checkedToggle).toBeEnabled();
            expect(otherToggle).not.toBeChecked();
            expect(otherToggle).toBeDisabled();

            await userEvent.click(checkedToggle);

            expect(apiClient.request).toHaveBeenCalledExactlyOnceWith(
                "POST",
                "/api/v1/admin/config",
                { [configKey]: false }
            );
            await waitFor(() => expect(store.getState().configMutations[configKey]?.status)
                .toBe("confirmed"));
            expect(checkedToggle).not.toBeChecked();
            expect(checkedToggle).toBeDisabled();

            await act(async () => request.resolve(retiredStatus()));
            expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
            expect(checkedToggle).toBeDisabled();
            expect(otherToggle).toBeDisabled();
        }
    );

    test("allows a status-reported older Messages preference to be turned off, never on", async () => {
        getPrivateApiStatusMock.mockResolvedValueOnce(retiredStatus(true));
        const { store } = renderWithProviders(<PrivateApiField />);

        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        await waitFor(() => expect(messages).toBeChecked());
        expect(messages).toBeEnabled();
        expect(screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" })).toBeDisabled();

        await userEvent.click(messages);

        expect(apiClient.request).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/config",
            { enable_private_api: false }
        );
        await waitFor(() => expect(store.getState().configMutations.enable_private_api?.status)
            .toBe("confirmed"));
        expect(messages).not.toBeChecked();
        expect(messages).toBeDisabled();
        expect(within(screen.getByRole("group", { name: PREFERENCES_GROUP })).getByRole("status"))
            .toHaveTextContent(
                "Legacy Private API preference saved. Separately approved Messages features are unchanged."
            );
    });

    test("contains a hostile status failure and retry confirms only unavailability", async () => {
        const rawFailure = "PRIVATE_STATUS_CANARY /Users/private/helper.sock token=private-status";
        getPrivateApiStatusMock
            .mockRejectedValueOnce(new Error(rawFailure))
            .mockResolvedValueOnce(retiredStatus());
        renderWithProviders(<PrivateApiField />);

        const alert = await screen.findByRole("alert");
        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        const faceTime = screen.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" });
        expect(alert).toHaveTextContent("Unable to refresh legacy Private API status. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(messages).toBeDisabled();
        expect(faceTime).toBeDisabled();

        await userEvent.click(screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        }));

        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        expect(getPrivateApiStatusMock).toHaveBeenCalledTimes(2);
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
        expect(messages).toBeDisabled();
        expect(faceTime).toBeDisabled();
    });

    test("moves focus to the preference group after safe-off disables its origin", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        getPrivateApiStatusMock.mockResolvedValueOnce(retiredStatus(true));
        renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_private_api: true } }
        });

        const group = screen.getByRole("group", { name: PREFERENCES_GROUP });
        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
        expect(messages).toBeEnabled();

        await userEvent.click(messages);
        expect(group).toHaveAttribute("aria-busy", "true");
        expect(within(group).getByRole("status"))
            .toHaveTextContent("Saving legacy Private API preference…");
        document.body.tabIndex = -1;
        document.body.focus();

        write.resolve(confirmedPrivateApiPreferences(false, false));
        await waitFor(() => expect(group).toHaveFocus());
        expect(messages).not.toBeChecked();
        expect(messages).toBeDisabled();
        expect(group).toHaveAttribute("aria-busy", "false");
    });

    test("does not steal focus when the user moves elsewhere during safe-off", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        getPrivateApiStatusMock.mockResolvedValueOnce(retiredStatus(true));
        renderWithProviders(
            <>
                <PrivateApiField />
                <button type="button">Next setting</button>
            </>,
            { preloadedState: { config: { enable_private_api: true } } }
        );

        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        await waitFor(() => expect(messages).toBeEnabled());
        await userEvent.click(messages);
        const nextSetting = screen.getByRole("button", { name: "Next setting" });
        nextSetting.focus();

        write.resolve(confirmedPrivateApiPreferences(false, false));
        await waitFor(() => expect(screen.getByText(/Legacy Private API preference saved\./i))
            .toBeInTheDocument());
        expect(nextSetting).toHaveFocus();
        expect(messages).toBeDisabled();
    });

    test("rolls back a lost safe-off response with fixed, non-sensitive guidance", async () => {
        const privateCanary = "PRIVATE_API_SAVE_CANARY /Users/private/helper.sock";
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error(privateCanary));
        getPrivateApiStatusMock.mockResolvedValueOnce(retiredStatus(true));
        const { store } = renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_private_api: true } }
        });
        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        await waitFor(() => expect(messages).toBeEnabled());

        await userEvent.click(messages);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "The legacy Messages Private API preference remains unconfirmed. This page restored the previous confirmed " +
            "value for each failed preference, but the server may already have saved or applied the change. Reload " +
            "the dashboard and refresh legacy Private API status before trying again."
        );
        expect(alert).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.enable_private_api).toBe(true);
        expect(store.getState().configMutations.enable_private_api?.status).toBe("failed");
        expect(messages).toBeChecked();
        expect(messages).toBeEnabled();
        expect(screen.getByRole("group", { name: PREFERENCES_GROUP }))
            .toHaveAttribute("aria-busy", "false");
    });

    test.each([
        {
            label: "missing preference confirmation",
            response: (() => {
                const response: Record<string, unknown> = { ...SANITIZED_CONFIG_FIXTURE };
                delete response.enablePrivateApi;
                return response;
            })(),
            canary: null
        },
        {
            label: "hostile preference confirmation",
            response: {
                ...SANITIZED_CONFIG_FIXTURE,
                enablePrivateApi: "PRIVATE_API_INVALID_CONFIRMATION /Users/private/helper.sock"
            },
            canary: "PRIVATE_API_INVALID_CONFIRMATION"
        }
    ])("fails closed on a $label", async ({ response, canary }) => {
        vi.mocked(apiClient.request).mockResolvedValueOnce(response);
        getPrivateApiStatusMock.mockResolvedValueOnce(retiredStatus(true));
        const { store } = renderWithProviders(<PrivateApiField />, {
            preloadedState: { config: { enable_private_api: true } }
        });
        const messages = screen.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
        await waitFor(() => expect(messages).toBeEnabled());

        await userEvent.click(messages);

        expect(await screen.findByRole("alert")).toHaveTextContent("remains unconfirmed");
        if (canary) expect(document.body).not.toHaveTextContent(canary);
        expect(store.getState().config.enable_private_api).toBe(true);
        expect(store.getState().configMutations.enable_private_api?.status).toBe("failed");
        expect(messages).toBeChecked();
        expect(messages).toBeEnabled();
    });

    test("names an older unresolved failure instead of a later confirmed preference", () => {
        renderWithProviders(<PrivateApiField />, {
            preloadedState: {
                config: {
                    enable_private_api: true,
                    enable_ft_private_api: true
                },
                configMutations: {
                    enable_private_api: { status: "failed", error: null },
                    enable_ft_private_api: { status: "confirmed", error: null }
                }
            }
        });

        const group = screen.getByRole("group", { name: PREFERENCES_GROUP });
        expect(within(group).getByRole("alert")).toHaveTextContent(
            "The legacy Messages Private API preference remains unconfirmed."
        );
        expect(within(group).getByRole("alert")).not.toHaveTextContent(
            "The legacy FaceTime Private API preference remains unconfirmed."
        );
        expect(within(group).queryByText(/preference saved/i)).not.toBeInTheDocument();
    });
});

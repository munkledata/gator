import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, renderWithProviders, screen, userEvent, waitFor } from "../../../../test/testUtils";

const { dispatch, resetApp, toggleTutorialCompleted } = vi.hoisted(() => ({
    dispatch: vi.fn(),
    resetApp: vi.fn(),
    toggleTutorialCompleted: vi.fn()
}));

vi.mock("../../../hooks", () => ({ useAppDispatch: () => dispatch }));
vi.mock("../../../actions/GeneralActions", () => ({
    resetApp,
    toggleTutorialCompleted
}));
vi.mock("lib/apiClient", () => ({
    isAdminRouteBridgeAvailable: vi.fn(() => true)
}));

import { ResetSettings } from "./ResetSettings";

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    dispatch.mockImplementation((action: unknown) => action);
});

describe("ResetSettings", () => {
    test.each(["Reset Tutorial", "Reset App"])(
        "traps focus and returns it to %s after keyboard cancellation",
        async actionName => {
            renderWithProviders(<ResetSettings />);

            const opener = screen.getByRole("button", { name: actionName });
            opener.focus();
            await userEvent.keyboard("{Enter}");

            const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
            const decline = screen.getByRole("button", { name: "No" });
            const accept = screen.getByRole("button", { name: "Yes" });
            await waitFor(() => expect(decline).toHaveFocus());
            await userEvent.tab();
            expect(accept).toHaveFocus();
            await userEvent.tab();
            expect(decline).toHaveFocus();
            await userEvent.keyboard("{Escape}");

            await waitFor(() => expect(dialog).not.toBeInTheDocument());
            await waitFor(() => expect(opener).toHaveFocus());
            expect(resetApp).not.toHaveBeenCalled();
            expect(toggleTutorialCompleted).not.toHaveBeenCalled();
            expect(dispatch).not.toHaveBeenCalled();
        }
    );

    test("keeps tutorial reset pending and clears logs only after daemon success", async () => {
        const tutorialReset = deferred<void>();
        toggleTutorialCompleted.mockReturnValueOnce(tutorialReset.promise);
        renderWithProviders(<ResetSettings />);

        const opener = screen.getByRole("button", { name: "Reset Tutorial" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const decline = screen.getByRole("button", { name: "No" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        await userEvent.click(accept);

        expect(toggleTutorialCompleted).toHaveBeenCalledExactlyOnceWith(false);
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(tutorialReset.promise);

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);

        expect(dialog).toBeInTheDocument();
        expect(toggleTutorialCompleted).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        tutorialReset.resolve(undefined);

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "logs/clear" }));
    });

    test("shows fixed focused guidance after hostile rejection and allows retry", async () => {
        const rawDetail =
            "RESET_TUTORIAL_CANARY /Users/alice/Library/Application Support/Gator/config.db token=private";
        toggleTutorialCompleted.mockRejectedValueOnce(new Error(rawDetail)).mockResolvedValueOnce(undefined);
        renderWithProviders(<ResetSettings />);

        const opener = screen.getByRole("button", { name: "Reset Tutorial" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(/^Could not reset the tutorial\. Try again\.$/);
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawDetail);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(dispatch).toHaveBeenCalledTimes(1);

        await userEvent.click(accept);

        await waitFor(() => expect(toggleTutorialCompleted).toHaveBeenCalledTimes(2));
        expect(toggleTutorialCompleted).toHaveBeenNthCalledWith(2, false);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawDetail);
        expect(dispatch).toHaveBeenCalledTimes(3);
    });

    test("keeps configuration reset pending and guarded until the host responds", async () => {
        const configurationReset = deferred<void>();
        resetApp.mockReturnValueOnce(configurationReset.promise);
        renderWithProviders(<ResetSettings />);

        const opener = screen.getByRole("button", { name: "Reset App" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const decline = screen.getByRole("button", { name: "No" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        expect(dialog).toHaveAccessibleDescription(
            /The following system confirmation lists exactly what is deleted and what remains\./
        );
        await userEvent.click(accept);

        expect(resetApp).toHaveBeenCalledTimes(1);
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);

        expect(dialog).toBeInTheDocument();
        expect(resetApp).toHaveBeenCalledTimes(1);
        expect(toggleTutorialCompleted).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();

        configurationReset.resolve(undefined);

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("keeps hostile configuration-reset rejection private and allows retry", async () => {
        const rawDetail = "RESET_APP_CANARY /Users/alice/Library/Application Support/Gator/config.db token=private";
        resetApp.mockRejectedValueOnce(rawDetail).mockResolvedValueOnce(undefined);
        renderWithProviders(<ResetSettings />);

        const opener = screen.getByRole("button", { name: "Reset App" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            /^Configuration reset was not completed\. If Gator reported an error, restart it before trying again\.$/
        );
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawDetail);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(toggleTutorialCompleted).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();

        await userEvent.click(accept);

        await waitFor(() => expect(resetApp).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawDetail);
    });
});

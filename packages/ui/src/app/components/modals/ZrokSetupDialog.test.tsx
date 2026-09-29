import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";

import { ZrokActivationError } from "../../utils/IpcUtils";
import { ZrokSetupDialog } from "./ZrokSetupDialog";

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const makeRef = () => React.createRef<HTMLElement>();

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(resolvePromise => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
};

describe("ZrokSetupDialog", () => {
    test("explains manual pre-enrollment without exposing token or registration controls", () => {
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                onConfirm={vi.fn()}
            />
        );

        const dialog = screen.getByRole("dialog", { name: "Use an existing zrok enrollment" });
        expect(dialog).toHaveAccessibleDescription(/Zrok enrollment must be completed outside Gator/);
        expect(screen.getByText(/never requests or stores an enrollment token/)).toBeInTheDocument();
        expect(screen.getByText(/provider assigns a non-reserved URL.*may change/s)).toBeInTheDocument();
        expect(screen.queryByText(/legacy credential|legacy token/i)).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(screen.queryByLabelText(/token/i)).toBeNull();
        expect(screen.getByText("Use an existing zrok enrollment").tagName).toBe("SPAN");
    });

    test("requires the explicit confirmation button before activating and closes after success", async () => {
        const activation = deferred<void>();
        const onConfirm = vi.fn(() => activation.promise);
        const onClose = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onConfirm={onConfirm}
            />
        );

        expect(onConfirm).not.toHaveBeenCalled();
        const confirmButton = screen.getByRole("button", { name: "Use enrolled profile" });
        await userEvent.click(confirmButton);

        expect(onConfirm).toHaveBeenCalledTimes(1);
        expect(confirmButton).toBeDisabled();
        expect(onClose).not.toHaveBeenCalled();

        activation.resolve();
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    test("shows vetted activation guidance and keeps the dialog open", async () => {
        const onClose = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onConfirm={vi.fn().mockRejectedValue(new ZrokActivationError("binary_unavailable"))}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The zrok binary is not available. Restore the bundled zrok tool before trying again."
        );
        expect(onClose).not.toHaveBeenCalled();
    });

    test.each([
        new Error("ZROK_DIALOG_PATH_CANARY /Users/alice/.zrok/config.json"),
        "ZROK_DIALOG_STRING_CANARY token=private"
    ])("replaces an untrusted activation rejection with fixed guidance", async rejection => {
        const rawDetail = rejection instanceof Error ? rejection.message : rejection;
        const onClose = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onConfirm={vi.fn().mockRejectedValue(rejection)}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Zrok setup could not be completed. Try again."
        );
        expect(document.body.textContent).not.toContain(rawDetail);
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Use enrolled profile" })).toBeEnabled();
    });

    test.each([
        {
            code: "binary_unavailable",
            expected: "The zrok binary is not available. Restore the bundled zrok tool before trying again."
        },
        {
            code: "FORGED_CODE",
            expected: "Zrok setup could not be completed. Try again."
        }
    ])("maps a mutated activation error code to closed guidance", async ({ code, expected }) => {
        const rawDetail = "ZROK_MUTATED_MESSAGE_CANARY /Users/alice/.zrok/private";
        const rejection = new ZrokActivationError("binary_unavailable");
        rejection.message = rawDetail;
        (rejection as { code: string }).code = code;
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                onConfirm={vi.fn().mockRejectedValue(rejection)}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(expected);
        expect(document.body.textContent).not.toContain(rawDetail);
    });

    test("cancel fires onCancel and closes without activation", async () => {
        const onCancel = vi.fn();
        const onClose = vi.fn();
        const onConfirm = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onCancel={onCancel}
                onConfirm={onConfirm}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
    });

    test("traps keyboard focus and Escape closes without activating, then restores the opener", async () => {
        const onConfirm = vi.fn();

        const Harness = (): React.JSX.Element => {
            const [isOpen, setIsOpen] = React.useState(false);
            const modalRef = React.useRef<HTMLElement>(null);

            return (
                <>
                    <button type="button" onClick={() => setIsOpen(true)}>
                        Open Zrok setup
                    </button>
                    <ZrokSetupDialog
                        isOpen={isOpen}
                        modalRef={modalRef}
                        onClose={() => setIsOpen(false)}
                        onConfirm={onConfirm}
                    />
                </>
            );
        };
        renderWithProviders(<Harness />);

        const opener = screen.getByRole("button", { name: "Open Zrok setup" });
        await userEvent.click(opener);

        const cancelButton = await screen.findByRole("button", { name: "Cancel" });
        const confirmButton = screen.getByRole("button", { name: "Use enrolled profile" });
        await waitFor(() => expect(cancelButton).toHaveFocus());

        await userEvent.tab();
        expect(confirmButton).toHaveFocus();

        await userEvent.tab();
        expect(cancelButton).toHaveFocus();

        await userEvent.tab({ shift: true });
        expect(confirmButton).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onConfirm).not.toHaveBeenCalled();
    });
});

import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";
import { ConfirmationDialog } from "./ConfirmationDialog";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

const makeRef = () => React.createRef<HTMLElement>();

describe("ConfirmationDialog", () => {
    test("renders the default title and body when none are provided", () => {
        renderWithProviders(
            <ConfirmationDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        expect(screen.getByRole("dialog", { name: "Are you sure?" })).toBeInTheDocument();
        const heading = screen.getByRole("heading", { level: 2, name: "Are you sure?" });
        expect(heading).toBeInTheDocument();
        expect(heading.querySelector("p")).not.toBeInTheDocument();
        expect(screen.getByText("Are you sure?")).toBeInTheDocument();
        expect(
            screen.getByText("Are you sure you want to perform this action?")
        ).toBeInTheDocument();
        // Default button labels.
        expect(screen.getByRole("button", { name: "No" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Yes" })).toBeInTheDocument();
    });

    test("renders a custom title and multi-line body split on <br />", () => {
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                title="Delete everything?"
                body="Line one<br />Line two"
            />
        );

        expect(screen.getByText("Delete everything?")).toBeInTheDocument();
        expect(screen.getByText("Line one")).toBeInTheDocument();
        expect(screen.getByText("Line two")).toBeInTheDocument();
    });

    test("Enter on the explicit accept button fires onAccept then onClose", async () => {
        const callOrder: string[] = [];
        const onAccept = vi.fn(() => callOrder.push("accept"));
        const onClose = vi.fn(() => callOrder.push("close"));
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onAccept={onAccept}
                acceptText="Confirm"
            />
        );

        const confirm = screen.getByRole("button", { name: "Confirm" });
        expect(confirm.tagName).toBe("BUTTON");
        expect(confirm).toHaveAttribute("type", "button");
        await waitFor(() => expect(screen.getByRole("button", { name: "No" })).toHaveFocus());
        confirm.focus();
        expect(confirm).toHaveFocus();
        await userEvent.keyboard("{Enter}");

        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual(["accept", "close"]);
    });

    test("Space on the explicit decline button fires onDecline then onClose", async () => {
        const callOrder: string[] = [];
        const onDecline = vi.fn(() => callOrder.push("decline"));
        const onClose = vi.fn(() => callOrder.push("close"));
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onDecline={onDecline}
                declineText="Cancel"
            />
        );

        const cancel = screen.getByRole("button", { name: "Cancel" });
        expect(cancel.tagName).toBe("BUTTON");
        expect(cancel).toHaveAttribute("type", "button");
        cancel.focus();
        expect(cancel).toHaveFocus();
        await userEvent.keyboard(" ");

        expect(onDecline).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual(["decline", "close"]);
    });

    test("traps focus on the actions and restores it to the opener after Escape", async () => {
        const Harness = (): React.JSX.Element => {
            const [isOpen, setIsOpen] = React.useState(false);
            const modalRef = React.useRef<HTMLElement>(null);

            return (
                <>
                    <button type="button" onClick={() => setIsOpen(true)}>Open confirmation</button>
                    <ConfirmationDialog
                        isOpen={isOpen}
                        modalRef={modalRef}
                        onClose={() => setIsOpen(false)}
                        declineText="Cancel"
                        acceptText="Confirm"
                    />
                </>
            );
        };
        renderWithProviders(<Harness />);

        const opener = screen.getByRole("button", { name: "Open confirmation" });
        await userEvent.click(opener);
        const cancel = await screen.findByRole("button", { name: "Cancel" });
        const confirm = screen.getByRole("button", { name: "Confirm" });

        await waitFor(() => expect(cancel).toHaveFocus());
        await userEvent.tab();
        expect(confirm).toHaveFocus();
        await userEvent.tab();
        expect(cancel).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
    });

    test("still closes cleanly when no callbacks are supplied", async () => {
        const onClose = vi.fn();
        renderWithProviders(
            <ConfirmationDialog isOpen modalRef={makeRef()} onClose={onClose} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Yes" }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("hides the decline button when declineText is null", () => {
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                declineText={null}
                acceptText="OK"
            />
        );

        expect(screen.queryByRole("button", { name: "No" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument();
    });
});

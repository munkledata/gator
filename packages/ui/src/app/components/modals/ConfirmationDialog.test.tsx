import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";
import { ConfirmationDialog } from "./ConfirmationDialog";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

const makeRef = () => React.createRef<HTMLElement>();

describe("ConfirmationDialog", () => {
    test("renders the default title and body when none are provided", () => {
        renderWithProviders(
            <ConfirmationDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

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

    test("clicking the accept button fires onAccept then onClose", async () => {
        const onAccept = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onAccept={onAccept}
                acceptText="Confirm"
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

        expect(onAccept).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("clicking the decline button fires onDecline then onClose", async () => {
        const onDecline = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ConfirmationDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onDecline={onDecline}
                declineText="Cancel"
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onDecline).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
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

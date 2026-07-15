import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";
import { DynamicDnsDialog } from "./DynamicDnsDialog";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

const makeRef = () => React.createRef<HTMLElement>();

describe("DynamicDnsDialog", () => {
    test("renders the title, example URLs using the given port, and the input", () => {
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={vi.fn()} port={5555} />
        );

        expect(screen.getByText("Set Dynamic DNS / Custom URL")).toBeInTheDocument();
        // The port is interpolated into the example list items.
        expect(
            screen.getByText("https://thequickbrownfox.ddns.net:5555")
        ).toBeInTheDocument();
        expect(screen.getByLabelText("Dynamic DNS / Custom URL")).toBeInTheDocument();
    });

    test("shows an error and does not confirm when the address is empty", async () => {
        const onConfirm = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={onClose} onConfirm={onConfirm} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(screen.getByText("Please enter a Dynamic DNS address!")).toBeInTheDocument();
        expect(onConfirm).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    test("rejects insecure http:// URLs", async () => {
        const onConfirm = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={vi.fn()} onConfirm={onConfirm} />
        );

        await userEvent.type(
            screen.getByLabelText("Dynamic DNS / Custom URL"),
            "http://example.ddns.net:1234"
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(
            screen.getByText("Insecure http:// URLs are not allowed — please use https://")
        ).toBeInTheDocument();
        expect(onConfirm).not.toHaveBeenCalled();
    });

    test("rejects URLs that do not start with a scheme", async () => {
        const onConfirm = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={vi.fn()} onConfirm={onConfirm} />
        );

        await userEvent.type(
            screen.getByLabelText("Dynamic DNS / Custom URL"),
            "example.ddns.net:1234"
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(
            screen.getByText("Please enter a valid URL starting with https://")
        ).toBeInTheDocument();
        expect(onConfirm).not.toHaveBeenCalled();
    });

    test("confirms a valid https:// address (trimmed) and closes", async () => {
        const onConfirm = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={onClose} onConfirm={onConfirm} />
        );

        // Leading/trailing whitespace must be trimmed before confirming.
        await userEvent.type(
            screen.getByLabelText("Dynamic DNS / Custom URL"),
            "  https://example.ddns.net:1234  "
        );
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(onConfirm).toHaveBeenCalledWith("https://example.ddns.net:1234");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("cancel fires onCancel and closes without confirming", async () => {
        const onConfirm = vi.fn();
        const onCancel = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onConfirm={onConfirm}
                onCancel={onCancel}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
    });
});

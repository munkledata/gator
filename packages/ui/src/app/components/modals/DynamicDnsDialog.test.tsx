import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import {
    renderWithProviders,
    screen,
    userEvent,
    cleanup,
    waitFor
} from "../../../test/testUtils";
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
        expect(screen.getByRole("dialog", { name: "Set Dynamic DNS / Custom URL" })).toBeInTheDocument();
        expect(screen.getByLabelText("Dynamic DNS / Custom URL")).toBeInTheDocument();
    });

    test("shows an error and does not confirm when the address is empty", async () => {
        const onConfirm = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <DynamicDnsDialog isOpen modalRef={makeRef()} onClose={onClose} onConfirm={onConfirm} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const input = screen.getByLabelText("Dynamic DNS / Custom URL");
        const error = screen.getByRole("alert");
        expect(error).toHaveTextContent("Please enter a Dynamic DNS address!");
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAccessibleDescription(error.textContent ?? "");
        expect(input).toHaveFocus();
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

    test("traps focus and Escape closes without confirming, then restores the opener", async () => {
        const onConfirm = vi.fn();

        const Harness = (): React.JSX.Element => {
            const [isOpen, setIsOpen] = React.useState(false);
            const modalRef = React.useRef<HTMLElement>(null);

            return (
                <>
                    <button type="button" onClick={() => setIsOpen(true)}>
                        Open Dynamic DNS
                    </button>
                    <DynamicDnsDialog
                        isOpen={isOpen}
                        modalRef={modalRef}
                        onClose={() => setIsOpen(false)}
                        onConfirm={onConfirm}
                    />
                </>
            );
        };
        renderWithProviders(<Harness />);

        const opener = screen.getByRole("button", { name: "Open Dynamic DNS" });
        await userEvent.click(opener);

        const input = await screen.findByLabelText("Dynamic DNS / Custom URL");
        const save = screen.getByRole("button", { name: "Save" });
        await waitFor(() => expect(input).toHaveFocus());

        save.focus();
        await userEvent.tab();
        expect(input).toHaveFocus();

        await userEvent.tab({ shift: true });
        expect(save).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onConfirm).not.toHaveBeenCalled();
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

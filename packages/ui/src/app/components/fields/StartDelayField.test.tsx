import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, fireEvent, cleanup } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { showSuccessToast } from "../../utils/ToastUtils";
import { StartDelayField } from "./StartDelayField";

afterEach(cleanup);
beforeEach(() => {
    vi.mocked(invoke).mockClear();
    vi.mocked(showSuccessToast).mockClear();
});

const withDelay = (start_delay: unknown) => ({ preloadedState: { config: { start_delay } } });

describe("StartDelayField", () => {
    test("renders label, default help text, and the numeric store value", () => {
        renderWithProviders(<StartDelayField />, withDelay("5"));
        expect(screen.getByText("Start Delay (Seconds)")).toBeInTheDocument();
        expect(
            screen.getByText(/Enter the number of seconds to delay the server start/)
        ).toBeInTheDocument();
        expect(screen.getByLabelText("Start Delay (Seconds)")).toHaveValue(5);
    });

    test("renders custom help text", () => {
        renderWithProviders(<StartDelayField helpText="delay help" />, withDelay("5"));
        expect(screen.getByText("delay help")).toBeInTheDocument();
    });

    test.each([
        [true, 1],
        [false, 0]
    ])("coerces a boolean store value (%s) to a number (%s)", (stored, expected) => {
        renderWithProviders(<StartDelayField />, withDelay(stored));
        expect(screen.getByLabelText("Start Delay (Seconds)")).toHaveValue(expected);
    });

    test("rejects a negative delay and does not save", async () => {
        renderWithProviders(<StartDelayField />, withDelay("5"));
        const input = screen.getByLabelText("Start Delay (Seconds)");

        fireEvent.change(input, { target: { value: "-5" } });
        await userEvent.click(screen.getByRole("button", { name: "Save Start Delay" }));

        expect(screen.getByText("Start Delay must be greater than 0")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("rejects an unchanged delay", async () => {
        renderWithProviders(<StartDelayField />, withDelay("5"));
        await userEvent.click(screen.getByRole("button", { name: "Save Start Delay" }));

        expect(
            screen.getByText("You have not changed the Start Delay since your last save!")
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.anything());
    });

    test("saves a valid new delay (as a string) and toasts", async () => {
        renderWithProviders(<StartDelayField />, withDelay("5"));
        const input = screen.getByLabelText("Start Delay (Seconds)");

        fireEvent.change(input, { target: { value: "10" } });
        await userEvent.click(screen.getByRole("button", { name: "Save Start Delay" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { start_delay: "10" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Successfully saved new Start Delay!" })
        );
    });

    test("editing clears an existing validation error", async () => {
        renderWithProviders(<StartDelayField />, withDelay("5"));
        const input = screen.getByLabelText("Start Delay (Seconds)");

        await userEvent.click(screen.getByRole("button", { name: "Save Start Delay" }));
        expect(
            screen.getByText("You have not changed the Start Delay since your last save!")
        ).toBeInTheDocument();

        fireEvent.change(input, { target: { value: "7" } });
        expect(
            screen.queryByText("You have not changed the Start Delay since your last save!")
        ).not.toBeInTheDocument();
    });
});

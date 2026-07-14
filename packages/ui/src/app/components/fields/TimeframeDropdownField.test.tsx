import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

import { TimeframeDropdownField } from "./TimeframeDropdownField";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

// TimeframeDropdownField wraps a Mantine NativeSelect (a real <select>) with four
// timeframe options and calls onChange with the option's numeric day value.
describe("TimeframeDropdownField", () => {
    test("renders all four timeframe options", () => {
        renderWithProviders(<TimeframeDropdownField selectedDays={180} />);

        for (const label of ["All Time", "Past Year", "Past 6 Months", "Past Month"]) {
            expect(screen.getByRole("option", { name: label })).toBeInTheDocument();
        }
    });

    test("reflects selectedDays as the currently selected value", () => {
        renderWithProviders(<TimeframeDropdownField selectedDays={365} />);

        expect(screen.getByRole("combobox")).toHaveValue("365");
    });

    test("calls onChange with the numeric value of the chosen option", async () => {
        const onChange = vi.fn();
        renderWithProviders(<TimeframeDropdownField selectedDays={180} onChange={onChange} />);

        await userEvent.selectOptions(screen.getByRole("combobox"), "365");

        expect(onChange).toHaveBeenCalledWith(365);
        expect(onChange).toHaveBeenCalledTimes(1);
    });
});

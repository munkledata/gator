import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent } from "../../../test/testUtils";
import { TimeframeDropdownField } from "./TimeframeDropdownField";

afterEach(cleanup);

describe("TimeframeDropdownField", () => {
    test("renders every truthful calendar range", () => {
        renderWithProviders(<TimeframeDropdownField selectedRange="30-days" />);

        for (const label of [
            "All Time",
            "Today",
            "Last 7 Calendar Days",
            "Last 30 Calendar Days",
            "Last 180 Calendar Days",
            "Last 365 Calendar Days"
        ]) {
            expect(screen.getByRole("option", { name: label })).toBeInTheDocument();
        }
    });

    test("reflects the selected range", () => {
        renderWithProviders(<TimeframeDropdownField selectedRange="180-days" />);
        expect(screen.getByRole("combobox", { name: "Statistics timeframe" })).toHaveValue("180-days");
    });

    test("returns the validated wire enum value selected by the user", async () => {
        const onChange = vi.fn();
        renderWithProviders(
            <TimeframeDropdownField selectedRange="30-days" onChange={onChange} />
        );

        await userEvent.selectOptions(
            screen.getByRole("combobox", { name: "Statistics timeframe" }),
            "7-days"
        );

        expect(onChange).toHaveBeenCalledOnce();
        expect(onChange).toHaveBeenCalledWith("7-days");
    });
});

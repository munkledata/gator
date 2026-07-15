import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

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
import { LandingPageField } from "./LandingPageField";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

// Electron adds a `.path` to dropped/selected File objects; jsdom does not, so add it.
function htmlFileWithPath(name: string, path: string): File {
    const file = new File(["<html></html>"], name, { type: "text/html" });
    Object.defineProperty(file, "path", { value: path });
    return file;
}

describe("LandingPageField", () => {
    test("shows the empty state when no landing page is configured", () => {
        renderWithProviders(<LandingPageField />);

        expect(screen.getByText("Custom Landing Page")).toBeInTheDocument();
        expect(screen.getByText("Selected: No custom landing page set")).toBeInTheDocument();
    });

    test("shows the stored path when one is configured", () => {
        renderWithProviders(<LandingPageField />, {
            preloadedState: { config: { landing_page_path: "/tmp/page.html" } }
        });

        expect(screen.getByText("Selected: /tmp/page.html")).toBeInTheDocument();
    });

    test("selecting a file saves its path and shows a success toast", async () => {
        renderWithProviders(<LandingPageField />);

        const input = screen.getByTestId("Click to select an HTML file") as HTMLInputElement;
        await userEvent.upload(input, htmlFileWithPath("page.html", "/tmp/page.html"));

        expect(invoke).toHaveBeenCalledWith("set-config", { landing_page_path: "/tmp/page.html" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Successfully saved landing page!" })
        );
    });

    test("clicking Unset clears the landing page and shows a success toast", async () => {
        renderWithProviders(<LandingPageField />, {
            preloadedState: { config: { landing_page_path: "/tmp/page.html" } }
        });

        await userEvent.click(screen.getByRole("button", { name: "Unset" }));

        expect(invoke).toHaveBeenCalledWith("set-config", { landing_page_path: "" });
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Successfully unset landing page!" })
        );
    });
});

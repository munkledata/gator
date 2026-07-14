import { describe, test, expect, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../test/testUtils";

import { DropZone } from "./DropZone";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

// DropZone shows `loadedText` only once content is loaded AND the user is not mid-drag;
// in every other state (idle, dragging, or dragging-while-loaded) it shows `text`.
describe("DropZone", () => {
    test("shows the default text when nothing is loaded and not dragging", () => {
        renderWithProviders(<DropZone text="Drop a file here" />);

        expect(screen.getByText("Drop a file here")).toBeInTheDocument();
    });

    test("shows loadedText once loaded and not dragging", () => {
        renderWithProviders(
            <DropZone text="Drop a file here" isLoaded loadedText="config.json loaded" />
        );

        expect(screen.getByText("config.json loaded")).toBeInTheDocument();
        expect(screen.queryByText("Drop a file here")).not.toBeInTheDocument();
    });

    test("shows the drop prompt (not loadedText) while dragging, even when loaded", () => {
        renderWithProviders(
            <DropZone text="Drop a file here" isLoaded isDragging loadedText="config.json loaded" />
        );

        expect(screen.getByText("Drop a file here")).toBeInTheDocument();
        expect(screen.queryByText("config.json loaded")).not.toBeInTheDocument();
    });
});

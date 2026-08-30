import { describe, test, expect, afterEach, vi } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../test/testUtils";

import { DropZone } from "./DropZone";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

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

    test.each([
        { reducedMotion: false, expectedTransitions: 3 },
        { reducedMotion: true, expectedTransitions: 0 }
    ])(
        "uses $expectedTransitions transitions when reduced motion is $reducedMotion",
        ({ reducedMotion, expectedTransitions }) => {
            vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
                matches: reducedMotion && query === "(prefers-reduced-motion: reduce)",
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn()
            }));

            renderWithProviders(<DropZone text="Drop a file here" isDragging />);

            const prompt = screen.getByText("Drop a file here");
            const row = prompt.parentElement;
            const iconContainer = row?.firstElementChild as HTMLElement | null;
            const dropZone = row?.parentElement?.parentElement as HTMLElement | null;

            expect(row).not.toBeNull();
            expect(iconContainer).not.toBeNull();
            expect(dropZone).not.toBeNull();

            const transitionCount = [dropZone, iconContainer, prompt]
                .filter((element): element is HTMLElement => element !== null)
                .filter((element) => element.style.transition !== "")
                .length;

            expect(transitionCount).toBe(expectedTransitions);
        }
    );
});

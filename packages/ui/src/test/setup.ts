// Vitest setup file (see vite.config.ts `test.setupFiles`). Runs once before the
// test suite in the jsdom environment.

// Adds custom matchers like `toBeInTheDocument()` to Vitest's `expect`.
import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";
import { vi } from "vitest";

// Testing Library's findBy*/waitFor helpers default to a 1000ms internal wait. Under load
// (e.g. the bbd suite running concurrently) a single React re-render can take longer than a
// wall-clock second, so a perfectly correct query spuriously "times out". Raise the ceiling
// so a slow machine no longer masquerades as a missing element. Kept well under vite.config's
// 20s testTimeout so a truly stuck wait still fails the test rather than hanging it.
configure({ asyncUtilTimeout: 5000 });

// Mantine 7 reads `window.matchMedia` (e.g. color-scheme / responsive hooks),
// observes elements with `ResizeObserver`, and calls `scrollIntoView` on some
// components. jsdom implements none of these, so stub them or components crash.

if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: (query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(), // deprecated but some libs still call it
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn()
        })
    });
}

class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
}

// jsdom has no ResizeObserver; install the stub globally.
window.ResizeObserver = window.ResizeObserver ?? (ResizeObserverStub as unknown as typeof ResizeObserver);
globalThis.ResizeObserver = globalThis.ResizeObserver ?? (ResizeObserverStub as unknown as typeof ResizeObserver);

// jsdom does not lay out elements, so scrollIntoView is undefined.
if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = vi.fn();
}

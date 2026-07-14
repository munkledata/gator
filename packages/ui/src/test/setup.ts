// Vitest setup file (see vite.config.ts `test.setupFiles`). Runs once before the
// test suite in the jsdom environment.

// Adds custom matchers like `toBeInTheDocument()` to Vitest's `expect`.
import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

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

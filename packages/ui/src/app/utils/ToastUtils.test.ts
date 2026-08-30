import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

import { notifications } from "@mantine/notifications";
import { showSuccessToast, showErrorToast, showToast } from "./ToastUtils";

const mockShow = vi.mocked(notifications.show);

beforeEach(() => {
    vi.clearAllMocks();
    // Repeating randomness reproduces the old duplicate-id bug; IDs must no longer depend on it.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("showToast", () => {
    it("applies defaults: global id, info/blue, 3000ms autoClose, closable, and a numeric suffix", () => {
        showToast({ description: "hello" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({
                id: expect.stringMatching(/^global-\d+$/),
                title: undefined,
                message: "hello",
                color: "blue",
                autoClose: 3000,
                withCloseButton: true,
                closeButtonProps: { "aria-label": "Dismiss notification" },
                styles: {
                    description: { color: "var(--mantine-color-dark-1)" }
                },
                onClose: undefined
            })
        );
    });

    it("honors an explicit id, warning status (yellow), duration, and non-closable", () => {
        showToast({ id: "cfg", description: "d", status: "warning", duration: 1000, isClosable: false });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({
                id: expect.stringMatching(/^cfg-\d+$/),
                message: "d",
                color: "yellow",
                autoClose: 1000,
                withCloseButton: false
            })
        );
    });

    it("passes onCloseComplete through as the onClose handler", () => {
        const onCloseComplete = vi.fn();
        showToast({ description: "d", onCloseComplete });
        expect(mockShow.mock.calls[0][0].onClose).toBe(onCloseComplete);
    });

    it("includes a numeric suffix in the id", () => {
        showToast({ id: "abc", description: "d" });
        expect(mockShow.mock.calls[0][0].id).toMatch(/^abc-\d+$/);
    });

    it("assigns distinct ids to consecutive toasts with the same prefix", () => {
        showToast({ id: "repeat", description: "first" });
        showToast({ id: "repeat", description: "second" });

        const firstId = mockShow.mock.calls[0][0].id;
        const secondId = mockShow.mock.calls[1][0].id;
        expect(firstId).toMatch(/^repeat-\d+$/);
        expect(secondId).toMatch(/^repeat-\d+$/);
        expect(secondId).not.toBe(firstId);
        expect(Math.random).not.toHaveBeenCalled();
    });
});

describe("showSuccessToast", () => {
    it("uses a Success title and green color", () => {
        showSuccessToast({ id: "s", description: "ok" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({ id: expect.stringMatching(/^s-\d+$/), title: "Success", message: "ok", color: "green" })
        );
    });
});

describe("showErrorToast", () => {
    it("uses an Error title and red color", () => {
        showErrorToast({ id: "e", description: "bad" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({ id: expect.stringMatching(/^e-\d+$/), title: "Error", message: "bad", color: "red" })
        );
    });
});

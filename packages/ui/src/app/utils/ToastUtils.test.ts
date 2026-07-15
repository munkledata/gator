import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

import { notifications } from "@mantine/notifications";
import { showSuccessToast, showErrorToast, showToast } from "./ToastUtils";

const mockShow = vi.mocked(notifications.show);

beforeEach(() => {
    vi.clearAllMocks();
    // getRandomInt(10000) = floor(Math.random() * 10000). Pin it so the id suffix is deterministic.
    vi.spyOn(Math, "random").mockReturnValue(0.5); // -> 5000
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("showToast", () => {
    it("applies defaults: global id, info/blue, 3000ms autoClose, closable, and the random suffix", () => {
        showToast({ description: "hello" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({
                id: "global-5000",
                title: undefined,
                message: "hello",
                color: "blue",
                autoClose: 3000,
                withCloseButton: true,
                onClose: undefined
            })
        );
    });

    it("honors an explicit id, warning status (yellow), duration, and non-closable", () => {
        showToast({ id: "cfg", description: "d", status: "warning", duration: 1000, isClosable: false });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({
                id: "cfg-5000",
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

    it("includes the getRandomInt suffix in the id", () => {
        showToast({ id: "abc", description: "d" });
        expect(mockShow.mock.calls[0][0].id).toBe("abc-5000");
    });
});

describe("showSuccessToast", () => {
    it("uses a Success title and green color", () => {
        showSuccessToast({ id: "s", description: "ok" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({ id: "s-5000", title: "Success", message: "ok", color: "green" })
        );
    });
});

describe("showErrorToast", () => {
    it("uses an Error title and red color", () => {
        showErrorToast({ id: "e", description: "bad" });
        expect(mockShow).toHaveBeenCalledWith(
            expect.objectContaining({ id: "e-5000", title: "Error", message: "bad", color: "red" })
        );
    });
});

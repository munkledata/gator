import { describe, it, expect, vi, afterEach } from "vitest";

const toastMocks = vi.hoisted(() => ({
    success: vi.fn(),
    error: vi.fn()
}));

vi.mock("./ToastUtils", () => ({
    showSuccessToast: toastMocks.success,
    showErrorToast: toastMocks.error
}));

import {
    CLIPBOARD_WRITE_TIMEOUT_MS,
    readFile,
    getRandomInt,
    buildQrData,
    copyToClipboard,
    webhookEventValueToLabel
} from "./GenericUtils";

describe("copyToClipboard", () => {
    afterEach(() => {
        toastMocks.success.mockReset();
        toastMocks.error.mockReset();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("writes the requested text and preserves the existing success toast", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });

        await expect(copyToClipboard("copied text")).resolves.toBeUndefined();

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText).toHaveBeenCalledWith("copied text");
        expect(toastMocks.success).toHaveBeenCalledOnce();
        expect(toastMocks.success).toHaveBeenCalledWith({ description: "Copied to clipboard!" });
        expect(toastMocks.error).not.toHaveBeenCalled();
    });

    it("handles a rejected clipboard write with one fixed error toast and a resolved promise", async () => {
        const dataCanary = "PRIVATE_CLIPBOARD_DATA_CANARY_7c51";
        const rejectionCanary = "/Users/private/Library/PRIVATE_CLIPBOARD_ERROR_CANARY_3d84";
        const writeText = vi.fn().mockRejectedValue(new Error(rejectionCanary));
        vi.stubGlobal("navigator", { clipboard: { writeText } });

        await expect(copyToClipboard(dataCanary)).resolves.toBeUndefined();

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText).toHaveBeenCalledWith(dataCanary);
        expect(toastMocks.success).not.toHaveBeenCalled();
        expect(toastMocks.error).toHaveBeenCalledOnce();
        expect(toastMocks.error).toHaveBeenCalledWith({ description: "Failed to copy to clipboard." });
        const publicToast = JSON.stringify(toastMocks.error.mock.calls);
        expect(publicToast).not.toContain(dataCanary);
        expect(publicToast).not.toContain(rejectionCanary);
    });

    it("handles an unavailable clipboard with the same fixed error toast", async () => {
        vi.stubGlobal("navigator", {});

        await expect(copyToClipboard("unavailable clipboard data")).resolves.toBeUndefined();

        expect(toastMocks.success).not.toHaveBeenCalled();
        expect(toastMocks.error).toHaveBeenCalledOnce();
        expect(toastMocks.error).toHaveBeenCalledWith({ description: "Failed to copy to clipboard." });
    });

    it("ends the visible wait while keeping a late clipboard rejection observed and silent", async () => {
        vi.useFakeTimers();
        const dataCanary = "PRIVATE_LATE_CLIPBOARD_DATA_CANARY_ae42";
        const rejectionCanary = "PRIVATE_LATE_CLIPBOARD_ERROR_CANARY_1d75";
        let rejectWrite!: (reason?: unknown) => void;
        const writeText = vi.fn(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectWrite = reject;
                })
        );
        vi.stubGlobal("navigator", { clipboard: { writeText } });

        const result = copyToClipboard(dataCanary);
        let visibleWaitSettled = false;
        void result.then(() => {
            visibleWaitSettled = true;
        });

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText).toHaveBeenCalledWith(dataCanary);
        await vi.advanceTimersByTimeAsync(CLIPBOARD_WRITE_TIMEOUT_MS - 1);
        expect(visibleWaitSettled).toBe(false);
        expect(toastMocks.success).not.toHaveBeenCalled();
        expect(toastMocks.error).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toBeUndefined();
        expect(toastMocks.success).not.toHaveBeenCalled();
        expect(toastMocks.error).toHaveBeenCalledOnce();
        expect(toastMocks.error).toHaveBeenCalledWith({
            description: "The browser did not confirm the clipboard copy."
        });

        rejectWrite(new Error(rejectionCanary));
        await Promise.resolve();
        await Promise.resolve();

        expect(writeText).toHaveBeenCalledOnce();
        expect(toastMocks.success).not.toHaveBeenCalled();
        expect(toastMocks.error).toHaveBeenCalledOnce();
        const publicToast = JSON.stringify(toastMocks.error.mock.calls);
        expect(publicToast).not.toContain(dataCanary);
        expect(publicToast).not.toContain(rejectionCanary);
    });
});

describe("readFile", () => {
    it("reads a text Blob back as its string contents (success path)", async () => {
        const blob = new Blob(["hello world"], { type: "text/plain" });
        await expect(readFile(blob)).resolves.toBe("hello world");
    });

    it("reads a File back as its string contents", async () => {
        const file = new File(["line1\nline2"], "note.txt", { type: "text/plain" });
        await expect(readFile(file)).resolves.toBe("line1\nline2");
    });

    it("resolves empty string for an empty Blob", async () => {
        await expect(readFile(new Blob([]))).resolves.toBe("");
    });

    // NOTE: readFile's onerror/onabort rejection paths are not exercised here.
    // jsdom's FileReader.readAsText succeeds for any Blob/File we can construct in
    // the test environment, so there is no supported way to force reader.error or an
    // abort through this seam. Covered: the onload success path (above).
});

describe("getRandomInt", () => {
    it("returns values within [min, max) across many iterations", () => {
        for (let i = 0; i < 1000; i++) {
            const v = getRandomInt(10, 5);
            expect(v).toBeGreaterThanOrEqual(5);
            expect(v).toBeLessThan(10);
        }
    });

    it("defaults min to 0 when omitted", () => {
        for (let i = 0; i < 1000; i++) {
            const v = getRandomInt(3);
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThan(3);
        }
    });

    it("uses the exact lower bound when Math.random returns 0", () => {
        const spy = vi.spyOn(Math, "random").mockReturnValue(0);
        expect(getRandomInt(10, 5)).toBe(5);
        spy.mockRestore();
    });

    it("always returns an integer", () => {
        const spy = vi.spyOn(Math, "random").mockReturnValue(0.5);
        // floor(0.5 * (10 - 5)) + 5 = 7
        expect(getRandomInt(10, 5)).toBe(7);
        spy.mockRestore();
        for (let i = 0; i < 1000; i++) {
            expect(Number.isInteger(getRandomInt(10, 5))).toBe(true);
        }
    });
});

describe("buildQrData", () => {
    it("serializes [password, address] as a JSON array string", () => {
        expect(buildQrData("pw", "1.2.3.4")).toBe('["pw","1.2.3.4"]');
    });

    it("uses an empty string when address is null", () => {
        expect(buildQrData("pw", null as unknown as string)).toBe('["pw",""]');
    });
});

describe("webhookEventValueToLabel", () => {
    it("maps a known event value to its label", () => {
        expect(webhookEventValueToLabel("*")).toBe("All Events");
        expect(webhookEventValueToLabel("new-message")).toBe("New Messages");
    });

    it("shows a value the menu does not offer by name, marked as never sent to webhooks", () => {
        expect(webhookEventValueToLabel("no-such-event")).toBe("no-such-event (never sent to webhooks)");
    });
});

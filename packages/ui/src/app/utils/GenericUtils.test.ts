import { describe, it, expect, vi, afterEach } from "vitest";
import {
    testJson,
    waitMs,
    readFile,
    getRandomInt,
    hasKey,
    buildQrData,
    webhookEventValueToLabel,
    convertMultiSelectValues,
    parseWebhookEvents
} from "./GenericUtils";

describe("testJson", () => {
    it("parses a valid JSON object string into an object", () => {
        expect(testJson('{"a":1,"b":"two"}')).toEqual({ a: 1, b: "two" });
    });

    it("parses a JSON array string", () => {
        expect(testJson("[1,2,3]")).toEqual([1, 2, 3]);
    });

    it("returns null for an invalid JSON string", () => {
        expect(testJson("{not valid")).toBeNull();
    });

    it("returns null for an empty string", () => {
        expect(testJson("")).toBeNull();
    });
});

describe("waitMs", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("resolves only after the given number of ms has elapsed", async () => {
        vi.useFakeTimers();
        let resolved = false;
        const p = waitMs(1000).then(() => {
            resolved = true;
        });

        // Not enough time has passed yet.
        await vi.advanceTimersByTimeAsync(999);
        expect(resolved).toBe(false);

        // Cross the threshold.
        await vi.advanceTimersByTimeAsync(1);
        await p;
        expect(resolved).toBe(true);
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

describe("hasKey", () => {
    it("returns true when the object has the key as an own enumerable key", () => {
        expect(hasKey({ a: 1, b: 2 }, "a")).toBe(true);
    });

    it("returns true even when the value is undefined but the key exists", () => {
        expect(hasKey({ a: undefined }, "a")).toBe(true);
    });

    it("returns false when the key is absent", () => {
        expect(hasKey({ a: 1 }, "z")).toBe(false);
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

    it("returns 'Unknown' for an unrecognized value", () => {
        expect(webhookEventValueToLabel("no-such-event")).toBe("Unknown");
    });
});

describe("parseWebhookEvents", () => {
    it("returns a string[] as-is (the backend shape)", () => {
        expect(parseWebhookEvents(["new-message", "*"])).toEqual(["new-message", "*"]);
    });

    it("parses the legacy JSON-string shape", () => {
        expect(parseWebhookEvents(JSON.stringify(["read"]))).toEqual(["read"]);
    });

    it("never throws on junk — returns []", () => {
        expect(parseWebhookEvents("not json")).toEqual([]);
        expect(parseWebhookEvents(undefined)).toEqual([]);
        expect(parseWebhookEvents(null)).toEqual([]);
        expect(parseWebhookEvents(42)).toEqual([]);
        expect(parseWebhookEvents([1, "ok", null])).toEqual(["ok"]);
    });
});

describe("convertMultiSelectValues", () => {
    it("maps each value to a {value,label} pair", () => {
        expect(convertMultiSelectValues(["*", "new-message"])).toEqual([
            { value: "*", label: "All Events" },
            { value: "new-message", label: "New Messages" }
        ]);
    });

    it("labels unknown values as 'Unknown'", () => {
        expect(convertMultiSelectValues(["nope"])).toEqual([{ value: "nope", label: "Unknown" }]);
    });

    it("returns an empty array for empty input", () => {
        expect(convertMultiSelectValues([])).toEqual([]);
    });
});

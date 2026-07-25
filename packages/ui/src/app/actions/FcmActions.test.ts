import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("lib/apiClient", () => ({ invoke: vi.fn(), onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn(), showErrorToast: vi.fn() }));

import { invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../utils/ToastUtils";
import { saveFcmServiceAccount, clearFcmConfiguration } from "./FcmActions";

const mockInvoke = vi.mocked(invoke);
const mockSuccess = vi.mocked(showSuccessToast);
const mockError = vi.mocked(showErrorToast);

beforeEach(() => {
    vi.clearAllMocks();
});

describe("saveFcmServiceAccount", () => {
    const json = { project_id: "p", client_email: "e", private_key: "k" };

    it("posts the JSON, shows a success toast, and returns true when the server reports success", async () => {
        mockInvoke.mockResolvedValue({ success: true });
        const result = await saveFcmServiceAccount(json);
        expect(mockInvoke).toHaveBeenCalledWith("set-fcm-server", json);
        expect(mockSuccess).toHaveBeenCalledWith({
            id: "fcm",
            description: "Firebase service account saved — push notifications are enabled!"
        });
        expect(result).toBe(true);
    });

    it("shows the server's message and returns false when success is false", async () => {
        mockInvoke.mockResolvedValue({ success: false, message: "bad key" });
        const result = await saveFcmServiceAccount(json);
        expect(mockError).toHaveBeenCalledWith({ id: "fcm", description: "bad key" });
        expect(result).toBe(false);
    });

    it("falls back to a default message when the response has no success/message", async () => {
        mockInvoke.mockResolvedValue(null);
        const result = await saveFcmServiceAccount(json);
        expect(mockError).toHaveBeenCalledWith({ id: "fcm", description: "Failed to save the service account" });
        expect(result).toBe(false);
    });

    it("catches thrown errors, shows an error toast, and returns false", async () => {
        mockInvoke.mockRejectedValue(new Error("boom"));
        const result = await saveFcmServiceAccount(json);
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to save service account! Error: boom"
        });
        expect(result).toBe(false);
    });

    it("falls back to String(ex) when a message-less value is thrown", async () => {
        mockInvoke.mockRejectedValue("raw string failure");
        const result = await saveFcmServiceAccount(json);
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to save service account! Error: raw string failure"
        });
        expect(result).toBe(false);
    });
});

describe("clearFcmConfiguration", () => {
    it("invokes clear-fcm, shows a success toast, and returns true", async () => {
        mockInvoke.mockResolvedValue(undefined);
        const result = await clearFcmConfiguration();
        expect(mockInvoke).toHaveBeenCalledWith("clear-fcm");
        expect(mockSuccess).toHaveBeenCalledWith({ id: "fcm", description: "Cleared Firebase configuration." });
        expect(result).toBe(true);
    });

    it("catches thrown errors, shows an error toast, and returns false", async () => {
        mockInvoke.mockRejectedValue(new Error("nope"));
        const result = await clearFcmConfiguration();
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to clear configuration! Error: nope"
        });
        expect(result).toBe(false);
    });

    it("falls back to String(ex) when a message-less value is thrown", async () => {
        mockInvoke.mockRejectedValue("raw string failure");
        const result = await clearFcmConfiguration();
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to clear configuration! Error: raw string failure"
        });
        expect(result).toBe(false);
    });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

const { setFcmServiceAccountMock, clearFcmServiceAccountMock } = vi.hoisted(() => ({
    setFcmServiceAccountMock: vi.fn(),
    clearFcmServiceAccountMock: vi.fn()
}));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        setFcmServiceAccount: setFcmServiceAccountMock,
        clearFcmServiceAccount: clearFcmServiceAccountMock
    }
}));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn(), showErrorToast: vi.fn() }));

import { ApiError } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../utils/ToastUtils";
import { saveFcmServiceAccount, clearFcmConfiguration } from "./FcmActions";

const mockSuccess = vi.mocked(showSuccessToast);
const mockError = vi.mocked(showErrorToast);

beforeEach(() => {
    vi.clearAllMocks();
});

describe("saveFcmServiceAccount", () => {
    const input = { projectId: "p", clientEmail: "e", privateKey: "k" };

    it("posts the canonical service-account input", async () => {
        setFcmServiceAccountMock.mockResolvedValue({
            success: true,
            projectId: "p",
            clientEmail: "e"
        });
        const result = await saveFcmServiceAccount(input);
        expect(setFcmServiceAccountMock).toHaveBeenCalledWith(input);
        expect(mockSuccess).toHaveBeenCalledWith({
            id: "fcm",
            description: "Firebase service account saved — push notifications are enabled!"
        });
        expect(result).toBe(true);
    });

    it("preserves a daemon-vetted API error and returns false", async () => {
        setFcmServiceAccountMock.mockRejectedValue(new ApiError("The service account was rejected.", 400));
        const result = await saveFcmServiceAccount(input);
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "The service account was rejected."
        });
        expect(result).toBe(false);
    });

    it.each([
        new Error("private key path /Users/example/service-account.json"),
        "raw string failure"
    ])("replaces an untrusted thrown value with fixed save guidance", async thrown => {
        setFcmServiceAccountMock.mockRejectedValue(thrown);
        const result = await saveFcmServiceAccount(input);
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to save the service account. Try again."
        });
        expect(mockError).toHaveBeenCalledTimes(1);
        expect(result).toBe(false);
    });
});

describe("clearFcmConfiguration", () => {
    it("uses the typed clear route, shows a success toast, and returns true", async () => {
        clearFcmServiceAccountMock.mockResolvedValue({ success: true });
        const result = await clearFcmConfiguration();
        expect(clearFcmServiceAccountMock).toHaveBeenCalledWith();
        expect(mockSuccess).toHaveBeenCalledWith({ id: "fcm", description: "Cleared Firebase configuration." });
        expect(result).toBe(true);
    });

    it("preserves a daemon-vetted clear error and returns false", async () => {
        clearFcmServiceAccountMock.mockRejectedValue(new ApiError("The saved configuration could not be cleared.", 503));
        const result = await clearFcmConfiguration();
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "The saved configuration could not be cleared."
        });
        expect(result).toBe(false);
    });

    it.each([
        new Error("private config path /Users/example/config.db"),
        "raw string failure"
    ])("replaces an untrusted thrown value with fixed clear guidance", async thrown => {
        clearFcmServiceAccountMock.mockRejectedValue(thrown);
        const result = await clearFcmConfiguration();
        expect(mockError).toHaveBeenCalledWith({
            id: "fcm",
            description: "Failed to clear Firebase configuration. Try again."
        });
        expect(mockError).toHaveBeenCalledTimes(1);
        expect(result).toBe(false);
    });
});

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DeviceCredentialSummary, IssueDeviceCredentialResult } from "@bluebubbles/admin-contract";

const mocks = vi.hoisted(() => ({ get: vi.fn(), issue: vi.fn(), revoke: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock("../utils/IpcUtils", () => ({
    getDeviceCredentials: mocks.get,
    issueDeviceCredential: mocks.issue,
    revokeDeviceCredential: mocks.revoke
}));
vi.mock("../utils/ToastUtils", () => ({ showErrorToast: mocks.error, showSuccessToast: mocks.success }));
vi.mock("../utils/GenericUtils", () => ({ copyToClipboard: vi.fn() }));
import { DeviceCredentialsPanel } from "./DeviceCredentialsPanel";

const credential: DeviceCredentialSummary = {
    id: "00000000-0000-4000-8000-000000000001",
    deviceId: "00000000-0000-4000-8000-000000000002",
    name: "Phone",
    scopes: ["messages:read"],
    createdAt: 1,
    lastUsedAt: null,
    revokedAt: null
};
const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};
const renderPanel = () =>
    render(
        <MantineProvider>
            <DeviceCredentialsPanel />
        </MantineProvider>
    );
beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockResolvedValue([credential]);
    mocks.revoke.mockResolvedValue({ revoked: true, deviceId: credential.deviceId, deviceRemoved: true });
});
afterEach(() => {
    const dismiss = screen.queryByRole("button", { name: "Dismiss" });
    if (dismiss) fireEvent.click(dismiss);
    cleanup();
});

describe("paired-client credential inventory", () => {
    test("distinguishes loading and initial failure from a confirmed empty inventory, and retries", async () => {
        const inventory = deferred<DeviceCredentialSummary[]>();
        mocks.get.mockReturnValueOnce(inventory.promise).mockResolvedValueOnce([]);
        renderPanel();
        expect(screen.getByRole("status")).toHaveTextContent("Loading paired-client credentials");
        expect(screen.queryByText(/You have not created/)).not.toBeInTheDocument();
        await act(async () => inventory.reject(new Error("503 PRIVATE_RESPONSE_CANARY")));
        expect(screen.getByRole("alert")).toHaveTextContent("The inventory is unavailable.");
        expect(screen.queryByText(/You have not created/)).not.toBeInTheDocument();
        expect(screen.queryByText(/PRIVATE_RESPONSE_CANARY/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Retry loading credentials" }));
        expect(await screen.findByText("You have not created any paired-client credentials yet.")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("preserves confirmed revocation if the follow-up inventory fails and an older read arrives", async () => {
        const old = deferred<DeviceCredentialSummary[]>();
        mocks.get
            .mockResolvedValueOnce([credential])
            .mockReturnValueOnce(old.promise)
            .mockRejectedValueOnce(new Error("503"));
        renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        await screen.findByText("Revoked");
        expect(screen.getByRole("alert")).toHaveTextContent("Showing the last known inventory.");
        await act(async () => old.resolve([credential]));
        expect(screen.getByText("Revoked")).toBeInTheDocument();
        expect(screen.queryByText("Active")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Revoke" })).toBeDisabled();
    });

    test("rejects a delayed older list after a successful post-revocation refresh", async () => {
        const old = deferred<DeviceCredentialSummary[]>();
        mocks.get
            .mockResolvedValueOnce([credential])
            .mockReturnValueOnce(old.promise)
            .mockResolvedValueOnce([{ ...credential, revokedAt: 2 }]);
        renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        await screen.findByText("Revoked");
        await act(async () => old.resolve([credential]));
        expect(screen.queryByText("Active")).not.toBeInTheDocument();
    });

    test("an older failure cannot replace a newer successful inventory with an error", async () => {
        const old = deferred<DeviceCredentialSummary[]>();
        mocks.get.mockReturnValueOnce(old.promise).mockResolvedValueOnce([credential]);
        renderPanel();
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        await screen.findByText("Active");
        await act(async () => old.reject(new Error("old failed request")));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText("Active")).toBeInTheDocument();
    });

    test("a rejected revocation leaves the credential active and reports a safe failure", async () => {
        mocks.revoke.mockRejectedValue(new Error("PRIVATE_RESPONSE_CANARY"));
        renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        await waitFor(() =>
            expect(mocks.error).toHaveBeenCalledWith({
                id: "device-credentials",
                description: "Failed to revoke the paired-client credential."
            })
        );
        expect(screen.getByText("Active")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Revoke" })).toBeEnabled();
    });

    test("retains one issued token and pending issuance across navigation without a second issuance", async () => {
        const issuance = deferred<IssueDeviceCredentialResult>();
        mocks.issue.mockReturnValueOnce(issuance.promise);
        const first = renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Create Credential" }));
        first.unmount();
        const next = renderPanel();
        expect(screen.getByRole("button", { name: "Create Credential" })).toBeDisabled();
        const token = "one-time-fixture-token";
        await act(async () => issuance.resolve({ credential, token }));
        expect(screen.getByText(token)).toBeInTheDocument();
        next.unmount();
        renderPanel();
        expect(screen.getByText(token)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Create Credential" })).toBeDisabled();
        expect(mocks.issue).toHaveBeenCalledTimes(1);
    });

    test("a revoke settling across navigation refreshes the current inventory and keeps its confirmation", async () => {
        const revocation = deferred<{ revoked: true; deviceId: string; deviceRemoved: boolean }>();
        const remountRead = deferred<DeviceCredentialSummary[]>();
        mocks.revoke.mockReturnValueOnce(revocation.promise);
        mocks.get
            .mockResolvedValueOnce([credential])
            .mockReturnValueOnce(remountRead.promise)
            .mockResolvedValueOnce([{ ...credential, revokedAt: 2 }]);
        const first = renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        first.unmount();
        renderPanel();
        expect(screen.getByRole("button", { name: "Create Credential" })).toBeDisabled();
        await act(async () =>
            revocation.resolve({ revoked: true, deviceId: credential.deviceId, deviceRemoved: true })
        );
        expect(await screen.findByText("Revoked")).toBeInTheDocument();
        await act(async () => remountRead.resolve([credential]));
        expect(screen.queryByText("Active")).not.toBeInTheDocument();
        expect(screen.queryByText(/Loading paired-client/)).not.toBeInTheDocument();
        expect(mocks.revoke).toHaveBeenCalledTimes(1);
    });

    test("retains a revocation confirmed after navigation even when both inventory reads fail", async () => {
        const revocation = deferred<{ revoked: true; deviceId: string; deviceRemoved: boolean }>();
        mocks.revoke.mockReturnValueOnce(revocation.promise);
        mocks.get.mockResolvedValueOnce([credential]).mockRejectedValue(new Error("unavailable"));
        const first = renderPanel();
        await screen.findByText("Active");
        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        first.unmount();
        renderPanel();
        await screen.findByRole("alert");
        await act(async () =>
            revocation.resolve({ revoked: true, deviceId: credential.deviceId, deviceRemoved: true })
        );
        expect(screen.getByText("Revoked")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Revoke" })).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent("Showing the last known inventory.");
    });

    test("creation invalidates a prior inventory and preserves issued metadata on refresh failure", async () => {
        const old = deferred<DeviceCredentialSummary[]>();
        mocks.get.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("503"));
        mocks.issue.mockResolvedValueOnce({ credential, token: "created-fixture-token" });
        renderPanel();
        fireEvent.click(screen.getByRole("button", { name: "Create Credential" }));
        await screen.findByText("created-fixture-token");
        await act(async () => old.resolve([]));
        expect(screen.getByText("Active")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent("Showing the last known inventory.");
        expect(screen.queryByText(/You have not created/)).not.toBeInTheDocument();
    });
});

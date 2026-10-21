import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { MESSAGE_BACKUP_FAILURE_MESSAGE, SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { act, fireEvent, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

// Shared invoke stub; per-channel behavior tweaked via these mutables.
let statusResult: any = { running: false, testing: false, runId: null, nextDueAt: null, runs: [] };
let statusShouldThrow = false;
let statusPromise: Promise<any> | null = null;
let statusPromiseQueue: Promise<any>[] = [];
let runNowResult: any = { started: true, alreadyRunning: false };
let runNowRejection: unknown = null;
let runNowPromise: Promise<any> | null = null;
let testConnectionResult: any = { ok: true, root: "/Volumes/backups" };
let testConnectionRejection: unknown = null;
let testConnectionPromise: Promise<any> | null = null;
let pickedFolder: string | null = "/Volumes/Backups";
let pickFolderPromise: Promise<string | null> | null = null;
let confirmedBackupConfig: Record<string, unknown> = {};

const backupRun = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "run-history",
    trigger: "manual",
    status: "success",
    startedAt: 1_700_000_000_000,
    ...overrides
});

const runningEvent = (runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    state: "running",
    runId,
    trigger: "manual",
    phase: "attachments",
    ...overrides
});

const successEvent = (runId: string): Record<string, unknown> => ({
    state: "success",
    runId,
    trigger: "manual",
    finishedAt: 1_700_000_001_000,
    snapshotName: "snapshot-run",
    snapshotBytes: 0,
    chatsExported: 0,
    chatsSkipped: 0,
    attachmentsCopied: 0,
    attachmentsMissing: 0,
    bytesCopied: 0
});

const failedEvent = (runId: string): Record<string, unknown> => ({
    state: "failed",
    runId,
    trigger: "manual",
    error: MESSAGE_BACKUP_FAILURE_MESSAGE
});

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

vi.mock("lib/apiClient", () => ({
    ApiError: class ApiError extends Error {
        constructor(
            message: string,
            readonly status: number,
            readonly type?: string
        ) {
            super(message);
            this.name = "ApiError";
        }
    },
    invoke: vi.fn((channel: string) => {
        if (channel === "message-backup-status") return Promise.resolve(statusResult);
        if (channel === "message-backup-run-now") {
            return runNowRejection !== null ? Promise.reject(runNowRejection) : Promise.resolve(runNowResult);
        }
        if (channel === "message-backup-test-connection") {
            return testConnectionRejection !== null
                ? Promise.reject(testConnectionRejection)
                : Promise.resolve({ ok: true, root: "/Volumes/backups" });
        }
        if (channel === "pick-folder") return pickFolderPromise ?? Promise.resolve(pickedFolder);
        return Promise.resolve(undefined);
    }),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {
        request: vi.fn((_method: string, path: string, body?: Record<string, unknown>) => {
            if (path === "/api/v1/admin/config") {
                const canonical: Record<string, unknown> = {};
                const aliases = {
                    message_backup_enabled: "messageBackupEnabled",
                    message_backup_destination_type: "messageBackupDestinationType",
                    message_backup_folder_path: "messageBackupFolderPath",
                    message_backup_smb_url: "messageBackupSmbUrl",
                    message_backup_smb_username: "messageBackupSmbUsername",
                    message_backup_interval: "messageBackupInterval",
                    message_backup_retain_snapshots: "messageBackupRetainSnapshots"
                } as const;
                for (const [legacy, current] of Object.entries(aliases)) {
                    if (body && Object.hasOwn(body, legacy)) canonical[current] = body[legacy];
                }
                // The canonical route deliberately omits messageBackupSmbPassword.
                const keepsSmbMode =
                    body !== undefined &&
                    ["message_backup_smb_url", "message_backup_smb_username", "message_backup_smb_password"].some(key =>
                        Object.hasOwn(body, key)
                    );
                if (keepsSmbMode && canonical.messageBackupDestinationType === undefined) {
                    canonical.messageBackupDestinationType = "smb";
                }
                confirmedBackupConfig = {
                    ...confirmedBackupConfig,
                    ...canonical
                };
                return Promise.resolve({
                    ...SANITIZED_CONFIG_FIXTURE,
                    messageBackupEnabled: true,
                    ...confirmedBackupConfig
                });
            }
            if (path === "/api/v1/message-backup/status") {
                if (statusPromiseQueue.length > 0) return statusPromiseQueue.shift()!;
                if (statusPromise) return statusPromise;
                return statusShouldThrow
                    ? Promise.reject(new Error("status unavailable"))
                    : Promise.resolve(statusResult);
            }
            if (path === "/api/v1/message-backup/run") {
                if (runNowPromise) return runNowPromise;
                if (runNowRejection !== null) return Promise.reject(runNowRejection);
                if (runNowResult.started === true) {
                    statusResult = { ...statusResult, running: true, runId: runNowResult.runId ?? "run-ui" };
                } else if (runNowResult.busy === "connection-test") {
                    statusResult = { ...statusResult, testing: true };
                } else if (runNowResult.alreadyRunning || runNowResult.busy === "backup") {
                    statusResult = { ...statusResult, running: true, runId: runNowResult.runId ?? "run-existing" };
                }
                return Promise.resolve(runNowResult);
            }
            if (path === "/api/v1/message-backup/test-connection") {
                if (testConnectionPromise) return testConnectionPromise;
                return testConnectionRejection !== null
                    ? Promise.reject(testConnectionRejection)
                    : Promise.resolve(testConnectionResult);
            }
            return Promise.reject(new Error(`unexpected API path: ${path}`));
        })
    }
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ApiError, apiClient, invoke, onEvent } from "lib/apiClient";
import { adminContractClient } from "lib/adminContractClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { MessageBackupField } from "./MessageBackupField";

const runMessageBackupNowSpy = vi.spyOn(adminContractClient, "runMessageBackupNow");
const getMessageBackupStatusSpy = vi.spyOn(adminContractClient, "getMessageBackupStatus");
const testMessageBackupConnectionSpy = vi.spyOn(adminContractClient, "testMessageBackupConnection");

const RETAIN_ERROR = "Enter a whole number of 1 or more. The saved value was kept.";
const ACTION_PENDING_NOTICE =
    "Still waiting for this request. If Gator asked you to confirm it, answer that dialog. " +
    "Test connection and Back up now stay unavailable until the request finishes.";
const TEST_CONNECTION_ERROR = "The destination test did not succeed. Check the destination settings and try again.";
const START_BACKUP_ERROR = "Could not start the backup. Check the destination settings and try again.";
const LAST_BACKUP_ERROR =
    "Last backup failed. Check the destination settings and that Gator has Full Disk Access, then try again.";

/** The body of every config write, in order. */
const configWritePatches = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config")
        .map(([, , patch]) => patch);

afterEach(() => {
    vi.useRealTimers();
    cleanup();
});
beforeEach(() => {
    vi.clearAllMocks();
    statusResult = { running: false, testing: false, runId: null, nextDueAt: null, runs: [] };
    statusShouldThrow = false;
    statusPromise = null;
    statusPromiseQueue = [];
    runNowResult = { started: true, alreadyRunning: false };
    runNowRejection = null;
    runNowPromise = null;
    testConnectionResult = { ok: true, root: "/Volumes/backups" };
    testConnectionRejection = null;
    testConnectionPromise = null;
    pickedFolder = "/Volumes/Backups";
    pickFolderPromise = null;
    confirmedBackupConfig = {};
});

const enabledState = { config: { message_backup_enabled: true } } as const;
const enabledSmbState = {
    config: { message_backup_enabled: true, message_backup_destination_type: "smb" }
} as const;

describe("MessageBackupField", () => {
    test("collapsed when disabled; enabling saves the config flag", async () => {
        renderWithProviders(<MessageBackupField />);

        expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
        const enabledSwitch = screen.getByRole("switch", { name: /back up messages/i });
        expect(enabledSwitch).toHaveAccessibleDescription(/Each run saves a dated copy/i);
        await userEvent.click(enabledSwitch);
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            message_backup_enabled: true
        });
    });

    test("folder mode: Browse… saves the picked folder", async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(screen.getByRole("radio", { name: "Local folder" })).toBeInTheDocument();
        expect(screen.getByRole("radio", { name: "Windows share (SMB)" })).toBeInTheDocument();
        expect(screen.getByLabelText("Backup folder")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Browse…" }));

        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
                message_backup_folder_path: "/Volumes/Backups"
            })
        );
    });

    test("two quick Browse clicks open one folder picker", async () => {
        const picker = deferred<string | null>();
        pickFolderPromise = picker.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        const browse = screen.getByRole("button", { name: "Browse…" });
        await userEvent.click(browse);
        await userEvent.click(browse);
        expect(invoke).toHaveBeenCalledExactlyOnceWith("pick-folder");

        await act(async () => {
            picker.resolve("/Volumes/Backups");
        });
        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
                message_backup_folder_path: "/Volumes/Backups"
            })
        );
        expect(configWritePatches()).toEqual([{ message_backup_folder_path: "/Volumes/Backups" }]);
    });

    test("smb mode: address/username save on blur; password saves only when typed", async () => {
        const { store } = renderWithProviders(<MessageBackupField />, { preloadedState: enabledSmbState });

        expect(screen.getByRole("radiogroup", { name: "Backup destination type" })).toBeInTheDocument();
        const addr = screen.getByLabelText("Share address");
        expect(screen.getByLabelText("Username")).toBeInTheDocument();
        await userEvent.type(addr, " smb://nas/backups ");
        await userEvent.tab();
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            message_backup_smb_url: "smb://nas/backups"
        });

        const password = screen.getByLabelText("Password");
        const passwordHelp = screen.getByText(
            /password is encrypted before storage; only its encryption key is kept in the macOS Keychain/i
        );
        expect(password).toHaveAttribute("aria-describedby", passwordHelp.id);
        // Blur with an empty password → the saved one is kept (no config-route call).
        await userEvent.click(password);
        await userEvent.tab();
        expect(apiClient.request).not.toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            expect.objectContaining({ message_backup_smb_password: "" })
        );

        await userEvent.type(password, "hunter2");
        await userEvent.tab();
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            message_backup_smb_password: "hunter2"
        });
        expect(store.getState().config.message_backup_smb_url).toBe("smb://nas/backups");
        expect(addr).toHaveValue("smb://nas/backups");
    });

    test("leaving unchanged SMB fields saves nothing", async () => {
        renderWithProviders(<MessageBackupField />, {
            preloadedState: {
                config: {
                    message_backup_enabled: true,
                    message_backup_destination_type: "smb",
                    message_backup_smb_url: "smb://nas/backups",
                    message_backup_smb_username: "backup-user"
                }
            }
        });

        await userEvent.click(screen.getByLabelText("Share address"));
        await userEvent.tab();
        expect(screen.getByLabelText("Username")).toHaveFocus();
        await userEvent.tab();

        expect(configWritePatches()).toEqual([]);
    });

    test("interval select persists the chosen schedule", async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        const retainInput = screen.getByRole("spinbutton", { name: "Keep last (snapshots)" });
        expect(retainInput).toHaveAccessibleDescription(/Only database snapshots are pruned/i);
        expect(retainInput).toHaveAttribute("min", "1");
        expect(retainInput).toHaveAttribute("step", "1");
        const intervalSelect = screen.getByRole("combobox", { name: "Back up every" });
        expect(intervalSelect.tagName).toBe("SELECT");
        await userEvent.selectOptions(intervalSelect, "weekly");

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            message_backup_interval: "weekly"
        });

        intervalSelect.append(new Option("Unsupported", "unsupported"));
        await userEvent.selectOptions(intervalSelect, "unsupported");
        expect(apiClient.request).not.toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
            message_backup_interval: "unsupported"
        });

        fireEvent.change(retainInput, { target: { value: "12" } });
        fireEvent.blur(retainInput);
        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", {
                message_backup_retain_snapshots: 12
            })
        );
        await waitFor(() => expect(retainInput).toHaveValue(12));

        // Values below 1 and non-whole values are refused, never clamped: no write, saved value back.
        vi.mocked(apiClient.request).mockClear();
        for (const value of ["-1", "0", "1.5"]) {
            fireEvent.change(retainInput, { target: { value } });
            fireEvent.blur(retainInput);
            expect(retainInput).toHaveValue(12);
            expect(screen.getByText(RETAIN_ERROR)).toHaveAttribute("role", "alert");
            expect(retainInput).toHaveAccessibleDescription(/The saved value was kept\./);
        }
        expect(configWritePatches()).toEqual([]);
    });

    test("Keep last saves exactly the typed value once, when the box is left", async () => {
        renderWithProviders(<MessageBackupField />, {
            preloadedState: { config: { message_backup_enabled: true, message_backup_retain_snapshots: 30 } }
        });
        const retainInput = screen.getByRole("spinbutton", { name: "Keep last (snapshots)" });
        expect(retainInput).toHaveValue(30);

        await userEvent.type(retainInput, "{Backspace}{Backspace}");
        expect(retainInput).toHaveValue(null);
        await userEvent.type(retainInput, "14");
        expect(retainInput).toHaveValue(14);
        expect(configWritePatches()).toEqual([]);

        await userEvent.tab();
        await waitFor(() => expect(configWritePatches()).toEqual([{ message_backup_retain_snapshots: 14 }]));
        expect(retainInput).toHaveValue(14);
    });

    test.each(["", "0"])("leaving Keep last as %j saves nothing and keeps the saved value", async typed => {
        renderWithProviders(<MessageBackupField />, {
            preloadedState: { config: { message_backup_enabled: true, message_backup_retain_snapshots: 30 } }
        });
        const retainInput = screen.getByRole("spinbutton", { name: "Keep last (snapshots)" });

        await userEvent.clear(retainInput);
        if (typed !== "") await userEvent.type(retainInput, typed);
        await userEvent.tab();

        expect(retainInput).toHaveValue(30);
        expect(screen.getByText(RETAIN_ERROR)).toHaveAttribute("role", "alert");
        expect(configWritePatches()).toEqual([]);
    });

    test("Backup folder saves the typed path once, when the box is left", async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        const folder = screen.getByRole("textbox", { name: "Backup folder" });

        await userEvent.type(folder, "/Volumes/B");
        expect(folder).toHaveValue("/Volumes/B");
        expect(configWritePatches()).toEqual([]);
        // An unsaved draft blocks the destination actions until it is saved.
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();

        await userEvent.tab();
        await waitFor(() => expect(configWritePatches()).toEqual([{ message_backup_folder_path: "/Volumes/B" }]));

        // Enter also commits the draft.
        await userEvent.type(folder, "ackups{Enter}");
        expect(folder).not.toHaveFocus();
        await waitFor(() =>
            expect(configWritePatches()).toEqual([
                { message_backup_folder_path: "/Volumes/B" },
                { message_backup_folder_path: "/Volumes/Backups" }
            ])
        );
        await waitFor(() => expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled());
    });

    test("marks the status region busy while the initial status request is pending", async () => {
        let finishStatus!: (result: typeof statusResult) => void;
        statusPromise = new Promise(resolve => {
            finishStatus = resolve;
        });
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        expect(statusRegion).toHaveAttribute("aria-busy", "true");
        expect(screen.getByText("Checking backup status…")).toBeInTheDocument();

        finishStatus(statusResult);

        await waitFor(() => expect(statusRegion).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
    });

    test("a hung initial status read stays physically single-flight and coalesces recovery", async () => {
        vi.useFakeTimers();
        const initialStatus = deferred<any>();
        statusPromise = initialStatus.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        expect(statusRegion).toHaveAttribute("aria-busy", "true");
        expect(screen.getByText("Checking backup status…")).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Unable to load backup status. Gator will try again when the current request finishes…"
        );
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByText("Checking backup status…")).not.toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(16_000);
        });
        expect(apiClient.request).toHaveBeenCalledTimes(1);

        statusPromise = null;
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: []
        };
        await act(async () => {
            initialStatus.resolve(statusResult);
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(apiClient.request).toHaveBeenCalledTimes(2);
    });

    test("clears a hung initial-status watchdog on unmount and ignores its late settlement", async () => {
        vi.useFakeTimers();
        const initialStatus = deferred<any>();
        statusPromise = initialStatus.promise;
        const { unmount } = renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(screen.getByRole("region", { name: "Message backup status" })).toHaveAttribute("aria-busy", "true");
        expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2); // includes the watchdog + poll interval

        unmount();
        expect(vi.getTimerCount()).toBe(0);

        statusPromise = null;
        await act(async () => {
            initialStatus.resolve({
                running: true,
                testing: false,
                runId: "LATE_UNMOUNTED_STATUS_CANARY",
                nextDueAt: null,
                runs: []
            });
            await vi.advanceTimersByTimeAsync(20_000);
        });

        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(1);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(document.body).not.toHaveTextContent("LATE_UNMOUNTED_STATUS_CANARY");
    });

    test("a hung background read preserves truth and a late failure releases one queued recovery", async () => {
        vi.useFakeTimers();
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [
                backupRun({
                    finishedAt: 1700000001000,
                    chatsExported: 2,
                    attachmentsCopied: 3,
                    bytesCopied: 1024
                })
            ]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText(/Last backup:.*2 conversation\(s\), 3 attachment\(s\)/)).toBeInTheDocument();

        const backgroundStatus = deferred<any>();
        statusPromise = backgroundStatus.promise;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
            await vi.advanceTimersByTimeAsync(4000);
        });

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Unable to load backup status. Gator will try again when the current request finishes…"
        );
        expect(screen.getByText(/Last backup:.*2 conversation\(s\), 3 attachment\(s\)/)).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(11_000);
        });
        expect(apiClient.request).toHaveBeenCalledTimes(2);

        statusPromise = null;
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: []
        };
        await act(async () => {
            backgroundStatus.reject(new Error("LATE_STATUS_FAILURE_CANARY /Users/private/backup"));
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("LATE_STATUS_FAILURE_CANARY");
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
        expect(apiClient.request).toHaveBeenCalledTimes(3);
    });

    test("a status response started before a socket event cannot overwrite that newer live state", async () => {
        const staleStatus = deferred<any>();
        statusPromise = staleStatus.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;

        act(() => statusHandler(runningEvent("socket-run", { copied: 1, total: 3 })));
        expect(screen.getByText(/Backing up… copying attachments \(1 of 3\)/)).toBeInTheDocument();

        statusPromise = null;
        statusResult = {
            running: true,
            testing: false,
            runId: "socket-run",
            nextDueAt: null,
            runs: []
        };
        await act(async () => {
            staleStatus.resolve({
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: []
            });
            await staleStatus.promise;
        });

        expect(screen.getByText(/Backing up… copying attachments \(1 of 3\)/)).toBeInTheDocument();
        expect(apiClient.request).toHaveBeenCalledTimes(2); // stale snapshot discarded + one fresh GET
    });

    test("Back up now starts a run and shows progress state", async () => {
        runNowResult = { started: true, alreadyRunning: false, runId: "run-ui" };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(expect.objectContaining({ description: "Backup started" }))
        );
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/message-backup/run");
        expect(runMessageBackupNowSpy).toHaveBeenCalledExactlyOnceWith();
        expect(invoke).not.toHaveBeenCalledWith("message-backup-run-now");
        expect(await screen.findByText(/Backing up…/)).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Message backup status" })).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    });

    test("a non-started response cannot show a success toast", async () => {
        runNowResult = { started: false, alreadyRunning: false };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "The backup did not start" })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
    });

    test("a malformed resolved run response fails closed without changing activity", async () => {
        const rawDetail = "BACKUP_RUN_RESPONSE_CANARY /Users/alice/Library/Messages/chat.db";
        runNowResult = { started: "yes", alreadyRunning: false, runId: rawDetail };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: "Could not start the backup. Check the destination settings and try again."
                })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain(rawDetail);
        expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled();
    });

    test.each([
        { started: true, alreadyRunning: false, busy: "connection-test" },
        { started: false, alreadyRunning: true, busy: "connection-test" }
    ])("a contradictory resolved run response fails closed: %o", async result => {
        const pendingRun = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));
        await act(async () => {
            pendingRun.resolve(result);
            await pendingRun.promise;
        });

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: "Could not start the backup. Check the destination settings and try again."
                })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…|Testing backup destination…/)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled();
    });

    test("disables Back up now while the start request is pending", async () => {
        let resolveRun!: (result: { started: boolean; alreadyRunning: boolean }) => void;
        runNowPromise = new Promise(resolve => {
            resolveRun = resolve;
        });
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        const button = screen.getByRole("button", { name: "Back up now" });

        await userEvent.click(button);
        expect(button).toBeDisabled();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        await userEvent.click(button);
        expect(apiClient.request).toHaveBeenCalledTimes(2); // initial status GET + one run POST

        resolveRun({ started: true, alreadyRunning: false });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalled());
    });

    test("disables both actions while a connection test request is pending", async () => {
        let resolveTest!: (result: { ok: true; root: string }) => void;
        testConnectionPromise = new Promise(resolve => {
            resolveTest = resolve;
        });
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        const testButton = screen.getByRole("button", { name: "Test connection" });
        const backupButton = screen.getByRole("button", { name: "Back up now" });
        const statusRegion = screen.getByRole("region", { name: "Message backup status" });

        await userEvent.click(testButton);
        expect(testButton).toBeDisabled();
        expect(backupButton).toBeDisabled();
        expect(statusRegion).toHaveAttribute("aria-busy", "true");
        await userEvent.click(backupButton);
        expect(apiClient.request).not.toHaveBeenCalledWith("POST", "/api/v1/message-backup/run");

        resolveTest({ ok: true, root: "/Volumes/backups" });
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalled());
        await waitFor(() => expect(statusRegion).toHaveAttribute("aria-busy", "false"));
    });

    test("bounds a hung run visibly, rejects repeats, reports a late rejection, and permits a retry", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        const backupButton = screen.getByRole("button", { name: "Back up now" });
        const testButton = screen.getByRole("button", { name: "Test connection" });
        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        act(() => {
            // React has not rendered the disabled state between these clicks. The shared ref,
            // rather than rendered state, must synchronously reject the second action.
            fireEvent.click(backupButton);
            fireEvent.click(testButton);
        });
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toEqual([
            ["POST", "/api/v1/message-backup/run"]
        ]);
        expect(backupButton).toBeDisabled();
        expect(testButton).toBeDisabled();
        expect(statusRegion).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });

        expect(screen.getByRole("alert")).toHaveTextContent(ACTION_PENDING_NOTICE);
        expect(backupButton).toBeDisabled();
        expect(testButton).toBeDisabled();
        expect(statusRegion).toHaveAttribute("aria-busy", "false");

        fireEvent.click(testButton);
        fireEvent.click(backupButton);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toEqual([
            ["POST", "/api/v1/message-backup/run"]
        ]);

        const lateDetail = "LATE_RUN_REJECTION_CANARY /Users/private smb://user:password@nas/share";
        runNowPromise = null;
        await act(async () => {
            pendingRun.reject(new Error(lateDetail));
            await vi.advanceTimersByTimeAsync(0);
        });

        // A late failure is still reported, with fixed text only.
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ description: START_BACKUP_ERROR })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(document.body).not.toHaveTextContent(lateDetail);
        expect(
            JSON.stringify([...vi.mocked(showSuccessToast).mock.calls, ...vi.mocked(showErrorToast).mock.calls])
        ).not.toContain(lateDetail);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(3); // initial status + timeout check + late-settlement reconciliation

        await act(async () => {
            fireEvent.click(backupButton);
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(
            vi
                .mocked(apiClient.request)
                .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/message-backup/run")
        ).toHaveLength(2);
        expect(showSuccessToast).toHaveBeenCalledWith(expect.objectContaining({ description: "Backup started" }));
    });

    test("bounds a hung connection test visibly and still shows its late result", async () => {
        vi.useFakeTimers();
        const pendingTest = deferred<{ ok: true; root: string }>();
        testConnectionPromise = pendingTest.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        const testButton = screen.getByRole("button", { name: "Test connection" });
        const backupButton = screen.getByRole("button", { name: "Back up now" });
        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        fireEvent.click(testButton);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });

        expect(screen.getByRole("alert")).toHaveTextContent(ACTION_PENDING_NOTICE);
        expect(testButton).toBeDisabled();
        expect(backupButton).toBeDisabled();
        expect(statusRegion).toHaveAttribute("aria-busy", "false");

        fireEvent.click(backupButton);
        fireEvent.click(testButton);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toEqual([
            ["POST", "/api/v1/message-backup/test-connection"]
        ]);

        // For example, the owner took more than 4 s to answer the confirmation dialog.
        testConnectionPromise = null;
        await act(async () => {
            pendingTest.resolve({ ok: true, root: "/Volumes/late-backups" });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ description: "Destination is writable (/Volumes/late-backups)" })
        );
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(3); // initial status + timeout check + late-settlement reconciliation
    });

    test("a connection test that fails after the 4 s notice still shows the fixed failure text", async () => {
        vi.useFakeTimers();
        const pendingTest = deferred<{ ok: true; root: string }>();
        testConnectionPromise = pendingTest.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(screen.getByRole("alert")).toHaveTextContent(ACTION_PENDING_NOTICE);

        const lateDetail = "LATE_TEST_REJECTION_CANARY smb://user:password@nas/private";
        testConnectionPromise = null;
        await act(async () => {
            pendingTest.reject(new Error(lateDetail));
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ description: TEST_CONNECTION_ERROR })
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(lateDetail);
        expect(document.body).not.toHaveTextContent(lateDetail);
    });

    test("a late run rejection stays quiet when newer status truth already arrived", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        // From the status read at the 4 s notice on, the server reports a run that is already going.
        statusResult = { running: true, testing: false, runId: "scheduled-run", nextDueAt: null, runs: [] };
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();

        runNowPromise = null;
        await act(async () => {
            pendingRun.reject(new Error("LATE_SUPERSEDED_RUN_CANARY"));
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(showErrorToast).not.toHaveBeenCalled();
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();
    });

    test.each([
        { state: enabledState, sentence: "No backup folder is configured." },
        { state: enabledSmbState, sentence: "No SMB share address is configured." }
    ])("an unconfigured destination shows our own sentence: $sentence", async ({ state, sentence }) => {
        testConnectionRejection = new ApiError("PRIVATE_CANARY", 400, "message_backup_destination_not_configured");
        renderWithProviders(<MessageBackupField />, { preloadedState: state });

        await userEvent.click(screen.getByRole("button", { name: "Test connection" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: sentence }))
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain("PRIVATE_CANARY");
        expect(document.body).not.toHaveTextContent("PRIVATE_CANARY");
    });

    test.each([
        {
            label: "started backup",
            result: { started: true, alreadyRunning: false, runId: "late-run" },
            visible: /Backing up…/
        },
        {
            label: "busy connection test",
            result: { started: false, alreadyRunning: false, busy: "connection-test" },
            visible: /Testing backup destination…/
        }
    ])("applies late structured $label truth directly after the visible deadline", async ({ result, visible }) => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        const hungReconciliation = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        statusPromise = hungReconciliation.promise;
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(screen.getByRole("alert")).toHaveTextContent(ACTION_PENDING_NOTICE);

        runNowPromise = null;
        await act(async () => {
            pendingRun.resolve(result);
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText(visible)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeDisabled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(2); // initial snapshot + deliberately hung timeout reconciliation
    });

    test("a pending run quarantines old events and replays only its matching run", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        const hungReconciliation = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        statusPromise = hungReconciliation.promise;
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() => {
            statusHandler(runningEvent("run-A", { copied: 9, total: 9 }));
            statusHandler(failedEvent("run-A"));
            statusHandler({
                state: "failed",
                trigger: "manual",
                error: MESSAGE_BACKUP_FAILURE_MESSAGE
            });
            statusHandler(runningEvent("run-B", { copied: 2, total: 3 }));
        });
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();

        runNowPromise = null;
        await act(async () => {
            pendingRun.resolve({ started: true, alreadyRunning: false, runId: "run-B" });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByText(/Backing up… copying attachments \(2 of 3\)/)).toBeInTheDocument();
        expect(screen.queryByText(/Backing up… mounting/)).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledWith(expect.objectContaining({ description: "Backup started" }));
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(2); // initial status + deliberately hung terminal reconciliation
    });

    test("status-confirmed completion cannot be resurrected by its delayed start response", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        const finalReconciliation = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        statusPromiseQueue = [
            Promise.resolve({
                running: true,
                testing: false,
                runId: "run-B",
                nextDueAt: null,
                runs: []
            }),
            Promise.resolve({
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: []
            }),
            finalReconciliation.promise
        ];
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        await act(async () => {
            // The terminal is quarantined. Its reconcile may identify B, but must not replay it.
            statusHandler(successEvent("run-B"));
            await Promise.resolve();
        });
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();

        await act(async () => {
            // A second terminal queues the authoritative idle snapshot after running B.
            statusHandler(successEvent("run-B"));
            await Promise.resolve();
        });
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();

        runNowPromise = null;
        await act(async () => {
            pendingRun.resolve({ started: true, alreadyRunning: false, runId: "run-B" });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(4); // initial + running B + idle completion + hung final reconcile
    });

    test("a very late B response cannot resurrect B after status advanced through C and idle", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        const finalReconciliation = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        statusPromiseQueue = [
            Promise.resolve({
                running: true,
                testing: false,
                runId: "run-B",
                nextDueAt: null,
                runs: []
            }),
            Promise.resolve({
                running: true,
                testing: false,
                runId: "run-C",
                nextDueAt: null,
                runs: []
            }),
            Promise.resolve({
                running: false,
                testing: true,
                runId: null,
                nextDueAt: null,
                runs: []
            }),
            Promise.resolve({
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: []
            }),
            finalReconciliation.promise
        ];
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;

        for (const terminalRunId of ["run-B", "run-C", "run-C", "run-B"]) {
            await act(async () => {
                statusHandler(successEvent(terminalRunId));
                await vi.advanceTimersByTimeAsync(0);
            });
        }
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(screen.getByRole("alert")).toHaveTextContent(ACTION_PENDING_NOTICE);
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toEqual([
            ["POST", "/api/v1/message-backup/run"]
        ]);

        runNowPromise = null;
        await act(async () => {
            pendingRun.resolve({ started: true, alreadyRunning: false, runId: "run-B" });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(6); // initial + B + C + testing + idle + hung final reconcile
    });

    test.each([
        // Status reads: the first one, the read after the finish event, and one hung later read.
        { label: "before the 4 s notice", socketEvents: true, waitBeforeReplyMs: 0, startedToasts: 1, statusReads: 3 },
        {
            label: "after the 4 s notice",
            socketEvents: true,
            waitBeforeReplyMs: 4000,
            startedToasts: 0,
            statusReads: 3
        },
        // Status reads: the first one, the read at the 4 s notice, the 5 s poll, and one hung later read.
        { label: "status reads only", socketEvents: false, waitBeforeReplyMs: 0, startedToasts: 0, statusReads: 4 }
    ])(
        "a start reply that arrives after its run already finished cannot bring it back ($label)",
        async ({ socketEvents, waitBeforeReplyMs, startedToasts, statusReads }) => {
            vi.useFakeTimers();
            const pendingRun = deferred<any>();
            const hungLaterRead = deferred<any>();
            runNowPromise = pendingRun.promise;
            renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(0);
            });

            fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
            const runBFailed = {
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: [
                    backupRun({
                        id: "run-B",
                        status: "failed",
                        error: MESSAGE_BACKUP_FAILURE_MESSAGE,
                        finishedAt: 1_700_000_001_000
                    })
                ]
            };
            if (socketEvents) {
                const [, statusHandler] = vi
                    .mocked(onEvent)
                    .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
                // bbd's real order for one run: its 'mounting' event, then its single finish event. This
                // run fails at once, as it does when no destination is set.
                statusResult = runBFailed;
                await act(async () => {
                    statusHandler(runningEvent("run-B", { phase: "mounting" }));
                    statusHandler(failedEvent("run-B"));
                    await vi.advanceTimersByTimeAsync(0);
                });
            } else {
                // No socket events (for example, while the page reconnects): the status read at the 4 s
                // notice sees run B running, and the 5 s poll sees it finished.
                statusPromiseQueue = [
                    Promise.resolve({ running: true, testing: false, runId: "run-B", nextDueAt: null, runs: [] }),
                    Promise.resolve(runBFailed)
                ];
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(4000);
                });
                expect(screen.getByText("Backing up… working")).toBeInTheDocument();
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(1000);
                });
            }
            expect(screen.getByText(LAST_BACKUP_ERROR)).toBeInTheDocument();

            // Every later status read hangs, so anything the reply brought back would stay on screen.
            statusPromise = hungLaterRead.promise;
            await act(async () => {
                await vi.advanceTimersByTimeAsync(waitBeforeReplyMs);
            });
            runNowPromise = null;
            await act(async () => {
                pendingRun.resolve({ started: true, alreadyRunning: false, runId: "run-B" });
                await vi.advanceTimersByTimeAsync(0);
            });

            expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
            expect(screen.getByText(LAST_BACKUP_ERROR)).toBeInTheDocument();
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
            expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled();
            expect(showSuccessToast).toHaveBeenCalledTimes(startedToasts);
            expect(showErrorToast).not.toHaveBeenCalled();
            expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(
                statusReads
            );
        }
    );

    test("clears the action watchdog and ignores late settlement after unmount", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        runNowPromise = pendingRun.promise;
        const { unmount } = renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);

        const timerCountBeforeUnmount = vi.getTimerCount();
        unmount();
        expect(vi.getTimerCount()).toBeLessThan(timerCountBeforeUnmount);

        const lateDetail = "UNMOUNTED_RUN_CANARY /Users/private/backup";
        runNowPromise = null;
        await act(async () => {
            pendingRun.reject(new Error(lateDetail));
            await vi.advanceTimersByTimeAsync(4000);
        });

        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(lateDetail);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(1);
    });

    test("server-reported connection testing disables both actions", async () => {
        statusResult = { running: false, testing: true, runId: null, nextDueAt: null, runs: [] };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByText("Testing backup destination…")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeDisabled();
        expect(screen.getByRole("region", { name: "Message backup status" })).toHaveAttribute("aria-busy", "false");
    });

    test.each([
        {
            result: { started: false, alreadyRunning: true, busy: "backup", runId: "existing-run" },
            toast: "A backup is already running",
            status: /Backing up…/
        },
        {
            result: { started: false, alreadyRunning: false, busy: "backup", runId: "busy-only-run" },
            toast: "A backup is already running",
            status: /Backing up…/
        },
        {
            result: { started: false, alreadyRunning: false, busy: "connection-test" },
            toast: "A connection test is already running",
            status: /Testing backup destination…/
        }
    ])("reconciles an admitted $result.busy outcome with authoritative status", async ({ result, toast, status }) => {
        vi.useFakeTimers();
        runNowResult = result;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();

        const staleStatus = deferred<any>();
        const freshStatus = deferred<any>();
        statusPromiseQueue = [staleStatus.promise, freshStatus.promise];
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(showErrorToast).toHaveBeenCalledWith(expect.objectContaining({ description: toast }));
        expect(screen.getByText(status)).toBeInTheDocument();
        const testButton = screen.getByRole("button", { name: "Test connection" });
        const backupButton = screen.getByRole("button", { name: "Back up now" });
        expect(testButton).toBeDisabled();
        expect(backupButton).toBeDisabled();
        expect(screen.getByRole("region", { name: "Message backup status" })).toHaveAttribute("aria-busy", "false");

        await act(async () => {
            staleStatus.resolve({
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: [
                    backupRun({
                        startedAt: 1,
                        finishedAt: 2,
                        chatsExported: 999
                    })
                ]
            });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByText(status)).toBeInTheDocument();
        fireEvent.click(testButton);
        fireEvent.click(backupButton);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(3); // initial + stale discarded + exactly one fresh hung GET
        expect(document.body).not.toHaveTextContent("999 conversation(s)");
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("run admission fences a pre-click status GET before the run response settles", async () => {
        vi.useFakeTimers();
        const pendingRun = deferred<any>();
        runNowPromise = pendingRun.promise;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        const staleStatus = deferred<any>();
        const freshStatus = deferred<any>();
        statusPromiseQueue = [staleStatus.promise, freshStatus.promise];
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });

        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        expect(screen.getByRole("button", { name: "Back up now" })).toBeDisabled();

        await act(async () => {
            staleStatus.resolve({
                running: true,
                testing: false,
                runId: "old-run-A",
                nextDueAt: null,
                runs: [
                    backupRun({
                        startedAt: 1,
                        finishedAt: 2,
                        chatsExported: 999
                    })
                ]
            });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByText(/Backing up… working/)).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("999 conversation(s)");

        runNowPromise = null;
        await act(async () => {
            pendingRun.resolve({ started: true, alreadyRunning: false, runId: "new-run-B" });
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByText(/Backing up… mounting/)).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("999 conversation(s)");
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(3); // initial + stale discarded + exactly one fresh hung GET
        expect(showSuccessToast).toHaveBeenCalledWith(expect.objectContaining({ description: "Backup started" }));
    });

    test.each([
        {
            label: "started run B",
            result: { started: true, alreadyRunning: false, runId: "run-B" },
            visible: /Backing up… mounting/
        },
        {
            label: "busy connection test",
            result: { started: false, alreadyRunning: false, busy: "connection-test" },
            visible: /Testing backup destination…/
        }
    ])("a pre-existing terminal run cannot block structured $label truth", async ({ result, visible }) => {
        vi.useFakeTimers();
        statusResult = {
            running: true,
            testing: false,
            runId: "old-run-A",
            nextDueAt: null,
            runs: []
        };
        runNowResult = result;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        const hungTerminalReconciliation = deferred<any>();
        statusPromise = hungTerminalReconciliation.promise;
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() => statusHandler(successEvent("old-run-A")));
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByText(visible)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Back up now" })).toBeDisabled();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(2); // initial snapshot + deliberately hung terminal reconciliation
    });

    test("keeps confirmed run B when delayed or uncorrelated terminal events arrive", async () => {
        statusResult = {
            running: true,
            testing: false,
            runId: "run-B",
            nextDueAt: null,
            runs: []
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        expect(await screen.findByText("Backing up… working")).toBeInTheDocument();
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() => statusHandler(successEvent("run-A")));
        act(() =>
            statusHandler({
                state: "running",
                trigger: "manual",
                phase: "attachments",
                copied: 9,
                total: 9
            })
        );
        act(() =>
            statusHandler({
                state: "failed",
                trigger: "manual",
                error: MESSAGE_BACKUP_FAILURE_MESSAGE
            })
        );

        expect(screen.getByText("Backing up… working")).toBeInTheDocument();
        expect(apiClient.request).toHaveBeenCalledTimes(1);

        act(() => statusHandler(runningEvent("run-B", { copied: 2, total: 4 })));

        expect(screen.getByText("Backing up… copying attachments (2 of 4)")).toBeInTheDocument();
        const progress = screen.getByRole("progressbar", { name: "Message backup attachment progress" });
        expect(progress).toHaveAttribute("aria-valuenow", "50");
        expect(statusRegion).toHaveAttribute("aria-busy", "false");

        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [
                backupRun({
                    finishedAt: 1700000001000
                })
            ]
        };
        await act(async () => {
            statusHandler(successEvent("run-B"));
            await Promise.resolve();
        });
        expect(await screen.findByText(/Last backup:/)).toBeInTheDocument();
        const getCountAfterMatchedTerminal = vi
            .mocked(apiClient.request)
            .mock.calls.filter(([method]) => method === "GET").length;

        act(() => {
            statusHandler(failedEvent("run-A"));
            statusHandler({
                state: "failed",
                trigger: "manual",
                error: MESSAGE_BACKUP_FAILURE_MESSAGE
            });
        });
        expect(screen.getByText(/Last backup:/)).toBeInTheDocument();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(
            getCountAfterMatchedTerminal
        );
    });

    test("a legacy running snapshot without an ID cannot erase a known run owner", async () => {
        vi.useFakeTimers();
        statusResult = {
            running: true,
            testing: false,
            runId: "run-B",
            nextDueAt: null,
            runs: []
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();

        statusResult = {
            running: true,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: []
        };
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });

        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() => statusHandler(runningEvent("run-A", { copied: 9, total: 9 })));
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();
        expect(screen.queryByText(/9 of 9/)).not.toBeInTheDocument();

        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [
                backupRun({
                    finishedAt: 1700000001000
                })
            ]
        };
        await act(async () => {
            statusHandler(successEvent("run-B"));
            await Promise.resolve();
        });

        expect(screen.getByText(/Last backup:/)).toBeInTheDocument();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(3); // initial + running/null poll + matched-terminal reconciliation
    });

    test("rejects missing-ID progress even for a status-established unidentified run", async () => {
        vi.useFakeTimers();
        statusResult = {
            running: true,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: []
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();

        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() =>
            statusHandler({
                state: "running",
                trigger: "manual",
                phase: "attachments",
                copied: 1,
                total: 2
            })
        );
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();
        expect(screen.queryByText(/1 of 2/)).not.toBeInTheDocument();

        act(() => {
            const { runId: _runId, ...missingIdTerminal } = successEvent("omitted-run");
            statusHandler(missingIdTerminal);
            statusHandler(failedEvent("unmatched-run"));
        });
        expect(screen.getByText("Backing up… working")).toBeInTheDocument();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "GET")).toHaveLength(1);

        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: []
        };
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
    });

    test("Back up now replaces an API-style rejection with fixed guidance", async () => {
        const rawDetail = "BACKUP_API_ERROR_CANARY /Users/alice/private smb://user:password@nas/share";
        runNowRejection = new ApiError(rawDetail, 400, "invalid_input");
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: "Could not start the backup. Check the destination settings and try again."
                })
            )
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
        // The catch branch is distinct from the alreadyRunning path…
        expect(showErrorToast).not.toHaveBeenCalledWith(
            expect.objectContaining({ description: "A backup is already running" })
        );
        // …and it must not report success or flip into the running state.
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
    });

    test.each([
        new Error("BACKUP_RUN_PATH_CANARY /Users/alice/Library/Messages/chat.db"),
        "BACKUP_RUN_STRING_CANARY smb://user:password@nas/private"
    ])("Back up now contains an untrusted start rejection", async rejection => {
        const rawDetail = rejection instanceof Error ? rejection.message : rejection;
        runNowRejection = rejection;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Back up now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: "Could not start the backup. Check the destination settings and try again."
                })
            )
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
    });

    test("test connection success and API-style failure use reviewed messages", async () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("/Volumes/backups") })
            )
        );
        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/message-backup/test-connection");
        expect(testMessageBackupConnectionSpy).toHaveBeenCalledExactlyOnceWith();
        expect(invoke).not.toHaveBeenCalledWith("message-backup-test-connection");

        const rawDetail = "BACKUP_TEST_API_CANARY smb://user:password@nas/private";
        testConnectionRejection = new ApiError(rawDetail, 400, "invalid_input");
        await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: TEST_CONNECTION_ERROR
                })
            )
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
    });

    test("a malformed resolved connection result cannot show success or response data", async () => {
        const rawDetail = "BACKUP_TEST_RESPONSE_CANARY /Volumes/private/share";
        testConnectionResult = { ok: false, root: rawDetail };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Test connection" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: TEST_CONNECTION_ERROR
                })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(document.body.textContent).not.toContain(rawDetail);
        expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
    });

    test.each([
        new Error("BACKUP_TEST_PATH_CANARY /Volumes/private/share"),
        "BACKUP_TEST_STRING_CANARY smb://user:password@nas/private"
    ])("test connection contains an untrusted rejection", async rejection => {
        const rawDetail = rejection instanceof Error ? rejection.message : rejection;
        testConnectionRejection = rejection;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Test connection" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: TEST_CONNECTION_ERROR
                })
            )
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
        expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
    });

    test("shows the last run summary from status", async () => {
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: 123,
            runs: [
                backupRun({
                    finishedAt: 1700000100000,
                    chatsExported: 3,
                    attachmentsCopied: 12,
                    bytesCopied: Math.round(2.3 * 1024 * 1024 * 1024)
                })
            ]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(
            await screen.findByText(/Last backup:.*3 conversation\(s\), 12 attachment\(s\) \(2\.3 GiB\)/)
        ).toBeInTheDocument();
        expect(apiClient.request).toHaveBeenCalledWith("GET", "/api/v1/message-backup/status");
        expect(getMessageBackupStatusSpy).toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalledWith("message-backup-status");
    });

    test("shows fixed guidance for a failed last run without reflecting stored details", async () => {
        const rawDetail = "BACKUP_STATUS_CANARY /Volumes/private smb://user:password@nas/share";
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [backupRun({ status: "failed", error: rawDetail })]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByText(LAST_BACKUP_ERROR)).toBeInTheDocument();
        expect(document.body.textContent).not.toContain(rawDetail);
    });

    test("a malformed resolved status snapshot cannot establish operational truth", async () => {
        const rawDetail = "BACKUP_STATUS_RESPONSE_CANARY /Volumes/private/share";
        statusResult = {
            running: "yes",
            testing: false,
            runId: rawDetail,
            nextDueAt: null,
            runs: []
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Unable to load backup status. Retrying automatically…"
        );
        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain(rawDetail);
        expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled();
    });

    test("an unrenderable history timestamp cannot appear as a successful backup", async () => {
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [backupRun({ startedAt: Number.MAX_SAFE_INTEGER })]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Unable to load backup status. Retrying automatically…"
        );
        expect(screen.queryByText(/Last backup:/)).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain("Invalid Date");
    });

    test("malformed status history is rejected atomically without erasing prior truth", async () => {
        vi.useFakeTimers();
        const rawDetail = "BACKUP_HISTORY_RESPONSE_CANARY /Volumes/private/share";
        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [
                backupRun({
                    finishedAt: 1700000001000,
                    chatsExported: 1
                })
            ]
        };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText(/Last backup:.*1 conversation\(s\)/)).toBeInTheDocument();

        for (const malformedRuns of [
            null,
            [backupRun({ status: "complete", startedAt: 1700000002000, error: rawDetail })]
        ]) {
            statusResult = {
                running: false,
                testing: false,
                runId: null,
                nextDueAt: null,
                runs: malformedRuns
            };
            await act(async () => {
                await vi.advanceTimersByTimeAsync(5000);
            });
            expect(screen.getByRole("alert")).toHaveTextContent(
                "Unable to load backup status. Retrying automatically…"
            );
            expect(screen.getByText(/Last backup:.*1 conversation\(s\)/)).toBeInTheDocument();
            expect(document.body.textContent).not.toContain(rawDetail);
        }
    });

    test("a status failure is generic, announced once, and clears after recovery", async () => {
        statusShouldThrow = true;
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        const alert = await screen.findByRole("alert");
        const statusRegion = screen.getByRole("region", { name: "Message backup status" });
        expect(alert).toHaveTextContent("Unable to load backup status. Retrying automatically…");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/status unavailable/i)).not.toBeInTheDocument();
        expect(statusRegion).not.toContainElement(alert);
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(statusRegion).toHaveAttribute("aria-live", "polite");
        expect(statusRegion).toHaveAttribute("aria-atomic", "true");
        expect(screen.queryByText("No backups yet.")).not.toBeInTheDocument();
        expect(screen.queryByText("Checking backup status…")).not.toBeInTheDocument();

        statusShouldThrow = false;
        const [, statusHandler] = vi
            .mocked(onEvent)
            .mock.calls.find(([eventName]) => eventName === "message-backup-status")!;
        act(() => statusHandler({ state: "success" }));

        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        expect(statusRegion).toHaveAttribute("aria-busy", "false");
        expect(screen.getByText("No backups yet.")).toBeInTheDocument();
    });

    test("polling reconciles a completed run even when no terminal socket event arrives", async () => {
        vi.useFakeTimers();
        statusResult = { running: true, testing: false, runId: "run-1", nextDueAt: null, runs: [] };
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });

        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText(/Backing up…/)).toBeInTheDocument();

        statusResult = {
            running: false,
            testing: false,
            runId: null,
            nextDueAt: null,
            runs: [backupRun({ finishedAt: 1700000001000 })]
        };
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });

        expect(screen.queryByText(/Backing up…/)).not.toBeInTheDocument();
        expect(screen.getByText(/Last backup:/)).toBeInTheDocument();
    });

    test("subscribes to live status events when enabled", () => {
        renderWithProviders(<MessageBackupField />, { preloadedState: enabledState });
        expect(onEvent).toHaveBeenCalledWith("message-backup-status", expect.any(Function));
    });
});

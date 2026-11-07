import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { act, fireEvent, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

const getFcmStatus = vi.fn();
const setFcmOAuthClient = vi.fn();
const startFirebaseSetup = vi.fn();
const getFirebaseSetupStatus = vi.fn();
const openExternalUrl = vi.fn();
const saveFcmServiceAccount = vi.fn();
const clearFcmConfiguration = vi.fn();
const readFile = vi.fn();
const parseFcmServiceAccountFile = vi.fn();
const onEvent = vi.fn();
const offEvent = vi.fn();

vi.mock("../../utils/IpcUtils", () => ({
    getFcmStatus: (...a: any[]) => getFcmStatus(...a),
    setFcmOAuthClient: (...a: any[]) => setFcmOAuthClient(...a),
    startFirebaseSetup: (...a: any[]) => startFirebaseSetup(...a),
    getFirebaseSetupStatus: (...a: any[]) => getFirebaseSetupStatus(...a),
    openExternalUrl: (...a: any[]) => openExternalUrl(...a)
}));
vi.mock("../../actions/FcmActions", () => ({
    saveFcmServiceAccount: (...a: any[]) => saveFcmServiceAccount(...a),
    clearFcmConfiguration: (...a: any[]) => clearFcmConfiguration(...a)
}));
vi.mock("../../utils/GenericUtils", () => ({ readFile: (...a: any[]) => readFile(...a) }));
vi.mock("../../utils/FcmUtils", () => ({
    FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES: 256 * 1024,
    parseFcmServiceAccountFile: (...a: any[]) => parseFcmServiceAccountFile(...a)
}));
vi.mock("../../utils/ToastUtils", () => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn() }));
vi.mock("lib/apiClient", () => ({
    onEvent: (...a: any[]) => onEvent(...a),
    offEvent: (...a: any[]) => offEvent(...a),
    invoke: vi.fn().mockResolvedValue(undefined),
    apiClient: {}
}));

import { showErrorToast } from "../../utils/ToastUtils";
import { FCM_READ_VISIBLE_TIMEOUT_MS, FcmServiceAccountField } from "./FcmServiceAccountField";

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});
beforeEach(() => {
    vi.clearAllMocks();
    getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: false });
    getFirebaseSetupStatus.mockResolvedValue({ status: "idle" });
    startFirebaseSetup.mockResolvedValue({ success: true, url: "https://accounts.google.com/x" });
    setFcmOAuthClient.mockResolvedValue(undefined);
    openExternalUrl.mockResolvedValue({ success: true });
    saveFcmServiceAccount.mockResolvedValue(true);
    clearFcmConfiguration.mockResolvedValue(true);
    readFile.mockResolvedValue('{"project_id":"p","client_email":"e","private_key":"k"}');
    parseFcmServiceAccountFile.mockReturnValue({
        project_id: "p",
        client_email: "e",
        private_key: "k"
    });
});

describe("FcmServiceAccountField", () => {
    test("shows the OAuth client form when nothing is configured", async () => {
        renderWithProviders(<FcmServiceAccountField />);

        const heading = await screen.findByRole("heading", { level: 2, name: "Set up automatically" });
        expect(screen.getByRole("region", { name: "Set up automatically" }))
            .toHaveAttribute("aria-labelledby", heading.id);
        expect(await screen.findByLabelText("OAuth Client ID")).toBeInTheDocument();
        // Save is disabled until a client id is entered.
        expect(screen.getByRole("button", { name: "Save client" })).toBeDisabled();
        expect(screen.queryByText("Configured")).not.toBeInTheDocument();
    });

    test("keeps every credential mutation hidden until both initial status reads are confirmed", async () => {
        const configuration = deferred<{
            configured: boolean;
            projectId: null;
            clientEmail: null;
            oauthClientConfigured: boolean;
        }>();
        const setup = deferred<{ status: "idle" }>();
        getFcmStatus.mockReturnValueOnce(configuration.promise);
        getFirebaseSetupStatus.mockReturnValueOnce(setup.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const region = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Checking Firebase configuration and setup status");
        expect(screen.queryByLabelText("OAuth Client ID")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Firebase service account JSON")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Set up automatically with Google/i })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();

        configuration.resolve({
            configured: false,
            projectId: null,
            clientEmail: null,
            oauthClientConfigured: false
        });
        setup.resolve({ status: "idle" });

        expect(await screen.findByLabelText("OAuth Client ID")).toBeEnabled();
        expect(screen.getByLabelText("Firebase service account JSON")).toBeEnabled();
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
    });

    test("contains a hostile configuration-status rejection and single-flights a successful retry", async () => {
        const rawFailure = "FCM_STATUS_CANARY /Users/private/firebase.json password=fcm-secret";
        getFcmStatus.mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<FcmServiceAccountField />);

        const region = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Firebase configuration status could not be loaded. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(region).toHaveAttribute("aria-describedby", alert.id);
        await waitFor(() => expect(alert).toHaveFocus());
        expect(screen.queryByLabelText("OAuth Client ID")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Firebase service account JSON")).not.toBeInTheDocument();

        const retryResult = deferred<{
            configured: boolean;
            projectId: string;
            clientEmail: string;
            oauthClientConfigured: boolean;
        }>();
        getFcmStatus.mockReturnValueOnce(retryResult.promise);
        const retry = screen.getByRole("button", { name: "Retry Firebase status checks" });
        await userEvent.click(retry);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(retry).toBeDisabled();
        await userEvent.click(retry);
        expect(getFcmStatus).toHaveBeenCalledTimes(2);

        retryResult.resolve({
            configured: true,
            projectId: "confirmed-project",
            clientEmail: "svc@confirmed-project.iam",
            oauthClientConfigured: true
        });

        expect(await screen.findByText("confirmed-project")).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled();
    });

    test("contains a hostile setup-status rejection and single-flights recovery", async () => {
        const rawFailure = "FIREBASE_SETUP_STATUS_CANARY Bearer setup-secret /Users/private/oauth";
        getFirebaseSetupStatus.mockRejectedValueOnce(rawFailure);
        renderWithProviders(<FcmServiceAccountField />);

        const region = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Automatic Firebase setup status could not be loaded. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(region).toHaveAttribute("aria-describedby", alert.id);
        await waitFor(() => expect(alert).toHaveFocus());
        expect(screen.queryByLabelText("OAuth Client ID")).not.toBeInTheDocument();

        const retryResult = deferred<{ status: "idle" }>();
        getFirebaseSetupStatus.mockReturnValueOnce(retryResult.promise);
        const retry = screen.getByRole("button", { name: "Retry Firebase status checks" });
        await userEvent.click(retry);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(retry).toBeDisabled();
        await userEvent.click(retry);
        expect(getFirebaseSetupStatus).toHaveBeenCalledTimes(2);

        retryResult.resolve({ status: "idle" });

        expect(await screen.findByLabelText("OAuth Client ID")).toBeEnabled();
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        expect(region).toHaveAttribute("aria-busy", "false");
    });

    test("read-only status waits release at the visible deadline and ignore late old results after one retry", async () => {
        vi.useFakeTimers();
        const oldConfiguration = deferred<{
            configured: boolean;
            projectId: null;
            clientEmail: null;
            oauthClientConfigured: boolean;
        }>();
        const oldSetup = deferred<{ status: "provisioning"; step: string }>();
        getFcmStatus.mockReturnValueOnce(oldConfiguration.promise).mockResolvedValueOnce({
            configured: true,
            projectId: "confirmed-project",
            clientEmail: "svc@confirmed-project.iam",
            oauthClientConfigured: true
        });
        getFirebaseSetupStatus.mockReturnValueOnce(oldSetup.promise).mockResolvedValueOnce({ status: "idle" });
        renderWithProviders(<FcmServiceAccountField />);

        const region = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(FCM_READ_VISIBLE_TIMEOUT_MS);
        });
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Firebase configuration status could not be loaded. Try again."
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Automatic Firebase setup status could not be loaded. Try again."
        );

        fireEvent.click(screen.getByRole("button", { name: "Retry Firebase status checks" }));
        await act(async () => {
            await Promise.resolve();
        });
        expect(getFcmStatus).toHaveBeenCalledTimes(2);
        expect(getFirebaseSetupStatus).toHaveBeenCalledTimes(2);
        expect(screen.getByText("confirmed-project")).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");

        await act(async () => {
            oldConfiguration.resolve({
                configured: false,
                projectId: null,
                clientEmail: null,
                oauthClientConfigured: false
            });
            oldSetup.resolve({ status: "provisioning", step: "Stale setup state" });
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText("confirmed-project")).toBeInTheDocument();
        expect(screen.queryByText("Stale setup state")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("OAuth Client ID")).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(getFcmStatus).toHaveBeenCalledTimes(2);
        expect(getFirebaseSetupStatus).toHaveBeenCalledTimes(2);
    });

    test("shows the configured card and can clear the configuration", async () => {
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: true,
            projectId: "my-project",
            clientEmail: "svc@my-project.iam"
        });
        renderWithProviders(<FcmServiceAccountField />);

        expect(await screen.findByText("Configured")).toBeInTheDocument();
        expect(screen.getByText("my-project")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(clearFcmConfiguration).toHaveBeenCalled();
    });

    test("saving an OAuth client id calls setFcmOAuthClient with the trimmed id", async () => {
        renderWithProviders(<FcmServiceAccountField />);

        const input = await screen.findByLabelText("OAuth Client ID");
        await userEvent.type(input, "  abc.apps.googleusercontent.com  ");
        await userEvent.click(screen.getByRole("button", { name: "Save client" }));

        expect(setFcmOAuthClient).toHaveBeenCalledWith("abc.apps.googleusercontent.com", undefined);
    });

    test("an OAuth client save failure is announced once and always clears the busy state", async () => {
        setFcmOAuthClient.mockRejectedValueOnce(new Error("private provider detail"));
        renderWithProviders(<FcmServiceAccountField />);

        const input = await screen.findByLabelText("OAuth Client ID");
        await userEvent.type(input, "abc.apps.googleusercontent.com");
        await userEvent.click(screen.getByRole("button", { name: "Save client" }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "fcm",
            description: "The OAuth client could not be saved. Try again."
        }));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "false"
        );
        expect(input).toBeEnabled();
        expect(screen.queryByText(/private provider detail/i)).not.toBeInTheDocument();
    });

    test("an OAuth client save blocks clear and upload until it settles, then permits the next mutation", async () => {
        const saveResult = deferred<void>();
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: false,
            projectId: "existing-project",
            clientEmail: "svc@existing-project.iam"
        });
        setFcmOAuthClient.mockReturnValueOnce(saveResult.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const clientIdInput = await screen.findByLabelText("OAuth Client ID");
        const fileInput = screen.getByLabelText("Firebase service account JSON");
        const saveButton = screen.getByRole("button", { name: "Save client" });
        const clearButton = screen.getByRole("button", { name: "Clear" });
        const rootRegion = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        await userEvent.type(clientIdInput, "client.apps.googleusercontent.com");
        await userEvent.click(saveButton);

        await waitFor(() => expect(setFcmOAuthClient).toHaveBeenCalledTimes(1));
        expect(rootRegion).toHaveAttribute("aria-busy", "true");
        expect(saveButton).toBeDisabled();
        expect(clearButton).toBeDisabled();
        expect(fileInput).toBeDisabled();
        fireEvent.click(clearButton);
        await userEvent.upload(fileInput, new File(["{}"], "blocked.json", { type: "application/json" }));
        expect(clearFcmConfiguration).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();

        saveResult.resolve();

        await waitFor(() => expect(rootRegion).toHaveAttribute("aria-busy", "false"));
        expect(clearButton).toBeEnabled();
        expect(fileInput).toBeEnabled();
        await userEvent.click(clearButton);
        expect(clearFcmConfiguration).toHaveBeenCalledTimes(1);
    });

    test("an exact shell-open success starts automatic setup without using the browser fallback", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        const openSpy = vi.spyOn(window, "open");
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() => expect(startFirebaseSetup).toHaveBeenCalled());
        expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x");
        expect(openSpy).not.toHaveBeenCalled();
    });

    test("after setup starts, a rejected shell-open call opens no fallback and can be retried", async () => {
        const rawFailure = "FCM_BROWSER_OPEN_CANARY /Users/private/oauth.json";
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        openExternalUrl.mockRejectedValueOnce(new Error(rawFailure));
        const openSpy = vi.spyOn(window, "open");
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "fcm",
            description: "Automatic Firebase setup could not be started. Try again."
        }));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x");
        expect(openSpy).not.toHaveBeenCalled();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "false"
        );
        expect(startBtn).toBeEnabled();

        await userEvent.click(startBtn);

        await waitFor(() => expect(startFirebaseSetup).toHaveBeenCalledTimes(2));
        expect(openExternalUrl).toHaveBeenCalledTimes(2);
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(openSpy).not.toHaveBeenCalled();
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "true"
        );
    });

    test.each([
        {
            caseName: "a resolved failure",
            result: { success: false, message: "FCM_SHELL_RESULT_CANARY rejected /Users/private/oauth.json" }
        }
    ])("$caseName from the shell opens no fallback and says setup could not be started", async ({ result }) => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        openExternalUrl.mockResolvedValueOnce(result);
        const openSpy = vi.spyOn(window, "open");
        renderWithProviders(<FcmServiceAccountField />);

        await userEvent.click(await screen.findByRole("button", { name: /Set up automatically with Google/i }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "fcm",
            description: "Automatic Firebase setup could not be started. Try again."
        }));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x");
        expect(openSpy).not.toHaveBeenCalled();
        expect(document.body).not.toHaveTextContent("FCM_SHELL_RESULT_CANARY");
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "false"
        );
    });

    test("automatic setup synchronously single-flights Start and blocks same-turn Clear and upload", async () => {
        const startResult = deferred<{ success: true; url: string }>();
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: true,
            projectId: "existing-project",
            clientEmail: "svc@existing-project.iam"
        });
        startFirebaseSetup.mockReturnValueOnce(startResult.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const startButton = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        const clearButton = screen.getByRole("button", { name: "Clear" });
        const fileInput = screen.getByLabelText("Firebase service account JSON");
        const dropTarget = fileInput.parentElement!;
        const rootRegion = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });

        act(() => {
            fireEvent.click(startButton);
            fireEvent.click(startButton);
            fireEvent.click(clearButton);
            fireEvent.drop(dropTarget, {
                dataTransfer: { files: [new File(["{}"], "blocked.json", { type: "application/json" })] }
            });
        });

        expect(startFirebaseSetup).toHaveBeenCalledTimes(1);
        expect(clearFcmConfiguration).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
        expect(rootRegion).toHaveAttribute("aria-busy", "true");
        expect(startButton).toBeDisabled();
        expect(clearButton).toBeDisabled();
        expect(fileInput).toBeDisabled();

        startResult.resolve({ success: true, url: "https://accounts.google.com/x" });

        await waitFor(() => expect(openExternalUrl).toHaveBeenCalledTimes(1));
        expect(rootRegion).toHaveAttribute("aria-busy", "true");
        expect(startButton).toBeDisabled();
        expect(clearButton).toBeDisabled();
        expect(fileInput).toBeDisabled();
    });

    test("a pending Clear synchronously blocks Start and permits it after recovery", async () => {
        const clearResult = deferred<boolean>();
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: true,
            projectId: "existing-project",
            clientEmail: "svc@existing-project.iam"
        });
        clearFcmConfiguration.mockReturnValueOnce(clearResult.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const startButton = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        const clearButton = screen.getByRole("button", { name: "Clear" });
        act(() => {
            fireEvent.click(clearButton);
            fireEvent.click(startButton);
        });

        expect(clearFcmConfiguration).toHaveBeenCalledTimes(1);
        expect(startFirebaseSetup).not.toHaveBeenCalled();
        expect(startButton).toBeDisabled();

        clearResult.resolve(false);

        await waitFor(() => expect(startButton).toBeEnabled());
        await userEvent.click(startButton);
        await waitFor(() => expect(startFirebaseSetup).toHaveBeenCalledTimes(1));
    });

    test("a pending upload synchronously blocks Start and permits it after recovery", async () => {
        const uploadResult = deferred<boolean>();
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        saveFcmServiceAccount.mockReturnValueOnce(uploadResult.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const startButton = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        const fileInput = screen.getByLabelText("Firebase service account JSON");
        act(() => {
            fireEvent.drop(fileInput.parentElement!, {
                dataTransfer: { files: [new File(["{}"], "service-account.json", { type: "application/json" })] }
            });
            fireEvent.click(startButton);
        });

        await waitFor(() => expect(saveFcmServiceAccount).toHaveBeenCalledTimes(1));
        expect(startFirebaseSetup).not.toHaveBeenCalled();
        expect(startButton).toBeDisabled();

        uploadResult.resolve(false);

        await waitFor(() => expect(startButton).toBeEnabled());
        await userEvent.click(startButton);
        await waitFor(() => expect(startFirebaseSetup).toHaveBeenCalledTimes(1));
    });

    test("Clear is duplicate-proof and blocks save and upload until it settles, then recovers", async () => {
        const clearResult = deferred<boolean>();
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: false,
            projectId: "existing-project",
            clientEmail: "svc@existing-project.iam"
        });
        clearFcmConfiguration.mockReturnValueOnce(clearResult.promise);
        renderWithProviders(<FcmServiceAccountField />);

        const clientIdInput = await screen.findByLabelText("OAuth Client ID");
        const fileInput = screen.getByLabelText("Firebase service account JSON");
        const saveButton = screen.getByRole("button", { name: "Save client" });
        const clearButton = screen.getByRole("button", { name: "Clear" });
        const rootRegion = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        await userEvent.type(clientIdInput, "client.apps.googleusercontent.com");

        act(() => {
            fireEvent.click(clearButton);
            fireEvent.click(clearButton);
            fireEvent.click(saveButton);
        });

        await waitFor(() => expect(clearFcmConfiguration).toHaveBeenCalledTimes(1));
        await userEvent.upload(fileInput, new File(["{}"], "blocked.json", { type: "application/json" }));
        expect(setFcmOAuthClient).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
        expect(rootRegion).toHaveAttribute("aria-busy", "true");
        expect(clearButton).toBeDisabled();
        expect(saveButton).toBeDisabled();
        expect(fileInput).toBeDisabled();

        clearResult.resolve(false);

        await waitFor(() => expect(rootRegion).toHaveAttribute("aria-busy", "false"));
        expect(clearButton).toBeEnabled();
        expect(saveButton).toBeEnabled();
        expect(fileInput).toBeEnabled();
        await userEvent.upload(fileInput, new File(["{}"], "retry.json", { type: "application/json" }));
        await waitFor(() => expect(saveFcmServiceAccount).toHaveBeenCalledTimes(1));
    });

    test("a clear completion after unmount cannot start another status read or publish UI feedback", async () => {
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: true,
            projectId: "configured-project",
            clientEmail: "svc@configured-project.iam"
        });
        const clearResult = deferred<boolean>();
        clearFcmConfiguration.mockReturnValueOnce(clearResult.promise);
        const rendered = renderWithProviders(<FcmServiceAccountField />);

        await userEvent.click(await screen.findByRole("button", { name: "Clear" }));
        await waitFor(() => expect(clearFcmConfiguration).toHaveBeenCalledTimes(1));
        const statusReadsBeforeUnmount = getFcmStatus.mock.calls.length;
        rendered.unmount();

        await act(async () => {
            clearResult.resolve(true);
            await clearResult.promise;
        });

        expect(getFcmStatus).toHaveBeenCalledTimes(statusReadsBeforeUnmount);
        expect(showErrorToast).not.toHaveBeenCalled();

        // Shown again, the field reads the status once: the clear's re-read and the mount read are one.
        renderWithProviders(<FcmServiceAccountField />);
        expect(await screen.findByText("configured-project")).toBeInTheDocument();
        expect(getFcmStatus).toHaveBeenCalledTimes(statusReadsBeforeUnmount + 1);
        expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("an upload still running stays busy after leaving the page and coming back", async () => {
        const uploadResult = deferred<boolean>();
        getFcmStatus.mockResolvedValue({
            configured: true,
            oauthClientConfigured: true,
            projectId: "existing-project",
            clientEmail: "svc@existing-project.iam"
        });
        saveFcmServiceAccount.mockReturnValueOnce(uploadResult.promise);
        const first = renderWithProviders(<FcmServiceAccountField />);
        await userEvent.upload(
            await screen.findByLabelText("Firebase service account JSON"),
            new File(["{}"], "sa.json", { type: "application/json" })
        );
        await waitFor(() => expect(saveFcmServiceAccount).toHaveBeenCalledTimes(1));
        first.unmount();

        renderWithProviders(
            <StrictMode>
                <FcmServiceAccountField />
            </StrictMode>
        );
        expect(await screen.findByText("Saving…")).toBeInTheDocument();
        const fileInput = screen.getByLabelText("Firebase service account JSON");
        const clearButton = screen.getByRole("button", { name: "Clear" });
        expect(fileInput).toBeDisabled();
        expect(clearButton).toBeDisabled();
        expect(screen.getByRole("button", { name: /Set up automatically with Google/i })).toBeDisabled();
        expect(screen.getByRole("region", { name: "Manual Firebase service account upload" })).toHaveAttribute(
            "aria-busy",
            "true"
        );
        const statusReads = getFcmStatus.mock.calls.length;

        uploadResult.resolve(true);

        await waitFor(() => expect(fileInput).toBeEnabled());
        expect(screen.queryByText("Saving…")).not.toBeInTheDocument();
        expect(clearButton).toBeEnabled();
        expect(getFcmStatus).toHaveBeenCalledTimes(statusReads + 1);
        expect(saveFcmServiceAccount).toHaveBeenCalledTimes(1);
        expect(readFile).toHaveBeenCalledTimes(1);
    });

    test("automatic setup still being started stays busy after leaving the page and coming back", async () => {
        const startResult = deferred<{ success: true; url: string }>();
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        startFirebaseSetup.mockReturnValueOnce(startResult.promise);
        const first = renderWithProviders(<FcmServiceAccountField />);
        await userEvent.click(await screen.findByRole("button", { name: /Set up automatically with Google/i }));
        expect(startFirebaseSetup).toHaveBeenCalledTimes(1);
        first.unmount();

        renderWithProviders(
            <StrictMode>
                <FcmServiceAccountField />
            </StrictMode>
        );
        // The server still reports idle; the field shows the setup it is starting.
        const setupButton = await screen.findByRole("button", { name: /Setting up/ });
        expect(setupButton).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Opening Google sign-in in your browser…");
        expect(screen.getByRole("button", { name: "Change OAuth client" })).toBeDisabled();
        fireEvent.click(setupButton);
        expect(startFirebaseSetup).toHaveBeenCalledTimes(1);

        // The server reports the setup it started, then its consent page goes to the browser.
        const handlers = onEvent.mock.calls.filter(([event]) => event === "firebase-setup-status");
        const [, handler] = handlers[handlers.length - 1];
        act(() => {
            handler({ status: "awaiting-consent" });
        });
        startResult.resolve({ success: true, url: "https://accounts.google.com/x" });

        await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x"));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Working…"));
        expect(screen.getByRole("button", { name: /Setting up/ })).toBeDisabled();
        expect(startFirebaseSetup).toHaveBeenCalledTimes(1);
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test.each([
        {
            caseName: "a returned failure",
            result: { success: false, message: "private OAuth path /Users/example/client-secret.json" }
        },
        {
            caseName: "a malformed success without a consent URL",
            result: { success: true, message: "client_secret=must-never-be-rendered" }
        }
    ])("$caseName uses fixed guidance and restores the idle action", async ({ result }) => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        startFirebaseSetup.mockResolvedValue(result);
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "fcm",
            description: "Automatic Firebase setup could not be started. Try again."
        }));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(showErrorToast).not.toHaveBeenCalledWith(expect.objectContaining({
            description: expect.stringMatching(/private OAuth path|client_secret/i)
        }));
        expect(openExternalUrl).not.toHaveBeenCalled();
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "false"
        );
        expect(startBtn).toBeEnabled();
        expect(screen.queryByText(/private OAuth path|client_secret/i)).not.toBeInTheDocument();
    });

    test("a rejected automatic setup is announced once and restores the idle action", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        startFirebaseSetup.mockRejectedValueOnce(new Error("private OAuth detail"));
        renderWithProviders(<FcmServiceAccountField />);

        await userEvent.click(await screen.findByRole("button", { name: /Set up automatically with Google/i }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "fcm",
            description: "Automatic Firebase setup could not be started. Try again."
        }));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("region", { name: "Set up automatically" })).toHaveAttribute(
            "aria-busy",
            "false"
        );
        expect(screen.getByRole("button", { name: /Set up automatically with Google/i })).toBeEnabled();
        expect(screen.queryByText(/private OAuth detail/i)).not.toBeInTheDocument();
    });

    test("'Change OAuth client' reveals the editable form with a Cancel action", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);

        await userEvent.click(await screen.findByRole("button", { name: "Change OAuth client" }));

        expect(screen.getByLabelText("OAuth Client ID")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    });

    test("uploading a valid service account JSON saves it", async () => {
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID"); // wait for first status load

        await userEvent.upload(
            screen.getByLabelText("Firebase service account JSON"),
            new File(["{}"], "sa.json", { type: "application/json" })
        );

        await waitFor(() =>
            expect(saveFcmServiceAccount).toHaveBeenCalledWith({ project_id: "p", client_email: "e", private_key: "k" })
        );
    });

    test("uploading an invalid service account JSON shows an error and does not save", async () => {
        parseFcmServiceAccountFile.mockReturnValue(null);
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");
        const input = screen.getByLabelText("Firebase service account JSON");

        await userEvent.upload(input, new File(["nope"], "bad.json", { type: "application/json" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("not a valid Firebase service account") })
            )
        );
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAttribute("aria-describedby", expect.stringContaining(screen.getByText(/not a valid Firebase service account/).id));
        await waitFor(() => expect(input).toHaveFocus());
        expect(saveFcmServiceAccount).not.toHaveBeenCalled();
    });

    test("says which Firebase project can deliver pushes and that automatic setup replaces a saved account", async () => {
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");

        const automatic = screen.getByRole("region", { name: "Set up automatically" });
        expect(automatic).toHaveTextContent(/built from that project/);
        expect(automatic).toHaveTextContent(/replaces it/);
        const manual = screen.getByRole("region", { name: "Manual Firebase service account upload" });
        expect(manual).toHaveTextContent(/Generate new private key/);
    });

    test("the visible manual-upload label names a keyboard-focusable file control", async () => {
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");

        const input = screen.getByLabelText("Firebase service account JSON");
        const label = screen.getByText("Firebase service account JSON");
        expect(screen.getByText(/select this area to browse/i)).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("click to browse");
        expect(label.tagName).toBe("LABEL");
        expect(label).toHaveAttribute("for", input.id);
        expect(input).not.toHaveStyle({ display: "none" });

        for (let tabs = 0; tabs < 8 && document.activeElement !== input; tabs += 1) {
            await userEvent.tab();
        }
        expect(input).toHaveFocus();
    });

    test("marks the named upload region busy only while the service account is saving", async () => {
        let finishSave: ((value: boolean) => void) | undefined;
        saveFcmServiceAccount.mockReturnValue(new Promise<boolean>(resolve => { finishSave = resolve; }));
        getFcmStatus.mockResolvedValue({ configured: true, oauthClientConfigured: false });
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");

        const region = screen.getByRole("region", { name: "Manual Firebase service account upload" });
        const rootRegion = screen.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(region).not.toHaveAttribute("aria-live");
        const input = screen.getByLabelText("Firebase service account JSON");
        const clientIdInput = screen.getByLabelText("OAuth Client ID");
        await userEvent.type(clientIdInput, "client.apps.googleusercontent.com");
        const saveButton = screen.getByRole("button", { name: "Save client" });
        const clearButton = screen.getByRole("button", { name: "Clear" });
        await userEvent.upload(
            input,
            new File(["{}"], "sa.json", { type: "application/json" })
        );

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "true"));
        expect(input).toBeDisabled();
        expect(rootRegion).toHaveAttribute("aria-busy", "true");
        expect(saveButton).toBeDisabled();
        expect(clearButton).toBeDisabled();
        expect(screen.getByText("Saving…")).toBeInTheDocument();
        await userEvent.upload(input, new File(["{}"], "second.json", { type: "application/json" }));
        fireEvent.click(saveButton);
        fireEvent.click(clearButton);
        expect(readFile).toHaveBeenCalledTimes(1);
        expect(saveFcmServiceAccount).toHaveBeenCalledTimes(1);
        expect(setFcmOAuthClient).not.toHaveBeenCalled();
        expect(clearFcmConfiguration).not.toHaveBeenCalled();
        finishSave?.(true);
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        await waitFor(() => expect(rootRegion).toHaveAttribute("aria-busy", "false"));
        expect(input).toBeEnabled();
        expect(saveButton).toBeEnabled();
        expect(clearButton).toBeEnabled();
    });

    test("associates a failed save with the file control without announcing a second toast", async () => {
        saveFcmServiceAccount.mockResolvedValue(false);
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");
        const input = screen.getByLabelText("Firebase service account JSON");

        await userEvent.upload(input, new File(["{}"], "sa.json", { type: "application/json" }));

        const error = await screen.findByText(/could not be saved/i);
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAttribute("aria-describedby", expect.stringContaining(error.id));
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("reports read and parse failures without exposing the underlying error", async () => {
        readFile.mockRejectedValueOnce(new Error("private path /Users/example/secret.json"));
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");
        const input = screen.getByLabelText("Firebase service account JSON");

        await userEvent.upload(input, new File(["{}"], "sa.json", { type: "application/json" }));

        expect(await screen.findByText(/file could not be read/i)).toBeInTheDocument();
        expect(screen.queryByText(/private path/i)).not.toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(saveFcmServiceAccount).not.toHaveBeenCalled();

        readFile.mockResolvedValueOnce("not-json");
        parseFcmServiceAccountFile.mockReturnValueOnce(null);
        await userEvent.upload(input, new File(["not-json"], "bad.json", { type: "application/json" }));

        expect(await screen.findByText(
            "That file is not a valid Firebase service account (need project_id, client_email, private_key)."
        )).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledTimes(2);
        expect(saveFcmServiceAccount).not.toHaveBeenCalled();
    });

    test("replaces an initial setup-status error with one fixed retry message", async () => {
        const rawFailure = "FCM_SETUP_STATUS_ERROR_CANARY /Users/private/firebase.json token=setup-secret";
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        getFirebaseSetupStatus.mockResolvedValue({ status: "error", error: rawFailure });
        renderWithProviders(<FcmServiceAccountField />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Setup failed");
        expect(alert).toHaveTextContent("Automatic Firebase setup failed. Try again.");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(screen.getByRole("button", { name: /Set up automatically with Google/i })).toBeEnabled();
    });

    test("replaces a hostile pushed setup error with one fixed visible retry message", async () => {
        const rawFailure = "FCM_PUSHED_SETUP_ERROR_CANARY client_secret=private /Users/private/oauth.json";
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);
        const startButton = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        const [, handler] = onEvent.mock.calls.find(([event]) => event === "firebase-setup-status")!;

        handler({ status: "error", error: rawFailure });

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("Automatic Firebase setup failed. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(startButton).toBeEnabled();
    });

    test("ignores a malformed pushed setup state instead of refreshing or replacing confirmed UI", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);
        const startButton = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        const [, handler] = onEvent.mock.calls.find(([event]) => event === "firebase-setup-status")!;

        handler({ status: "completed" });
        await Promise.resolve();

        expect(getFcmStatus).toHaveBeenCalledTimes(1);
        expect(startButton).toBeEnabled();
        expect(screen.queryByText("Configured")).not.toBeInTheDocument();
    });

    test("preserves the last confirmed configuration when a later refresh fails", async () => {
        const rawFailure = "FCM_REFRESH_CANARY /Users/private/status.json token=refresh-secret";
        getFcmStatus
            .mockResolvedValueOnce({
                configured: true,
                oauthClientConfigured: true,
                projectId: "last-confirmed-project",
                clientEmail: "svc@last-confirmed-project.iam"
            })
            .mockRejectedValueOnce(new Error(rawFailure));
        renderWithProviders(<FcmServiceAccountField />);

        expect(await screen.findByText("last-confirmed-project")).toBeInTheDocument();
        const [, handler] = onEvent.mock.calls.find(([event]) => event === "firebase-setup-status")!;
        handler({ status: "completed", projectId: "last-confirmed-project" });

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Firebase configuration status could not be loaded. Try again.");
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(screen.getByText("last-confirmed-project")).toBeInTheDocument();
        expect(screen.getByText("svc@last-confirmed-project.iam")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
        expect(screen.getByLabelText("Firebase service account JSON")).toBeDisabled();
        expect(getFcmStatus).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(alert).toHaveFocus());
    });

    test("late initial reads cannot overwrite a newer setup event and configuration refresh", async () => {
        const initialConfiguration = deferred<{
            configured: boolean;
            projectId: null;
            clientEmail: null;
            oauthClientConfigured: boolean;
        }>();
        const initialSetup = deferred<{ status: "idle" }>();
        getFcmStatus
            .mockReturnValueOnce(initialConfiguration.promise)
            .mockResolvedValueOnce({
                configured: true,
                oauthClientConfigured: true,
                projectId: "newer-project",
                clientEmail: "svc@newer-project.iam"
            });
        getFirebaseSetupStatus.mockReturnValueOnce(initialSetup.promise);
        renderWithProviders(<FcmServiceAccountField />);

        await waitFor(() => expect(onEvent).toHaveBeenCalledWith("firebase-setup-status", expect.any(Function)));
        const [, handler] = onEvent.mock.calls.find(([event]) => event === "firebase-setup-status")!;
        handler({ status: "completed", projectId: "newer-project" });

        expect(await screen.findByText("newer-project")).toBeInTheDocument();
        handler({ status: "provisioning", step: "Newest pushed setup state" });
        expect(await screen.findByRole("status")).toHaveTextContent("Newest pushed setup state");

        initialConfiguration.resolve({
            configured: false,
            projectId: null,
            clientEmail: null,
            oauthClientConfigured: false
        });
        initialSetup.resolve({ status: "idle" });
        await Promise.resolve();
        await Promise.resolve();

        expect(screen.getByText("newer-project")).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent("Newest pushed setup state");
        expect(screen.queryByLabelText("OAuth Client ID")).not.toBeInTheDocument();
        expect(getFcmStatus).toHaveBeenCalledTimes(2);
        expect(getFirebaseSetupStatus).toHaveBeenCalledTimes(1);
    });

    test("announces each active setup step once and clears status on completion", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByRole("button", { name: /Set up automatically with Google/i });

        // The component subscribed to 'firebase-setup-status'; grab the handler and fire it.
        const [, handler] = onEvent.mock.calls.find(([evt]) => evt === "firebase-setup-status")!;
        const region = screen.getByRole("region", { name: "Set up automatically" });
        expect(region).toHaveAttribute("aria-busy", "false");

        handler({ status: "awaiting-consent" });
        const consentStatus = await screen.findByRole("status");
        expect(screen.getAllByRole("status")).toHaveLength(1);
        expect(consentStatus).toHaveTextContent("Working…");
        expect(consentStatus).toHaveAttribute("aria-live", "polite");
        expect(consentStatus).toHaveAttribute("aria-atomic", "true");
        expect(region).toHaveAttribute("aria-busy", "true");

        handler({ status: "provisioning", step: "Creating the Firebase project…" });
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Creating the Firebase project…"));
        expect(screen.getAllByRole("status")).toHaveLength(1);

        getFcmStatus.mockClear();
        handler({ status: "completed", projectId: "completed-project" });

        await waitFor(() => expect(getFcmStatus).toHaveBeenCalled());
        await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
        expect(region).toHaveAttribute("aria-busy", "false");
    });
});

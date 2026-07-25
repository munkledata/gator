import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

const getFcmStatus = vi.fn();
const setFcmOAuthClient = vi.fn();
const startFirebaseSetup = vi.fn();
const getFirebaseSetupStatus = vi.fn();
const openExternalUrl = vi.fn();
const saveFcmServiceAccount = vi.fn();
const clearFcmConfiguration = vi.fn();
const readFile = vi.fn();
const isValidServiceAccount = vi.fn();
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
vi.mock("../../utils/FcmUtils", () => ({ isValidServiceAccount: (...a: any[]) => isValidServiceAccount(...a) }));
vi.mock("../../utils/ToastUtils", () => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn() }));
vi.mock("lib/apiClient", () => ({
    onEvent: (...a: any[]) => onEvent(...a),
    offEvent: (...a: any[]) => offEvent(...a),
    invoke: vi.fn().mockResolvedValue(undefined),
    apiClient: {}
}));

import { showErrorToast } from "../../utils/ToastUtils";
import { FcmServiceAccountField } from "./FcmServiceAccountField";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: false });
    getFirebaseSetupStatus.mockResolvedValue({ status: "idle" });
    startFirebaseSetup.mockResolvedValue({ success: true, url: "https://accounts.google.com/x" });
    setFcmOAuthClient.mockResolvedValue(undefined);
    openExternalUrl.mockResolvedValue(undefined);
    saveFcmServiceAccount.mockResolvedValue(true);
    clearFcmConfiguration.mockResolvedValue(true);
    readFile.mockResolvedValue('{"project_id":"p","client_email":"e","private_key":"k"}');
    isValidServiceAccount.mockReturnValue(true);
});

const fileInput = (container: HTMLElement): HTMLInputElement =>
    container.querySelector('input[type="file"]') as HTMLInputElement;

describe("FcmServiceAccountField", () => {
    test("shows the OAuth client form when nothing is configured", async () => {
        renderWithProviders(<FcmServiceAccountField />);

        expect(await screen.findByLabelText("OAuth Client ID")).toBeInTheDocument();
        // Save is disabled until a client id is entered.
        expect(screen.getByRole("button", { name: "Save client" })).toBeDisabled();
        expect(screen.queryByText("Configured")).not.toBeInTheDocument();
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

    test("when an OAuth client already exists, the automatic setup button opens the browser", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() => expect(startFirebaseSetup).toHaveBeenCalled());
        expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x");
    });

    test("when the Electron bridge is absent, automatic setup falls back to window.open", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        openExternalUrl.mockRejectedValue(new Error("no bridge"));
        const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith("https://accounts.google.com/x"));
        await waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://accounts.google.com/x", "_blank"));
        openSpy.mockRestore();
    });

    test("a failed automatic setup surfaces an error toast", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        startFirebaseSetup.mockResolvedValue({ success: false, message: "no client" });
        renderWithProviders(<FcmServiceAccountField />);

        const startBtn = await screen.findByRole("button", { name: /Set up automatically with Google/i });
        await userEvent.click(startBtn);

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "no client" })
            )
        );
        expect(openExternalUrl).not.toHaveBeenCalled();
    });

    test("'Change OAuth client' reveals the editable form with a Cancel action", async () => {
        getFcmStatus.mockResolvedValue({ configured: false, oauthClientConfigured: true });
        renderWithProviders(<FcmServiceAccountField />);

        await userEvent.click(await screen.findByRole("button", { name: "Change OAuth client" }));

        expect(screen.getByLabelText("OAuth Client ID")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    });

    test("uploading a valid service account JSON saves it", async () => {
        const { container } = renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID"); // wait for first status load

        await userEvent.upload(fileInput(container), new File(["{}"], "sa.json", { type: "application/json" }));

        await waitFor(() =>
            expect(saveFcmServiceAccount).toHaveBeenCalledWith({ project_id: "p", client_email: "e", private_key: "k" })
        );
    });

    test("uploading an invalid service account JSON shows an error and does not save", async () => {
        isValidServiceAccount.mockReturnValue(false);
        const { container } = renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");

        await userEvent.upload(fileInput(container), new File(["nope"], "bad.json", { type: "application/json" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: expect.stringContaining("not a valid Firebase service account") })
            )
        );
        expect(saveFcmServiceAccount).not.toHaveBeenCalled();
    });

    test("renders the setup error alert when setup status reports an error", async () => {
        getFirebaseSetupStatus.mockResolvedValue({ status: "error", error: "provision failed" });
        renderWithProviders(<FcmServiceAccountField />);

        expect(await screen.findByText("Setup failed")).toBeInTheDocument();
        expect(screen.getByText("provision failed")).toBeInTheDocument();
    });

    test("a 'completed' firebase-setup-status event re-fetches the FCM status", async () => {
        renderWithProviders(<FcmServiceAccountField />);
        await screen.findByLabelText("OAuth Client ID");

        // The component subscribed to 'firebase-setup-status'; grab the handler and fire it.
        const [, handler] = onEvent.mock.calls.find(([evt]) => evt === "firebase-setup-status")!;
        getFcmStatus.mockClear();
        handler({ status: "completed" });

        await waitFor(() => expect(getFcmStatus).toHaveBeenCalled());
    });
});

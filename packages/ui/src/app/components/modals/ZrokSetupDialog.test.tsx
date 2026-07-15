import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, waitFor, userEvent, cleanup } from "../../../test/testUtils";

// ZrokSetupDialog calls registerZrokEmail/setZrokToken (IpcUtils, which loads
// lib/apiClient) and showSuccessToast (ToastUtils). Mock the exact specifiers the
// component imports so nothing touches the network.
vi.mock("app/utils/IpcUtils", () => ({
    registerZrokEmail: vi.fn().mockResolvedValue(undefined),
    setZrokToken: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ZrokSetupDialog } from "./ZrokSetupDialog";
import { registerZrokEmail, setZrokToken } from "app/utils/IpcUtils";
import { showSuccessToast } from "app/utils/ToastUtils";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const makeRef = () => React.createRef<HTMLElement>();

// The token input is a password field (no ARIA role) whose label htmlFor is wrong,
// so query it by id from the portal-rendered modal.
const getTokenInput = () => document.getElementById("zrok_token") as HTMLInputElement;

describe("ZrokSetupDialog", () => {
    test("renders the heading and prefills the token from config", () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />,
            { preloadedState: { config: { zrok_token: "secret-token" } } }
        );

        expect(screen.getByText("Register Your Zrok Account")).toBeInTheDocument();
        expect(getTokenInput()).toHaveValue("secret-token");
    });

    test("requires an email before registering", async () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Register" }));

        expect(screen.getByText("Please enter an email address!")).toBeInTheDocument();
        expect(registerZrokEmail).not.toHaveBeenCalled();
    });

    test("rejects a malformed email address", async () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.type(screen.getByPlaceholderText("tim.apple@gmail.com"), "not-an-email");
        await userEvent.click(screen.getByRole("button", { name: "Register" }));

        expect(screen.getByText("Please enter a valid email address!")).toBeInTheDocument();
        expect(registerZrokEmail).not.toHaveBeenCalled();
    });

    test("registers a valid email, shows a success toast, and disables the button", async () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.type(screen.getByPlaceholderText("tim.apple@gmail.com"), "tim@apple.com");
        const registerBtn = screen.getByRole("button", { name: "Register" });
        await userEvent.click(registerBtn);

        await waitFor(() => expect(registerZrokEmail).toHaveBeenCalledWith("tim@apple.com"));
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(registerBtn).toBeDisabled());
    });

    test("surfaces a registration error from the backend", async () => {
        (registerZrokEmail as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("Error: email already registered")
        );
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.type(screen.getByPlaceholderText("tim.apple@gmail.com"), "tim@apple.com");
        await userEvent.click(screen.getByRole("button", { name: "Register" }));

        // The dialog strips everything up to and including the first ':' from the error.
        expect(await screen.findByText("email already registered")).toBeInTheDocument();
    });

    test("requires a token before saving", async () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />,
            { preloadedState: { config: { zrok_token: "" } } }
        );

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(screen.getByText("Please enter an Auth Token!")).toBeInTheDocument();
        expect(setZrokToken).not.toHaveBeenCalled();
    });

    test("saves a token, calls onConfirm, and closes", async () => {
        const onConfirm = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onConfirm={onConfirm}
            />,
            { preloadedState: { config: { zrok_token: "" } } }
        );

        await userEvent.type(getTokenInput(), "my-auth-token");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(setZrokToken).toHaveBeenCalledWith("my-auth-token"));
        expect(onConfirm).toHaveBeenCalledWith("my-auth-token");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("surfaces a save error from the backend", async () => {
        (setZrokToken as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("Error: invalid token")
        );
        const onConfirm = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                onConfirm={onConfirm}
            />,
            { preloadedState: { config: { zrok_token: "" } } }
        );

        await userEvent.type(getTokenInput(), "bad-token");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText("invalid token")).toBeInTheDocument();
        expect(onConfirm).not.toHaveBeenCalled();
    });

    test("toggles token visibility with the view button", async () => {
        renderWithProviders(
            <ZrokSetupDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />,
            { preloadedState: { config: { zrok_token: "secret-token" } } }
        );

        expect(getTokenInput()).toHaveAttribute("type", "password");
        await userEvent.click(screen.getByRole("button", { name: "View token" }));
        expect(getTokenInput()).toHaveAttribute("type", "text");
    });

    test("cancel fires onCancel and closes", async () => {
        const onCancel = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ZrokSetupDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onCancel={onCancel}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});

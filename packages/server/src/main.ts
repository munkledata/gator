/**
 * Electron shell — thin host for the bbd backend.
 *
 * The strangler migration's end state: instead of booting the `Server()` god-object,
 * this forks the headless `@bluebubbles/bbd` daemon as a child (`utilityProcess`),
 * lets it own all backend logic (the unified API, read/write paths, scheduler,
 * webhooks) and serve the bundled UI, then opens a window pointed at that local
 * server. The packaged renderer talks to the daemon over HTTP/Socket while Electron
 * injects a short-lived session credential at the network boundary. It is not a
 * standalone browser dashboard.
 */
import {
    app,
    BrowserWindow,
    Tray,
    Menu,
    nativeImage,
    shell,
    ipcMain,
    dialog,
    MessageChannelMain,
    net,
    session,
    utilityProcess,
    type IpcMainInvokeEvent,
    type UtilityProcess
} from "electron";
import path from "path";
import fs from "fs";
import { userInfo } from "node:os";
import { randomBytes } from "crypto";
import { execFile, execFileSync, spawn } from "child_process";
import {
    createDaemonPrivacyEraseShutdownRequest,
    DAEMON_STARTUP_PARTS,
    parseDaemonPrivacyEraseShutdownResult,
    parseDaemonStartupPart,
    type AdminShellInputByChannel,
    type AdminShellResultByChannel,
    type DaemonStartupPart
} from "@bluebubbles/admin-contract";
import { installRendererNavigationGuards } from "./navigationPolicy";
import { createShellFatalProcessErrorHandlers, formatSafeShellError } from "./processErrors";
import { BackendStartupFailure, GATOR_LOG_FOLDER, startupFailureDialogDetail } from "./startupFailureDialog";
import {
    createNativeBinaryVerificationGeneration,
    NativeBinaryIntegrityError,
    type NativeBinaryVerificationGeneration
} from "./nativeBinaryPolicy";
import { minimalChildProcessEnv } from "./childProcessEnv";
import { createStartupErrorLogger } from "./startupErrorLog";
import {
    ConfigurationResetError,
    performConfigurationReset,
    waitForBackendExitForConfigurationReset
} from "./configurationReset";
import {
    buildGatorPrivacyErasePlan,
    buildGatorPrivacyEraseExternalLaunch,
    commitGatorPrivacyErase,
    hasCommittedGatorPrivacyErase,
    hasPrivacyEraseMarkerCandidate,
    preflightGatorPrivacyErase,
    prepareCommittedGatorPrivacyEraseForExternalCompletion,
    PrivacyEraseError,
    type GatorPrivacyErasePlan
} from "./privacyErase";
import { openExternalUrl } from "./openExternalUrl";
import { settleShellAction } from "./settleShellAction";
import { performTerminalRestart, prepareTerminalRestart, TerminalRestartError } from "./terminalRestart";
import { RENDERER_BRIDGE_CHANNELS } from "./rendererBridgeChannels";
import type { RendererLogEntry } from "./rendererLogPolicy";
import {
    DAEMON_BOOTSTRAP_TIMEOUT_MS,
    createDaemonBootstrapPortTransfer,
    runDaemonPrivateBootstrapHandshake
} from "./daemonBootstrap";
import {
    MAX_BRIDGE_RESPONSE_BYTES,
    applyRendererSessionHeader,
    createGenerationScopedSingleFlight,
    daemonOrigin,
    isBoundedBridgePayload,
    isExactEmptyBridgeRecord,
    isPrivilegedRoute,
    isSafeRendererUrl,
    isShellChannel,
    isTrustedRendererSender,
    nativeConfirmationFor,
    parseDaemonLogMessage,
    readBoundedResponseBytes,
    runAuthorityBoundTask,
    runPrivilegedRequestWithDeadline,
    stripRendererSessionHeader,
    type BridgeHttpResponse,
    type PrivilegedCall,
    type PrivilegedRouteMethod,
    type ShellChannel
} from "./rendererBridgePolicy";

// These capabilities are regenerated for every daemon child. Renderer JavaScript never receives
// either value: reviewed admin actions stay in main, while ordinary renderer authentication is
// injected at the network boundary. Clearing them on child exit also closes the vacant-port window.
let localAuthToken = "";
let uiSessionToken = "";

// Gator uses its OWN userData dir (not the stock "bluebubbles-server") so it coexists
// with a running BlueBubbles.app: separate config.db AND a separate Electron
// single-instance lock (which is scoped to userData) — otherwise Gator sees BlueBubbles
// holding the lock and exits on launch. Part of the com.gator.server rebrand.
app.setPath("userData", path.join(app.getPath("appData"), "gator-server"));

// The default macOS app menu ("<Name>" / "Quit <Name>") uses app.getName(), which falls back to
// the packaged package.json `name` (@bluebubbles/server) when no productName is set — reading as
// "bluebubbles" in the menu. Force it to the brand so the app/Quit menu says "Gator".
app.setName("Gator");

// Capture Electron's process-owned storage roots once, before any renderer or daemon exists. The
// privacy eraser accepts no renderer/config/environment paths and validates these against its fixed
// Gator allowlist again before deleting anything.
const capturedGatorPrivacyErasePaths = Object.freeze({
    homePath: app.getPath("home"),
    appDataPath: app.getPath("appData"),
    userDataPath: app.getPath("userData"),
    logsPath: app.getPath("logs"),
    sessionDataPath: app.getPath("sessionData"),
    crashDumpsPath: app.getPath("crashDumps")
});
let gatorPrivacyErasePlan: GatorPrivacyErasePlan | null = null;

function getGatorPrivacyErasePlan(): GatorPrivacyErasePlan {
    gatorPrivacyErasePlan ??= buildGatorPrivacyErasePlan(capturedGatorPrivacyErasePaths);
    return gatorPrivacyErasePlan;
}

// A fatal startup failure should leave a trace instead of silently closing the app:
// append to a log the user can find, and (once Electron is ready) show a dialog.
// Initialize after setName so Electron resolves Gator's log directory, not the package fallback.
const logStartupError = createStartupErrorLogger(app.getPath("logs"));
const fatalProcessErrors = createShellFatalProcessErrorHandlers({
    log: logStartupError,
    exit: code => process.exit(code)
});
process.on("unhandledRejection", fatalProcessErrors.unhandledRejection);
process.on("uncaughtException", fatalProcessErrors.uncaughtException);

let backend: UtilityProcess | null = null;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let backendOrigin: string | null = null;
let backendPort: number | null = null;
let nativeConfirmationQueue: Promise<void> = Promise.resolve();
let rendererLoadGeneration = 0;
let backendAuthorityGeneration = 0;
let backendRequestAbortController: AbortController | null = null;
const keepAwakeReconcileTaskLease = createGenerationScopedSingleFlight<BridgeHttpResponse>();
const autoStartReconcileTaskLease = createGenerationScopedSingleFlight<BridgeHttpResponse>();
const PRIVACY_ERASE_BACKEND_TIMEOUT_MS = 180_000;
let privacyEraseTask: Promise<void> | null = null;

function invalidateBackendAuthority(owner: UtilityProcess): boolean {
    if (backend !== owner) return false;
    const requestAbortController = backendRequestAbortController;
    backend = null;
    backendAuthorityGeneration += 1;
    backendOrigin = null;
    backendPort = null;
    localAuthToken = "";
    uiSessionToken = "";
    backendRequestAbortController = null;
    try {
        requestAbortController?.abort(new Error("backend authority changed"));
    } catch {
        // Authority was already revoked; cancellation is best-effort transport cleanup.
    }
    return true;
}

function forwardDaemonLog(entry: RendererLogEntry): void {
    try {
        if (
            win &&
            backendOrigin &&
            !win.isDestroyed() &&
            !win.webContents.isDestroyed() &&
            isSafeRendererUrl(win.webContents.mainFrame.url, backendOrigin)
        ) {
            win.webContents.send(RENDERER_BRIDGE_CHANNELS.newLog, entry);
        }
    } catch {
        // The renderer may close or navigate between checks; dropping one log is safe.
    }
}

// Shell-only behaviors the daemon reports in its `ready` message (from config.db, which the
// shell doesn't read). Applied at launch; `hideDockIcon` is ALSO applied live — the daemon pushes
// a `shell-settings` message when the toggle flips so the Dock updates without a relaunch (#105).
// `startMinimized` remains boot-only (re-applying it at runtime makes no sense).
interface ShellSettings {
    hideDockIcon?: boolean;
    startMinimized?: boolean;
}
let shellSettings: ShellSettings = {};

/** Keep Dock visibility stable across BrowserWindow creation and newer macOS releases (issue #105). */
function applyDockVisibility(hide: boolean | undefined): void {
    if (process.platform !== "darwin") return;
    app.setActivationPolicy(hide ? "accessory" : "regular");
}

const backendEntry = (): string =>
    app.isPackaged
        ? path.join(process.resourcesPath, "bbd", "daemon-entry.cjs")
        : path.resolve(__dirname, "../../bbd/dist/daemon-entry.cjs");

/** The forked daemon needs real packaged UI files because its descriptor checks cannot open ASAR entries. */
const uiDir = (): string => (app.isPackaged ? path.join(process.resourcesPath, "ui") : path.join(__dirname, "ui"));

const appResourcesDir = (): string =>
    app.isPackaged ? path.join(process.resourcesPath, "appResources") : path.resolve(__dirname, "../appResources");

/**
 * One bundled native payload the shell refused to hand to the daemon: its name relative to
 * appResources and the reason code. Never its absolute path, which would carry the user name into
 * the startup error log and the dashboard alert.
 */
interface NativeIntegrityRejection {
    payload: string;
    code: string;
}

/** Record a rejection for the startup error log and for the daemon's dashboard alert. */
const recordNativeIntegrityRejection = (
    rejections: NativeIntegrityRejection[],
    payload: string,
    error: unknown
): void => {
    const code = error instanceof NativeBinaryIntegrityError ? error.code : "VERIFY_FAILED";
    rejections.push({ payload, code });
    logStartupError(`native-integrity: rejected ${payload} (${code})`);
};

/** The daemon's BBD_NATIVE_INTEGRITY_REJECTED value: `name (CODE)` entries separated by commas. */
const nativeIntegrityRejectionsEnvValue = (rejections: readonly NativeIntegrityRejection[]): string =>
    rejections.map(rejection => `${rejection.payload} (${rejection.code})`).join(",");

const verifiedBundledBinary = (
    verification: NativeBinaryVerificationGeneration,
    resourcesRoot: string,
    relative: string,
    rejections: NativeIntegrityRejection[]
): string | undefined => {
    const binary = path.join(resourcesRoot, relative);
    try {
        verification.verifyNativeBinary(binary);
        return binary;
    } catch (error) {
        recordNativeIntegrityRejection(rejections, relative, error);
        return undefined;
    }
};

/** Resolve the supported bundled ARM64 zrok binary. Other architectures receive no runtime path. */
const zrokBinPath = (
    verification: NativeBinaryVerificationGeneration,
    resourcesRoot: string,
    rejections: NativeIntegrityRejection[]
): string | undefined => {
    if (process.arch !== "arm64") return undefined;
    return verifiedBundledBinary(
        verification,
        resourcesRoot,
        path.join("macos", "daemons", "zrok", "arm64", "zrok"),
        rejections
    );
};

/** Resolve the supported bundled ARM64 gator-rcs sidecar. Other architectures receive no runtime
 * path. The daemon owns this binary directly so strict shutdown can prove the sidecar exited. */
const rcsBinPath = (
    verification: NativeBinaryVerificationGeneration,
    resourcesRoot: string,
    rejections: NativeIntegrityRejection[]
): string | undefined => {
    if (process.arch !== "arm64") return undefined;
    return verifiedBundledBinary(
        verification,
        resourcesRoot,
        path.join("macos", "daemons", "gator-rcs", "arm64", "gator-rcs"),
        rejections
    );
};

/** Resolve the bundled ARM64 video-preview tool (packages/video-poster). Other architectures get
 * no path. The daemon runs it only inside its deny-by-default sandbox (appleToolSandbox.ts). */
const videoPosterBinPath = (
    verification: NativeBinaryVerificationGeneration,
    resourcesRoot: string,
    rejections: NativeIntegrityRejection[]
): string | undefined => {
    if (process.arch !== "arm64") return undefined;
    return verifiedBundledBinary(
        verification,
        resourcesRoot,
        path.join("macos", "tools", "gator-video-poster", "arm64", "gator-video-poster"),
        rejections
    );
};

interface VerifiedBundledNativeResources {
    zrokBinary?: string;
    rcsBinary?: string;
    videoPosterBinary?: string;
    messagesHelper?: {
        path: string;
        sha256: string;
    };
    faceTimeNarrowHelper?: {
        path: string;
        sha256: string;
    };
    /** Payloads that failed verification for this fork; the daemon shows them on the dashboard. */
    rejections: NativeIntegrityRejection[];
}

const MINIMUM_MESSAGES_HELPER_MACOS_MAJOR = 26;
// The exact hardened helper passed a live protocol-v3 handshake on the owner-approved host.
// Admit only the manifest-pinned helper handoff. Each narrow Messages command is still gated in
// the daemon; broad mutation, unlisted events, and every FaceTime transport remain disconnected.
const MESSAGES_HELPER_RUNTIME_ENABLED = true;

/** The injected helper is admitted only on the macOS generation it was built and reviewed for. */
const currentMacOSMajorVersion = (): number | undefined => {
    const match = /^(\d+)(?:\.\d+){0,2}$/.exec(process.getSystemVersion());
    if (!match) return undefined;
    const major = Number(match[1]);
    return Number.isSafeInteger(major) ? major : undefined;
};

/** Accept only csrutil's exact fully-disabled state; custom/partial configurations fail closed. */
const isSystemIntegrityProtectionDisabled = (): boolean => {
    try {
        const status = execFileSync("/usr/bin/csrutil", ["status"], {
            encoding: "utf8",
            env: minimalChildProcessEnv(undefined, {
                LANG: "C",
                LANGUAGE: "C",
                LC_ALL: "C",
                LC_CTYPE: "C"
            }),
            maxBuffer: 16 * 1024,
            timeout: 2_000
        });
        return status.trim() === "System Integrity Protection status: disabled.";
    } catch {
        return false;
    }
};

/** Resolve only the reviewed Messages helper and bind its verified path to its manifest digest. */
const messagesHelperResource = (
    verification: NativeBinaryVerificationGeneration,
    resourcesRoot: string,
    rejections: NativeIntegrityRejection[]
): VerifiedBundledNativeResources["messagesHelper"] => {
    if (!MESSAGES_HELPER_RUNTIME_ENABLED) return undefined;
    if (process.platform !== "darwin" || process.arch !== "arm64") return undefined;
    const macOSMajor = currentMacOSMajorVersion();
    if (macOSMajor === undefined || macOSMajor < MINIMUM_MESSAGES_HELPER_MACOS_MAJOR) return undefined;
    if (!isSystemIntegrityProtectionDisabled()) return undefined;

    // Admission permits a load attempt; only the daemon's authenticated connection proves that
    // this host loaded the helper. Boot arguments are not an application-level prerequisite.
    const helperRelative = path.join("private-api", "macos11", "BlueBubblesHelper.dylib");
    const helperPath = path.join(resourcesRoot, helperRelative);
    try {
        const entry = verification.verifyPrivateApiHelper(helperPath);
        return { path: helperPath, sha256: entry.sha256 };
    } catch (error) {
        recordNativeIntegrityRejection(rejections, helperRelative, error);
        return undefined;
    }
};

/**
 * Verify every native capability against one immutable manifest snapshot for this daemon child.
 * Whatever fails is skipped and listed in `rejections`, so the daemon can say so on the dashboard.
 */
const verifiedBundledNativeResources = (): VerifiedBundledNativeResources => {
    const resourcesRoot = appResourcesDir();
    const rejections: NativeIntegrityRejection[] = [];
    let verification: NativeBinaryVerificationGeneration;
    try {
        verification = createNativeBinaryVerificationGeneration(
            path.join(resourcesRoot, "native-binary-manifest.json")
        );
    } catch (error) {
        recordNativeIntegrityRejection(rejections, "manifest", error);
        return { rejections };
    }

    return {
        zrokBinary: zrokBinPath(verification, resourcesRoot, rejections),
        rcsBinary: rcsBinPath(verification, resourcesRoot, rejections),
        videoPosterBinary: videoPosterBinPath(verification, resourcesRoot, rejections),
        messagesHelper: messagesHelperResource(verification, resourcesRoot, rejections),
        // There is deliberately no generic-native fallback here. This handoff remains absent until
        // a separate link-only FaceTime artifact profile is fully pinned and packaged.
        faceTimeNarrowHelper: undefined,
        rejections
    };
};

// Crash-respawn policy: a transient backend crash should self-heal, not take the whole
// app offline (audit "daemon crash kills the app"). We allow a burst of restarts with
// capped exponential backoff inside a rolling window, then give up and surface a clear
// error rather than crash-loop forever.
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS_IN_WINDOW = 5;
const BACKOFF_MS = [500, 1000, 2000, 5000, 10_000];
let recentRestarts: number[] = [];

/** Fork the daemon once; resolve on its `ready` message, reject if it dies before ready. */
function forkBackend(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const entry = backendEntry();
        if (!fs.existsSync(entry)) {
            reject(new Error(`bbd backend not found at ${entry} — run "npm run build" in packages/bbd`));
            return;
        }
        // A capability observed from an earlier crashed child must not authenticate to its
        // replacement. Generate both immediately before this child receives them.
        backendAuthorityGeneration += 1;
        localAuthToken = randomBytes(32).toString("hex");
        uiSessionToken = randomBytes(32).toString("hex");
        const { zrokBinary, rcsBinary, videoPosterBinary, messagesHelper, faceTimeNarrowHelper, rejections } =
            verifiedBundledNativeResources();
        const requestAbortController = new AbortController();
        const child = utilityProcess.fork(entry, [], {
            stdio: "inherit",
            env: minimalChildProcessEnv(process.env, {
                BBD_DEPLOYMENT_MODE: app.isPackaged ? "packaged" : "electron_development",
                BBD_USER_DATA: app.getPath("userData"),
                BBD_UI_DIR: uiDir(),
                // The folder "Open Log Location" opens, so the daemon's rolling file logger writes here.
                BBD_LOGS_DIR: app.getPath("logs"),
                BBD_MESSAGES_DIR: path.join(app.getPath("home"), "Library", "Messages"),
                // The app executable the "Auto Start" LaunchAgent should relaunch at login (only
                // the shell knows its own bundle path). A development Electron executable cannot
                // relaunch this app without source argv, so the capability is packaged-only.
                ...(app.isPackaged ? { BBD_APP_EXE: app.getPath("exe") } : {}),
                ...(zrokBinary ? { BBD_ZROK_BIN: zrokBinary } : {}),
                ...(rcsBinary ? { BBD_RCS_BIN: rcsBinary } : {}),
                ...(videoPosterBinary ? { BBD_VIDEO_POSTER_BIN: videoPosterBinary } : {}),
                ...(messagesHelper
                    ? {
                          BBD_MESSAGES_HELPER_PATH: messagesHelper.path,
                          BBD_MESSAGES_HELPER_SHA256: messagesHelper.sha256
                      }
                    : {}),
                ...(faceTimeNarrowHelper
                    ? {
                          BBD_FACETIME_NARROW_HELPER_PATH: faceTimeNarrowHelper.path,
                          BBD_FACETIME_NARROW_HELPER_SHA256: faceTimeNarrowHelper.sha256
                      }
                    : {}),
                // Bundled payloads that failed verification for this fork, names and reason codes only,
                // so the daemon can show them as a dashboard alert instead of silently lacking them.
                ...(rejections.length > 0
                    ? { BBD_NATIVE_INTEGRITY_REJECTED: nativeIntegrityRejectionsEnvValue(rejections) }
                    : {})
            })
        });
        backend = child;
        backendRequestAbortController = requestAbortController;

        // The two capabilities never enter argv, env, or the long-lived parentPort stream.
        // parentPort transfers one dedicated port using a fixed non-secret notice; the
        // capabilities, acknowledgement, and completion signal all stay on that port.
        const bootstrapChannel = new MessageChannelMain();
        let bootstrapPortTransferred = false;
        let bootstrapAccepted = false;
        let becameReady = false;
        let promiseSettled = false;
        let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;

        const closeBootstrapChannel = (): void => {
            if (bootstrapTimer) {
                clearTimeout(bootstrapTimer);
                bootstrapTimer = undefined;
            }
            try {
                bootstrapChannel.port1.close();
            } catch {
                // A transferred/closed port is already unusable, which is the desired state.
            }
            if (!bootstrapPortTransferred) {
                try {
                    bootstrapChannel.port2.close();
                } catch {
                    // A failed transfer may already have detached the port.
                }
            }
        };

        const failBeforeReady = (message: string, part?: DaemonStartupPart): void => {
            if (promiseSettled || becameReady) return;
            promiseSettled = true;
            closeBootstrapChannel();
            child.kill();
            reject(new BackendStartupFailure(message, part));
        };

        child.once("spawn", () => {
            if (promiseSettled) return;
            try {
                const notice = createDaemonBootstrapPortTransfer();
                child.postMessage(notice, [bootstrapChannel.port2]);
                bootstrapPortTransferred = true;
                void runDaemonPrivateBootstrapHandshake(
                    {
                        addMessageListener: listener => bootstrapChannel.port1.on("message", listener),
                        removeMessageListener: listener => bootstrapChannel.port1.off("message", listener),
                        addCloseListener: listener => bootstrapChannel.port1.on("close", listener),
                        removeCloseListener: listener => bootstrapChannel.port1.off("close", listener),
                        start: () => bootstrapChannel.port1.start(),
                        postMessage: message => bootstrapChannel.port1.postMessage(message),
                        close: () => bootstrapChannel.port1.close()
                    },
                    localAuthToken,
                    uiSessionToken,
                    {
                        timeoutMs: DAEMON_BOOTSTRAP_TIMEOUT_MS,
                        onAccepted: () => {
                            if (promiseSettled || bootstrapAccepted) {
                                throw new Error("private bootstrap state was invalid");
                            }
                            // The child waits for our dedicated-port completion signal before
                            // closing its port and starting the backend. Set this synchronously
                            // first so a `ready` message can never win a cross-channel race.
                            bootstrapAccepted = true;
                        }
                    }
                )
                    .then(() => closeBootstrapChannel())
                    .catch(() => failBeforeReady("bbd backend private bootstrap could not be completed"));
            } catch {
                failBeforeReady("bbd backend private bootstrap could not be delivered");
            }
        });
        bootstrapTimer = setTimeout(
            () => failBeforeReady("bbd backend private bootstrap timed out"),
            DAEMON_BOOTSTRAP_TIMEOUT_MS
        );

        type ReadyMsg = {
            type?: string;
            port?: number;
            message?: string;
            part?: unknown;
            shellSettings?: ShellSettings;
            data?: unknown;
            entry?: unknown;
        };
        child.on("message", (msg: ReadyMsg) => {
            // Bootstrap control messages belong only on the one-shot private port. Treat
            // one observed on the long-lived parent channel as a protocol violation.
            if (typeof msg?.type === "string" && msg.type.startsWith("private-bootstrap")) {
                failBeforeReady("bbd backend used the wrong private bootstrap channel");
                return;
            }
            if (msg?.type === "ready") {
                if (!bootstrapAccepted || typeof msg.port !== "number") {
                    failBeforeReady("bbd backend became ready before completing private bootstrap");
                    return;
                }
                if (promiseSettled) return;
                promiseSettled = true;
                becameReady = true;
                if (msg.shellSettings) shellSettings = msg.shellSettings;
                resolve(msg.port);
            } else if (msg?.type === "error") {
                failBeforeReady(
                    "bbd backend failed to start",
                    msg.part === undefined ? undefined : parseDaemonStartupPart(msg.part)
                );
            }
        });
        // A SECOND, always-on listener for post-`ready` messages (the handler above stops at the
        // first message via `settled`). The daemon posts `shell-settings` when "Hide Dock Icon"
        // flips at runtime, so the Dock is shown/hidden live without a relaunch (#105).
        child.on("message", (msg: ReadyMsg) => {
            if (msg?.type === "shell-settings" && msg.shellSettings) {
                shellSettings = { ...shellSettings, ...msg.shellSettings };
                applyDockVisibility(shellSettings.hideDockIcon);
            }
            const logMessage = parseDaemonLogMessage(msg);
            if (logMessage) forwardDaemonLog(logMessage.entry);
        });
        child.on("exit", code => {
            closeBootstrapChannel();
            // Stop header injection and privileged proxying while the daemon's loopback port is vacant.
            // A stale child's late exit cannot clear or respawn over its replacement authority.
            if (!invalidateBackendAuthority(child)) return;
            if (!becameReady) {
                if (promiseSettled) return;
                promiseSettled = true;
                reject(new Error(`bbd backend exited with code ${code} before becoming ready`));
            } else if (!isQuitting) {
                onUnexpectedExit(code);
            }
        });
    });
}

/** Respawn after an unexpected post-startup crash, with backoff and a crash-loop cap. */
function onUnexpectedExit(code: number | undefined): void {
    const now = Date.now();
    recentRestarts = recentRestarts.filter(t => now - t < RESTART_WINDOW_MS);
    if (recentRestarts.length >= MAX_RESTARTS_IN_WINDOW) {
        logStartupError(
            `bbd backend crashed ${recentRestarts.length}x within ${RESTART_WINDOW_MS}ms (last code ${code}); giving up`
        );
        dialog.showErrorBox(
            "Gator keeps crashing",
            "The background service exited repeatedly and could not be restarted, so Gator will close. " +
                `Details are in bbd.log and startup-error.log in ${GATOR_LOG_FOLDER}.`
        );
        app.quit();
        return;
    }
    const delay = BACKOFF_MS[Math.min(recentRestarts.length, BACKOFF_MS.length - 1)]!;
    recentRestarts.push(now);
    logStartupError(`bbd backend exited (code ${code}); respawning in ${delay}ms (attempt ${recentRestarts.length})`);
    setTimeout(() => {
        if (isQuitting) return;
        forkBackend()
            .then(port => {
                backendPort = port;
                const origin = daemonOrigin(port);
                backendOrigin = origin;
                const currentWindow = win;
                if (currentWindow) {
                    // A healthy replacement daemon must not enter the backend crash loop merely
                    // because Chromium could not reload its renderer.
                    loadRendererWindow(currentWindow, origin);
                }
            })
            .catch(err => {
                const part = err instanceof BackendStartupFailure ? err.part : undefined;
                logStartupError(`${formatSafeShellError("backendRespawnFailed", err)}; part=${part ?? "not-reported"}`);
                onUnexpectedExit(undefined);
            });
    }, delay);
}

/** Boot the backend for the first time (window creation waits on this). */
function startBackend(): Promise<number> {
    return forkBackend();
}

/**
 * Deny every web permission the dashboard could ask for. Electron grants permission requests by
 * default when no handler is set; the dashboard needs no camera, microphone, clipboard read,
 * notifications, or any other web permission.
 */
function installRendererPermissionPolicy(): void {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
}

/** The app offers only the standard app, edit, and window menus: no View menu, so no DevTools or Reload. */
function buildApplicationMenu(): Menu {
    return Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]);
}

/**
 * Install the one network-boundary credential hook used by the renderer. Every
 * request first loses any renderer-supplied x-bbd-ui-session value. The genuine
 * main frame then receives the unprivileged token only for the current daemon's API
 * and Socket.IO paths; redirects and every other destination stay credential-free.
 */
function installRendererSessionBoundary(): void {
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
        let requestHeaders = stripRendererSessionHeader(details.requestHeaders);
        try {
            const currentWindow = win;
            const windowAlive = Boolean(currentWindow && !currentWindow.isDestroyed());
            const contents = windowAlive ? currentWindow!.webContents : null;
            const contentsAlive = Boolean(contents && !contents.isDestroyed());
            const frame = details.frame ?? null;
            requestHeaders = applyRendererSessionHeader({
                url: details.url,
                requestHeaders,
                expectedOrigin: backendOrigin,
                expectedWebContentsId: contentsAlive ? contents!.id : null,
                requestWebContentsId: details.webContentsId ?? null,
                requesterMatchesWindow: Boolean(contentsAlive && details.webContents === contents),
                windowAlive: windowAlive && contentsAlive,
                frameIsMain: Boolean(contentsAlive && frame && frame === contents!.mainFrame && frame.parent === null),
                frameUrl: frame?.url ?? null,
                uiSessionToken
            }).requestHeaders;
        } catch {
            // A frame may disappear during this callback. The forged header is already
            // stripped above, and callback still runs so Chromium cannot hang the request.
        }
        callback({ requestHeaders });
    });
}

function loadRendererWindow(targetWindow: BrowserWindow, origin: string): void {
    const generation = ++rendererLoadGeneration;
    void settleShellAction(
        () => targetWindow.loadURL(origin),
        () => {
            // A newer navigation supersedes this result. In particular, Electron may reject an
            // older load with ERR_ABORTED after a respawn has already started the replacement.
            if (generation !== rendererLoadGeneration || win !== targetWindow) return;
            discardFailedRendererWindow(targetWindow);
        }
    );
}

function reportRendererLoadFailure(): void {
    try {
        logStartupError("renderer load failed; details=omitted");
    } catch {
        // The fixed dialog and retry state remain useful when the startup log is unavailable.
    }
    try {
        dialog.showErrorBox(
            "Gator couldn't load the dashboard",
            "The local dashboard could not be loaded. Use Open Gator in the menu bar to try again."
        );
    } catch {
        // Failure to display diagnostics must not escape the settlement boundary.
    }
}

function discardFailedRendererWindow(failedWindow: BrowserWindow): void {
    if (win === failedWindow) win = null;
    try {
        if (!failedWindow.isDestroyed()) failedWindow.destroy();
    } catch {
        // Clearing the owned reference above is sufficient to permit an explicit retry.
    }
    reportRendererLoadFailure();
}

function createWindow(port: number): void {
    const origin = daemonOrigin(port);
    backendPort = port;
    backendOrigin = origin;
    const createdWindow = new BrowserWindow({
        width: 1100,
        height: 800,
        minWidth: 900,
        minHeight: 600,
        title: "Gator Server",
        // Create hidden so we can start minimized (or show normally) once content is ready.
        show: false,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            // The renderer loads a network HTTP origin, so the OS-level sandbox is a
            // load-bearing control — make it explicit, not an Electron default (audit S15).
            sandbox: true,
            // DevTools stay available only in development builds; the packaged app has no View menu.
            devTools: !app.isPackaged,
            preload: path.join(__dirname, "preload.js")
        }
    });
    win = createdWindow;
    // Keep the window pinned to harmless SPA routes on the local daemon origin. API
    // and attachment responses share that origin, so they must never become a
    // top-level renderer document. Server redirects receive the same decision.
    installRendererNavigationGuards(
        createdWindow.webContents,
        () => backendOrigin,
        url => shell.openExternal(url)
    );
    // With show:false above, reveal the window only once it has content — minimized to the
    // Dock if the user chose "Start Minimized", otherwise shown normally.
    createdWindow.once("ready-to-show", () => {
        if (createdWindow.isDestroyed()) return;
        if (shellSettings.startMinimized) createdWindow.minimize();
        else createdWindow.show();
    });
    loadRendererWindow(createdWindow, origin);
    createdWindow.on("close", () => {
        if (win === createdWindow) rendererLoadGeneration += 1;
    });
    createdWindow.on("closed", () => {
        if (win === createdWindow) win = null;
    });
}

function createTray(): void {
    // The purpose-drawn gator menu-bar silhouette, as a macOS template image so it adapts
    // to the light/dark menu bar. Falls back to the app logo if the asset is missing.
    let image = nativeImage.createFromPath(path.join(uiDir(), "tray-icon-dark.png"));
    if (!image.isEmpty()) {
        image = image.resize({ width: 18, height: 18 });
        image.setTemplateImage(true);
    } else {
        image = nativeImage.createFromPath(path.join(uiDir(), "logo192.png"));
        if (!image.isEmpty()) image = image.resize({ width: 18, height: 18 });
    }
    try {
        tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
    } catch {
        return; // a tray is a nicety, not a requirement
    }
    tray.setToolTip("Gator");
    tray.setContextMenu(
        Menu.buildFromTemplate([
            {
                label: "Open Gator",
                click: () => {
                    if (win) win.show();
                    else if (backendPort !== null) createWindow(backendPort);
                }
            },
            { type: "separator" },
            { label: "Quit", click: () => app.quit() }
        ])
    );
}

const stopBackend = (): void => {
    const currentBackend = backend;
    if (!currentBackend) return;
    invalidateBackendAuthority(currentBackend);
    currentBackend.kill();
};

async function closeElectronDataWritersForPrivacyErase(): Promise<void> {
    const currentWindow = win;
    win = null;
    rendererLoadGeneration += 1;
    try {
        if (currentWindow && !currentWindow.isDestroyed()) currentWindow.destroy();
        if (tray && !tray.isDestroyed()) tray.destroy();
        tray = null;
        const currentSession = session.defaultSession;
        await currentSession.closeAllConnections();
        await currentSession.clearCache();
        await currentSession.clearStorageData();
        currentSession.flushStorageData();
    } catch {
        throw new PrivacyEraseError();
    }
}

function privacyEraseScriptPath(): string {
    const candidate = app.isPackaged
        ? path.join(process.resourcesPath, "appResources", "privacy-erase.sh")
        : path.resolve(__dirname, "..", "appResources", "privacy-erase.sh");
    try {
        const stats = fs.lstatSync(candidate);
        if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) throw new Error();
        return candidate;
    } catch {
        throw new PrivacyEraseError("filesystem");
    }
}

function capturedElectronProcessIds(): string {
    const helperPids = new Set<number>();
    try {
        for (const metric of app.getAppMetrics()) {
            if (Number.isSafeInteger(metric.pid) && metric.pid > 1 && metric.pid !== process.pid) {
                helperPids.add(metric.pid);
            }
        }
    } catch {
        throw new PrivacyEraseError("shutdown");
    }
    // Parent first: only after it is gone do we wait for the exact helper set it captured.
    const values = [process.pid, ...[...helperPids].sort((left, right) => left - right)];
    if (values.length === 0 || values.some(pid => !Number.isSafeInteger(pid) || pid <= 1)) {
        throw new PrivacyEraseError("shutdown");
    }
    return values.join(",");
}

function launchPostElectronPrivacyEraser(plan: GatorPrivacyErasePlan, markerSha256: string): Promise<void> {
    const script = privacyEraseScriptPath();
    const observedPids = capturedElectronProcessIds();
    const launch = buildGatorPrivacyEraseExternalLaunch(
        script,
        observedPids,
        markerSha256,
        plan.homePath,
        app.getPath("temp"),
        process.env
    );
    return new Promise<void>((resolve, reject) => {
        let child;
        try {
            child = spawn(launch.command, [...launch.args], launch.options);
        } catch {
            reject(new PrivacyEraseError("filesystem"));
            return;
        }
        let settled = false;
        const failLaunch = (): void => {
            if (settled) return;
            settled = true;
            reject(new PrivacyEraseError("filesystem"));
        };
        child.once("error", failLaunch);
        child.once("spawn", () => {
            if (settled) return;
            settled = true;
            child.removeListener("error", failLaunch);
            child.unref();
            resolve();
        });
    });
}

async function handOffCommittedPrivacyErase(plan: GatorPrivacyErasePlan): Promise<void> {
    const markerSha256 = await prepareCommittedGatorPrivacyEraseForExternalCompletion(plan);
    await launchPostElectronPrivacyEraser(plan, markerSha256);
    // The detached eraser waits for this browser process and every currently observed helper PID.
    // It alone removes the marker after fixed-root and Keychain absence checks succeed.
    app.exit(0);
}

function requestStrictBackendShutdown(
    authority: BackendAuthoritySnapshot,
    timeoutMs: number
): Promise<void> {
    let nonce: string;
    try {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
            throw new Error("privacy shutdown deadline is invalid");
        }
        assertBackendAuthority(authority);
        nonce = randomBytes(32).toString("hex");
    } catch {
        throw new PrivacyEraseError("shutdown");
    }
    const request = createDaemonPrivacyEraseShutdownRequest(nonce);
    const child = authority.child;
    if (!invalidateBackendAuthority(child)) {
        return Promise.reject(new PrivacyEraseError("shutdown"));
    }

    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let receivedCompleteReceipt = false;
        let childExited = false;
        const cleanup = (): void => {
            if (timer) clearTimeout(timer);
            child.off("message", onMessage);
            child.off("exit", onExit);
        };
        const stopChild = (): void => {
            try {
                child.kill();
            } catch {
                // A concurrent exit is observed by the exact listener below.
            }
        };
        const fail = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            stopChild();
            reject(new PrivacyEraseError("shutdown"));
        };
        const succeedIfComplete = (): void => {
            if (settled || !receivedCompleteReceipt || !childExited) return;
            settled = true;
            cleanup();
            resolve();
        };
        const onMessage = (message: unknown): void => {
            const result = parseDaemonPrivacyEraseShutdownResult(message);
            if (!result || result.nonce !== nonce) return;
            if (result.outcome !== "complete") {
                fail();
                return;
            }
            receivedCompleteReceipt = true;
            stopChild();
            succeedIfComplete();
        };
        const onExit = (): void => {
            childExited = true;
            // A receipt posted immediately before exit can be delivered after this callback.
            // Keep both listeners until the matching receipt arrives or the deadline fails closed.
            succeedIfComplete();
        };
        const timer = setTimeout(fail, timeoutMs);
        child.on("message", onMessage);
        child.on("exit", onExit);
        try {
            child.postMessage(request);
        } catch {
            fail();
        }
    });
}

async function performNativeConfirmedPrivacyErase(authority: BackendAuthoritySnapshot): Promise<void> {
    isQuitting = true;
    try {
        const plan = getGatorPrivacyErasePlan();
        await requestStrictBackendShutdown(authority, PRIVACY_ERASE_BACKEND_TIMEOUT_MS);
        const snapshot = await preflightGatorPrivacyErase(plan);
        await commitGatorPrivacyErase(plan, snapshot);
        await closeElectronDataWritersForPrivacyErase();
        await handOffCommittedPrivacyErase(plan);
    } catch (error) {
        const failure = error instanceof PrivacyEraseError ? error : new PrivacyEraseError("filesystem");
        try {
            dialog.showErrorBox("Gator local-data erase is incomplete", failure.message);
        } catch {
            // The fixed failure and process exit remain authoritative without a dialog.
        }
        app.exit(1);
        throw failure;
    }
}

/** Resume only a durable erase that already crossed the native-confirmation commit point. */
async function resumeCommittedPrivacyEraseAtStartup(): Promise<boolean> {
    const plan = getGatorPrivacyErasePlan();
    // No marker and no staged marker means no erase was ever committed, which is every ordinary
    // launch. Only when one exists is a failing identity check below meaningful; without this, a
    // relocated or re-owned ~/Library made every launch claim an erase was pending and exit.
    if (!(await hasPrivacyEraseMarkerCandidate(plan))) return false;
    let committed: boolean;
    try {
        committed = await hasCommittedGatorPrivacyErase(plan);
    } catch {
        committed = true;
    }
    if (!committed) return false;
    isQuitting = true;
    try {
        await preflightGatorPrivacyErase(plan);
        await handOffCommittedPrivacyErase(plan);
    } catch (error) {
        const failure = error instanceof PrivacyEraseError ? error : new PrivacyEraseError("filesystem");
        try {
            dialog.showErrorBox("Gator local-data erase is incomplete", failure.message);
        } catch {
            // Startup remains fenced and exits without creating a replacement daemon.
        }
        app.exit(1);
    }
    return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(
        value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
    );
}

function isExactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    if (!isPlainRecord(value)) return false;
    const actual = Object.keys(value as Record<string, unknown>);
    return actual.every(key => keys.includes(key));
}

/** Validate a live, top-level renderer on the exact mutable backend origin. */
function assertTrustedRenderer(event: IpcMainInvokeEvent): void {
    const currentWindow = win;
    let allowed = false;
    try {
        const frame = event.senderFrame;
        const windowAlive = Boolean(currentWindow && !currentWindow.isDestroyed());
        allowed = isTrustedRendererSender({
            expectedOrigin: backendOrigin,
            windowAlive,
            senderMatchesWindow: Boolean(windowAlive && event.sender === currentWindow!.webContents),
            senderDestroyed: event.sender.isDestroyed(),
            frameExists: Boolean(frame),
            frameIsMain: Boolean(frame && frame === event.sender.mainFrame && frame.parent === null),
            frameUrl: frame?.url ?? null
        });
    } catch {
        // A frame can disappear while an asynchronous IPC call is in flight. Fail closed.
    }
    if (!allowed) throw new Error("renderer bridge request denied");
}

interface BackendAuthoritySnapshot {
    generation: number;
    child: UtilityProcess;
    origin: string;
    port: number;
    localAuthToken: string;
    uiSessionToken: string;
    requestAbortController: AbortController;
}

function captureBackendAuthority(): BackendAuthoritySnapshot {
    if (
        !backend ||
        !backendOrigin ||
        backendPort === null ||
        !localAuthToken ||
        !uiSessionToken ||
        !backendRequestAbortController ||
        backendRequestAbortController.signal.aborted ||
        backendAuthorityGeneration < 1
    ) {
        throw new Error("backend authority changed");
    }
    return {
        generation: backendAuthorityGeneration,
        child: backend,
        origin: backendOrigin,
        port: backendPort,
        localAuthToken,
        uiSessionToken,
        requestAbortController: backendRequestAbortController
    };
}

function assertBackendAuthority(expected: BackendAuthoritySnapshot): void {
    if (
        backendAuthorityGeneration !== expected.generation ||
        backend !== expected.child ||
        backendOrigin !== expected.origin ||
        backendPort !== expected.port ||
        localAuthToken !== expected.localAuthToken ||
        uiSessionToken !== expected.uiSessionToken ||
        backendRequestAbortController !== expected.requestAbortController ||
        expected.requestAbortController.signal.aborted
    ) {
        throw new Error("backend authority changed");
    }
}

async function confirmPrivilegedCall(
    event: IpcMainInvokeEvent,
    call: PrivilegedCall,
    expectedBackendAuthority?: BackendAuthoritySnapshot
): Promise<void> {
    const confirmation = nativeConfirmationFor(call);
    if (!confirmation) return;
    const assertCurrentBackendAuthority = (): void => {
        if (expectedBackendAuthority !== undefined) {
            assertBackendAuthority(expectedBackendAuthority);
        }
    };
    const pending = nativeConfirmationQueue.then(async () => {
        // A request may have waited behind another native prompt; validate immediately
        // before showing this one as well as after the user responds.
        assertCurrentBackendAuthority();
        assertTrustedRenderer(event);
        const currentWindow = win;
        if (!currentWindow || currentWindow.isDestroyed()) throw new Error("renderer bridge request denied");
        assertCurrentBackendAuthority();
        const result = await dialog.showMessageBox(currentWindow, {
            type: "warning",
            buttons: ["Cancel", confirmation.confirmLabel],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title: confirmation.title,
            message: confirmation.message,
            detail: confirmation.detail
        });
        // The window/frame may have navigated while the native dialog was open.
        assertCurrentBackendAuthority();
        assertTrustedRenderer(event);
        if (result.response !== 1) throw new Error("administrator action cancelled");
    });
    nativeConfirmationQueue = pending.catch(() => undefined);
    return pending;
}

async function proxyPrivilegedRequest(
    method: PrivilegedRouteMethod,
    routePath: string,
    data: unknown,
    expectedBackendAuthority: BackendAuthoritySnapshot
): Promise<BridgeHttpResponse> {
    assertBackendAuthority(expectedBackendAuthority);
    const origin = expectedBackendAuthority.origin;
    const requestLocalAuthToken = expectedBackendAuthority.localAuthToken;
    if (!origin || !isPrivilegedRoute(method, routePath)) {
        throw new Error("privileged route denied");
    }
    const target = new URL(routePath, origin);
    if (target.origin !== origin) throw new Error("privileged route denied");

    return await runPrivilegedRequestWithDeadline(
        expectedBackendAuthority.requestAbortController.signal,
        async requestSignal => {
            const hasBody = method === "POST" || method === "PUT";
            const response = await net.fetch(target.toString(), {
                method,
                headers: {
                    "x-bbd-local-auth": requestLocalAuthToken,
                    ...(hasBody ? { "Content-Type": "application/json" } : {})
                },
                redirect: "error",
                signal: requestSignal,
                ...(hasBody ? { body: JSON.stringify(data ?? {}) } : {})
            });
            const lengthHeader = response.headers.get("content-length");
            const declaredLength = lengthHeader === null ? null : Number(lengthHeader);
            const bytes = await readBoundedResponseBytes(response.body, declaredLength, MAX_BRIDGE_RESPONSE_BYTES);
            const text = new TextDecoder().decode(bytes);
            let body: unknown = null;
            if (text) {
                try {
                    body = JSON.parse(text) as unknown;
                } catch {
                    throw new Error("privileged response was not valid JSON");
                }
            }
            return { status: response.status, body };
        }
    );
}

type ShellHandlerMap = {
    [Channel in ShellChannel]: (
        data: AdminShellInputByChannel[Channel],
        authority?: BackendAuthoritySnapshot
    ) => AdminShellResultByChannel[Channel] | Promise<AdminShellResultByChannel[Channel]>;
};

function invokeShellHandler<Channel extends ShellChannel>(
    handlers: ShellHandlerMap,
    channel: Channel,
    data: AdminShellInputByChannel[Channel],
    authority?: BackendAuthoritySnapshot
): AdminShellResultByChannel[Channel] | Promise<AdminShellResultByChannel[Channel]> {
    return handlers[channel](data, authority);
}

/** Host-side actions plus the closed local-admin route proxy exposed by preload. */
function registerRendererBridgeHandlers(): void {
    let terminalRestartTask: Promise<void> | null = null;
    const restartInTerminal = (): Promise<void> => {
        if (terminalRestartTask) return terminalRestartTask;
        if (isQuitting || process.platform !== "darwin" || !app.isPackaged) {
            return Promise.reject(new TerminalRestartError());
        }
        const task = (async () => {
            let shutdownStarted = false;
            try {
                const authority = captureBackendAuthority();
                await performTerminalRestart({
                    prepare: () => prepareTerminalRestart({
                        programPath: app.getPath("exe"),
                        tempPath: app.getPath("temp"),
                        homePath: app.getPath("home"),
                        userName: userInfo().username,
                        parentPid: process.pid
                    }),
                    openTerminal: commandPath => new Promise<void>((resolve, reject) => {
                        execFile("/usr/bin/open", ["-b", "com.apple.Terminal", commandPath], {
                            env: minimalChildProcessEnv(), timeout: 10_000
                        }, error => error ? reject(new TerminalRestartError()) : resolve());
                    }),
                    stopBackend: async () => {
                        assertBackendAuthority(authority);
                        shutdownStarted = true;
                        isQuitting = true;
                        // This existing protocol only drains services and returns a matching
                        // receipt. None of the privacy-erase deletion/commit steps are called.
                        await requestStrictBackendShutdown(authority, PRIVACY_ERASE_BACKEND_TIMEOUT_MS);
                    },
                    exit: () => app.exit(0)
                });
            } catch {
                // Before shutdown the original app is untouched; after a failed strict stop,
                // never start a competing daemon. Surface the fixed error in native UI too.
                if (!shutdownStarted) isQuitting = false;
                const failure = new TerminalRestartError();
                try { dialog.showErrorBox("Gator Terminal restart did not complete", failure.message); } catch { /* IPC reports it. */ }
                throw failure;
            }
        })();
        terminalRestartTask = task;
        void task.finally(() => {
            if (terminalRestartTask === task) terminalRestartTask = null;
        }).catch(() => undefined);
        return task;
    };
    const sysPref = (pane: string): Promise<void> =>
        shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
    const openLogLocation = async (): Promise<""> => {
        try {
            const result: unknown = await shell.openPath(app.getPath("logs"));
            if (result === "") return result;
        } catch {
            // Host paths and platform error details never cross the renderer bridge.
        }
        throw new Error("Log folder could not be opened");
    };
    const relaunch = (): void => {
        isQuitting = true;
        stopBackend();
        app.relaunch();
        app.exit(0);
    };
    const handlers: ShellHandlerMap = {
        "open-log-location": openLogLocation,
        "open-app-location": () => shell.showItemInFolder(app.getPath("exe")),
        // The helper validates renderer input and reports success only after Electron confirms
        // that it handed the canonical URL to the operating system.
        "open-external": data => openExternalUrl(data, url => shell.openExternal(url)),
        "open-fulldisk-preferences": () => sysPref("Privacy_AllFiles"),
        "open-accessibility-preferences": () => sysPref("Privacy_Accessibility"),
        "open-contacts-preferences": () => sysPref("Privacy_Contacts"),
        "open-automation-preferences": () => sysPref("Privacy_Automation"),
        "open-notification-preferences": () =>
            shell.openExternal("x-apple.systempreferences:com.apple.preference.notifications"),
        // Native folder picker (Find My key import and the Message Backup folder field). Returns the path or null.
        "pick-folder": () => {
            const picked = dialog.showOpenDialogSync({ properties: ["openDirectory"] });
            return { path: picked && picked.length > 0 ? picked[0] : null };
        },
        "get-binary-path": () => app.getPath("exe"),
        "restart-via-terminal": restartInTerminal,
        "full-restart": relaunch,
        "reset-app": async () => {
            // Suppress crash-respawn while the reset waits for a real daemon exit. A failed reset
            // restores the prior lifecycle state and surfaces its fixed, path-free error instead
            // of relaunching and falsely claiming the configuration was removed.
            const wasQuitting = isQuitting;
            isQuitting = true;
            try {
                await performConfigurationReset({
                    backend,
                    userDataPath: app.getPath("userData"),
                    relaunch
                });
                return { success: true };
            } catch (error) {
                isQuitting = wasQuitting;
                const failure =
                    error instanceof ConfigurationResetError ? error : new ConfigurationResetError("delete");
                // Renderer delivery is best-effort across reset/relaunch, and a failed reset can
                // leave the daemon stopped. Show the same fixed failure in the trusted main process
                // as well as rejecting IPC; never reflect a path or raw cause.
                try {
                    dialog.showErrorBox("Gator configuration was not reset", failure.message);
                } catch {
                    // Losing an error dialog must not convert failure into relaunch/success.
                }
                throw failure;
            }
        },
        "erase-all-local-data": async (_data, authority) => {
            if (!authority) throw new PrivacyEraseError("shutdown");
            const active = privacyEraseTask;
            if (active) {
                await active;
                return { success: true };
            }
            const task = performNativeConfirmedPrivacyErase(authority);
            privacyEraseTask = task;
            try {
                await task;
            } finally {
                if (privacyEraseTask === task) privacyEraseTask = null;
            }
            return { success: true };
        }
    };

    ipcMain.handle(RENDERER_BRIDGE_CHANNELS.shell, async (event, request: unknown) => {
        assertTrustedRenderer(event);
        if (!isExactRecord(request, ["channel", "data"]) || !isShellChannel(request.channel)) {
            throw new Error("shell action denied");
        }
        if (!isBoundedBridgePayload(request.data)) throw new Error("shell payload denied");
        if (request.channel === "open-external") {
            if (typeof request.data !== "string") throw new Error("shell payload denied");
        } else if (request.data !== undefined) {
            throw new Error("shell payload denied");
        }
        const call: PrivilegedCall = { kind: "shell", channel: request.channel, data: request.data };
        const privacyEraseAuthority =
            request.channel === "erase-all-local-data" ? captureBackendAuthority() : undefined;
        await confirmPrivilegedCall(event, call, privacyEraseAuthority);
        assertTrustedRenderer(event);
        // Dialog serialization does not serialize the subsequent async lifecycle work.
        if ((terminalRestartTask || isQuitting) && request.channel !== "restart-via-terminal" &&
            ["full-restart", "reset-app", "erase-all-local-data"].includes(request.channel)) {
            throw new Error("Gator lifecycle action is already in progress");
        }
        return invokeShellHandler(
            handlers,
            request.channel,
            request.data as AdminShellInputByChannel[typeof request.channel],
            privacyEraseAuthority
        );
    });

    ipcMain.handle(RENDERER_BRIDGE_CHANNELS.adminRoute, async (event, request: unknown) => {
        assertTrustedRenderer(event);
        if (
            !isExactRecord(request, ["method", "path", "data"]) ||
            !isPrivilegedRoute(request.method, request.path) ||
            !isBoundedBridgePayload(request.data)
        ) {
            throw new Error("admin route denied");
        }
        const method = request.method as PrivilegedRouteMethod;
        const pathValue = request.path as string;
        if ((method === "GET" || method === "DELETE") && request.data !== undefined) {
            throw new Error("admin route payload denied");
        }
        const call: PrivilegedCall = { kind: "admin-route", method, path: pathValue, data: request.data };
        const isKeepAwakeReconcile = method === "POST" && pathValue === "/api/v1/admin/system/keep-awake/reconcile";
        const isAutoStartReconcile = method === "POST" && pathValue === "/api/v1/admin/system/auto-start/reconcile";
        const reconcileTaskLease = isKeepAwakeReconcile
            ? keepAwakeReconcileTaskLease
            : isAutoStartReconcile
              ? autoStartReconcileTaskLease
              : null;
        if (reconcileTaskLease && !isExactEmptyBridgeRecord(request.data)) {
            throw new Error("admin route payload denied");
        }
        const authority = captureBackendAuthority();
        if (reconcileTaskLease) {
            try {
                return await reconcileTaskLease.run(authority.generation, () =>
                    runAuthorityBoundTask({
                        assertAuthority: () => assertBackendAuthority(authority),
                        confirm: () => confirmPrivilegedCall(event, call, authority),
                        assertOwner: () => assertTrustedRenderer(event),
                        perform: () => proxyPrivilegedRequest(method, pathValue, request.data, authority)
                    })
                );
            } finally {
                // A replacement renderer may wait on the same physical task, but it never inherits
                // the initiating frame's authorization or any settlement from it.
                assertBackendAuthority(authority);
                assertTrustedRenderer(event);
            }
        }
        return await runAuthorityBoundTask({
            assertAuthority: () => assertBackendAuthority(authority),
            confirm: () => confirmPrivilegedCall(event, call, authority),
            assertOwner: () => assertTrustedRenderer(event),
            perform: () => proxyPrivilegedRequest(method, pathValue, request.data, authority)
        });
    });
}

// Single-instance: focus the existing window instead of launching a second backend.
if (!app.requestSingleInstanceLock()) {
    app.exit(0);
} else {
    app.on("second-instance", () => {
        if (win) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });

    app.whenReady().then(async () => {
        try {
            getGatorPrivacyErasePlan();
            if (await resumeCommittedPrivacyEraseAtStartup()) return;
            installRendererSessionBoundary();
            installRendererPermissionPolicy();
            Menu.setApplicationMenu(buildApplicationMenu());
            registerRendererBridgeHandlers();
            const port = await startBackend();
            // Apply the shell-only settings the daemon reported (from config.db).
            applyDockVisibility(shellSettings.hideDockIcon);
            createWindow(port); // honors shellSettings.startMinimized
            createTray();
            app.on("activate", () => {
                if (win == null && backendPort !== null) createWindow(backendPort);
            });
        } catch (err) {
            const part = err instanceof BackendStartupFailure ? err.part : undefined;
            logStartupError(`${formatSafeShellError("backendStartupFailed", err)}; part=${part ?? "not-reported"}`);
            const choice = dialog.showMessageBoxSync({
                type: "error",
                title: "Gator couldn't start",
                message: "Gator couldn't start",
                detail: startupFailureDialogDetail(
                    part === undefined ? undefined : DAEMON_STARTUP_PARTS[part],
                    err instanceof Error ? err.message : "unexpected startup error"
                ),
                buttons: ["Open Log Folder", "Quit"],
                defaultId: 0,
                cancelId: 1
            });
            if (choice === 0) {
                try {
                    await shell.openPath(app.getPath("logs"));
                } catch {
                    // Quitting continues even if Finder could not open the folder.
                }
            }
            app.exit(1);
        }
    });
}

app.on("before-quit", () => {
    isQuitting = true;
    stopBackend();
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});

process.on("SIGTERM", () => app.quit());
process.on("SIGINT", () => app.quit());

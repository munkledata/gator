import path from "node:path";
import {
    createDaemonPrivacyEraseShutdownResult,
    parseDaemonPrivacyEraseShutdownRequest
} from "@bluebubbles/admin-contract";
import { startBbdBackend } from "./backend";
import { createConsoleLogger } from "./core/logger";
import { LogBuffer, bufferedConsoleSink } from "./core/logBuffer";
import { createFatalProcessErrorHandlers } from "./bootstrap/processErrors";
import { reportDaemonEntryLog, reportDaemonEntryReady, reportDaemonEntryStartupFailure } from "./bootstrap/daemon";
import { excludeFromBackups } from "./host-platform/backupExclusion";
import { receiveDaemonPrivateBootstrap, type StructuralParentPort } from "./bootstrap/privateBootstrap";

/**
 * The entry the Electron shell forks with `utilityProcess.fork()`. It runs the bbd
 * backend in its own Node process (so the ESM bbd never has to interleave with the
 * CJS esbuild-bundled Electron main). The shell injects non-secret host paths through
 * an allowlisted environment and sends its two per-child capabilities through a
 * dedicated, one-shot MessagePort. Port/password environment values are optional
 * headless/test overrides; normal packaged runs read them from `config.db`. On boot
 * it posts a `ready` message back over the long-lived `parentPort`.
 */
const toPort = (v: string | undefined): number | undefined => (v && /^\d+$/.test(v) ? Number(v) : undefined);
const deploymentMode = (value: string | undefined): "packaged" | "electron_development" | "headless" =>
    value === "packaged" || value === "electron_development" ? value : "headless";

const verifiedHelperFromEnvironment = (
    hasElectronParent: boolean,
    helperPath: string | undefined,
    sha256: string | undefined
): { path: string; sha256: string } | undefined => {
    if (!hasElectronParent) return undefined;
    if (
        !helperPath ||
        !sha256 ||
        !path.isAbsolute(helperPath) ||
        path.resolve(helperPath) !== helperPath ||
        !/^[0-9a-f]{64}$/.test(sha256)
    ) {
        return undefined;
    }
    return { path: helperPath, sha256 };
};

const verifiedMessagesHelperFromEnvironment = (
    hasElectronParent: boolean
): { path: string; sha256: string } | undefined =>
    verifiedHelperFromEnvironment(
        hasElectronParent,
        process.env.BBD_MESSAGES_HELPER_PATH,
        process.env.BBD_MESSAGES_HELPER_SHA256
    );

const verifiedFaceTimeNarrowHelperFromEnvironment = (
    hasElectronParent: boolean
): { path: string; sha256: string } | undefined =>
    verifiedHelperFromEnvironment(
        hasElectronParent,
        process.env.BBD_FACETIME_NARROW_HELPER_PATH,
        process.env.BBD_FACETIME_NARROW_HELPER_SHA256
    );

/**
 * The bundled video-preview program (BBD_VIDEO_POSTER_BIN), which the Electron shell passes only
 * after checking it against its native manifest. A standalone or headless run never trusts the
 * variable, so it cannot be pointed at another program, and has no video previews.
 */
const verifiedVideoPosterFromEnvironment = (hasElectronParent: boolean): string | undefined => {
    const toolPath = process.env.BBD_VIDEO_POSTER_BIN;
    if (!hasElectronParent || !toolPath) return undefined;
    if (!path.isAbsolute(toolPath) || path.resolve(toolPath) !== toolPath) return undefined;
    return toolPath;
};

// Tee log lines into the bounded buffer used by durable logging, local clearing, and the closed
// Electron child/preload live-log bridge (this same buffer is handed to the backend below). Without
// this, the backend would receive an empty buffer because it uses THIS logger, not its own default.
const logBuffer = new LogBuffer(500);
const logger = createConsoleLogger("bbd", { sink: bufferedConsoleSink(logBuffer) });

interface ParentPort extends StructuralParentPort {
    postMessage(message: unknown): void;
}

const isParentPort = (value: unknown): value is ParentPort => {
    if (value === null || typeof value !== "object") return false;
    try {
        return (
            typeof Reflect.get(value, "on") === "function" &&
            typeof Reflect.get(value, "off") === "function" &&
            typeof Reflect.get(value, "postMessage") === "function"
        );
    } catch {
        return false;
    }
};

const parentPortCandidate: unknown = Reflect.get(process, "parentPort");
const parentPort = isParentPort(parentPortCandidate) ? parentPortCandidate : undefined;
const parentPortInvalid = parentPortCandidate !== undefined && parentPort === undefined;
const entryReporter = {
    logger,
    postMessage: (message: unknown): void => parentPort?.postMessage(message)
};

// Known hot-path failures are contained and logged by their owning service. Reaching a global
// handler therefore means an unknown invariant may be broken; write through the synchronous
// logger/file-log path, then let the parent/launchd watchdog restart a clean process.
const fatalProcessErrors = createFatalProcessErrorHandlers({
    logger,
    exit: code => process.exit(code)
});
process.on("unhandledRejection", fatalProcessErrors.unhandledRejection);
process.on("uncaughtException", fatalProcessErrors.uncaughtException);

async function runDaemonEntry(): Promise<void> {
    if (parentPortInvalid) throw new Error("utility process parent port is invalid");
    // A utility process must receive one valid private bootstrap before it can bind.
    // A genuinely standalone invocation has no Electron parent and starts without
    // either local capability; secret-looking environment variables are never read.
    const privateBootstrap = await receiveDaemonPrivateBootstrap(parentPort);

    // receiveDaemonPrivateBootstrap does not resolve until the child has sent its
    // acknowledgement, received the parent's completion signal, and closed the
    // dedicated port. Descendants started below therefore cannot inherit that port.
    const running = await startBbdBackend({
        deploymentMode: parentPort ? deploymentMode(process.env.BBD_DEPLOYMENT_MODE) : "headless",
        userDataPath: process.env.BBD_USER_DATA,
        messagesDir: process.env.BBD_MESSAGES_DIR,
        port: toPort(process.env.BBD_PORT),
        password: process.env.BBD_PASSWORD,
        localAuthToken: privateBootstrap?.localAuthToken,
        uiSessionToken: privateBootstrap?.uiSessionToken,
        // Plain HTTP stays loopback-only unless the host explicitly opts in (audit S4).
        bindAll: process.env.BBD_BIND_ALL === "1",
        verifiedMessagesHelper: verifiedMessagesHelperFromEnvironment(parentPort !== undefined),
        verifiedFaceTimeNarrowHelper: verifiedFaceTimeNarrowHelperFromEnvironment(parentPort !== undefined),
        videoPosterBinPath: verifiedVideoPosterFromEnvironment(parentPort !== undefined),
        zrokBinPath: process.env.BBD_ZROK_BIN || undefined,
        serveUiFrom: process.env.BBD_UI_DIR,
        // Where the rolling log file goes — the folder "Open Log Location" opens.
        logsDir: process.env.BBD_LOGS_DIR || undefined,
        // Only production entrypoints opt into changing this Mac's Time Machine exclusions.
        backupExcluder: excludeFromBackups,
        // Push a shell-only setting change (e.g. "Hide Dock Icon") to the Electron shell so it applies
        // live without a relaunch. The shell's runtime listener handles `type: "shell-settings"`.
        onShellSettingsChanged: s => parentPort?.postMessage({ type: "shell-settings", shellSettings: s }),
        onRendererLog: entry => reportDaemonEntryLog(entryReporter, entry),
        logger,
        logBuffer
    });

    // shellSettings ride along so the Electron shell can apply dock/window/OS behaviors
    // it alone controls (the shell doesn't read the daemon's config.db).
    reportDaemonEntryReady(entryReporter, {
        port: running.port,
        shellSettings: running.shellSettings
    });
    if (parentPort) {
        let privacyShutdownStarted = false;
        const onPrivacyShutdownRequest = (event: { data?: unknown }): void => {
            const request = parseDaemonPrivacyEraseShutdownRequest(event.data);
            if (!request) return;
            if (privacyShutdownStarted) {
                parentPort.postMessage(createDaemonPrivacyEraseShutdownResult(request.nonce, "failed"));
                return;
            }
            privacyShutdownStarted = true;
            parentPort.off("message", onPrivacyShutdownRequest);
            void running.stopStrict().then(
                () => {
                    parentPort.postMessage(createDaemonPrivacyEraseShutdownResult(request.nonce, "complete"));
                },
                () => {
                    parentPort.postMessage(createDaemonPrivacyEraseShutdownResult(request.nonce, "failed"));
                }
            );
        };
        parentPort.on("message", onPrivacyShutdownRequest);
    }
    // Daemon.start() registered its idempotent stop operation with HeadlessHostPlatform,
    // which is the single owner of SIGTERM/SIGINT and process exit for this entrypoint.
}

void runDaemonEntry().catch((error: unknown) => {
    // Give the Electron parent a moment to receive the message that names the part.
    reportDaemonEntryStartupFailure(error, entryReporter, code => {
        setTimeout(() => process.exit(code), 250);
    });
});

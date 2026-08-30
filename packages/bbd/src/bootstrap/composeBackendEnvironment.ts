import os from "node:os";
import path from "node:path";
import { ensureOwnerOnlyDirectory } from "../core/ownerOnlyFs";
import { HeadlessHostPlatform } from "../host-platform/electron-adapter";

export interface BackendEnvironmentOptions {
    userDataPath?: string;
    messagesDir?: string;
    chatDbPath?: string;
    privateApiHomeDir?: string;
    logsDir?: string;
}

export interface BackendEnvironmentComposition {
    host: HeadlessHostPlatform;
    userDataPath: string;
    messagesDir: string;
    chatDbPath: string;
    effectiveLogsDir: string;
    messagesContainer: string;
    facetimeContainer: string;
    attachmentStagingDir: string;
    findMyKeysDirectory: string;
    privateTemporaryDirectory: string;
    backupExclusionRoots: readonly string[];
}

const appContainerPath = (homeDir: string, bundleId: string): string =>
    path.join(homeDir, "Library", "Containers", bundleId, "Data");
const privateApiHelperDirectory = (containerDir: string): string =>
    path.join(containerDir, "Library", "Application Support", "bluebubbles-helper");

/** Compose the process-owned host identity and every path derived before backend construction. */
export function composeBackendEnvironment(
    options: BackendEnvironmentOptions = {}
): BackendEnvironmentComposition {
    const host = new HeadlessHostPlatform();
    const requestedUserDataPath = options.userDataPath ?? host.userDataPath();
    // Canonicalize and require the current user's 0700 root before deriving any child path.
    const userDataPath = ensureOwnerOnlyDirectory(requestedUserDataPath).path;
    const homeDir = os.homedir();
    const privateApiHomeDir = options.privateApiHomeDir ?? homeDir;
    const messagesDir = options.messagesDir ?? path.join(homeDir, "Library", "Messages");
    const chatDbPath = options.chatDbPath ?? path.join(messagesDir, "chat.db");
    const effectiveLogsDir = options.logsDir ?? path.join(userDataPath, "logs");
    const messagesContainer = appContainerPath(privateApiHomeDir, "com.apple.MobileSMS");
    const facetimeContainer = appContainerPath(privateApiHomeDir, "com.apple.FaceTime");
    const messagesHelperDirectory = privateApiHelperDirectory(messagesContainer);
    const findMyKeysDirectory = path.join(userDataPath, "FindMyKeys");
    const privateTemporaryDirectory = ensureOwnerOnlyDirectory(
        path.join(userDataPath, "cache", "private-temp")
    ).path;

    return {
        host,
        userDataPath,
        messagesDir,
        chatDbPath,
        effectiveLogsDir,
        messagesContainer,
        facetimeContainer,
        // Keep Gator's upload staging distinguishable inside the helper's necessarily shared
        // sandbox-visible root. The helper receives full paths, so no protocol change is needed.
        attachmentStagingDir: path.join(messagesHelperDirectory, "uploads", "gator-server"),
        findMyKeysDirectory,
        privateTemporaryDirectory,
        backupExclusionRoots: [
            userDataPath,
            effectiveLogsDir,
            findMyKeysDirectory,
            privateTemporaryDirectory,
            path.join(messagesHelperDirectory, "uploads", "gator-server")
        ]
    };
}

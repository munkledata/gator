import { ApiError, invoke, type ShellVoidResultChannel } from 'lib/apiClient';
import { adminContractClient } from 'lib/adminContractClient';
import {
    type ActivateLanResult,
    type AdminAlert,
    type AttachmentCacheClearResult,
    type AttachmentCacheInfo,
    type Contact,
    type ContactPermissionStatus,
    type DeviceSummary,
    DEFAULT_DEVICE_CREDENTIAL_SCOPES,
    type DeviceCredentialSummary,
    type EnvironmentInfo,
    type FirebaseSetupState as ContractFirebaseSetupState,
    type FcmStatus,
    type FindMyKeysStatus,
    type ImportFindMyKeysResult,
    type IssueDeviceCredentialResult,
    type GenerateVapidKeysResult,
    type PrivateApiStatus,
    type ReinjectHelperResult,
    type SendTestNotificationResult,
    type StartFirebaseSetupResult,
    type WebPushMutationResult,
    type WebPushStatus,
    type ZrokStartResult
} from '@bluebubbles/admin-contract';
import {
    parseLegacyConfigUpdate,
    type ConfigState,
    type ConfigValueMap
} from '../configContract';

export type {
    AttachmentCacheClearResult,
    AttachmentCacheInfo,
    ContactPermissionStatus,
    DeviceSummary,
    EnvironmentInfo,
    FcmStatus,
    FindMyKeyStatus,
    FindMyKeysStatus,
    WebPushStatus
} from '@bluebubbles/admin-contract';
export type ContactSummary = Contact;
export type ConfigPatch = Partial<ConfigValueMap>;

export const getConfig = async (): Promise<unknown> => {
    return await adminContractClient.getConfig();
};

export const updateConfig = async (patch: ConfigPatch): Promise<ConfigState> => {
    const response = await adminContractClient.updateConfig(patch);
    const parsed = parseLegacyConfigUpdate(response);
    if (parsed.quarantinedKeys.length > 0) {
        throw new Error('The server returned unsupported configuration fields');
    }
    return parsed.values;
};

export const getEnv = async (): Promise<EnvironmentInfo> => {
    return await adminContractClient.getEnvironment();
};

// --- Find My decryption keys (macOS 14.4+) ---
export const getFindMyKeysStatus = async (): Promise<FindMyKeysStatus> => {
    return await adminContractClient.getFindMyKeyStatus();
};

/**
 * Pick the findmy-key-extractor output folder (native dialog via the Electron shell), then hand the
 * path to the daemon to validate + import the three keys into the config dir.
 */
export const importFindMyKeys = async (): Promise<{
    canceled: boolean;
    result: ImportFindMyKeysResult | null;
}> => {
    const sourceDir = await invoke('pick-folder');
    if (sourceDir === null) return { canceled: true, result: null };
    return {
        canceled: false,
        result: await adminContractClient.importFindMyKeys({ sourceDir })
    };
};

export const getDevices = async (): Promise<DeviceSummary[]> => {
    return (await adminContractClient.listDevices()).devices;
};

export const removeDevice = async (id: string) => {
    return await adminContractClient.removeDevice({ id });
};

export const getDeviceCredentials = async (): Promise<DeviceCredentialSummary[]> => {
    return (await adminContractClient.listDeviceCredentials()).credentials;
};

export const issueDeviceCredential = async (name: string): Promise<IssueDeviceCredentialResult> => {
    return await adminContractClient.issueDeviceCredential({
        name,
        scopes: [...DEFAULT_DEVICE_CREDENTIAL_SCOPES]
    });
};

export const revokeDeviceCredential = async (id: string) => {
    return await adminContractClient.revokeDeviceCredential({ id });
};

/** Whether the Firebase service account is configured (and, if so, which project). */
export const getFcmStatus = async (): Promise<FcmStatus> => {
    return await adminContractClient.getFcmStatus();
};

/** Save the user's own Google OAuth client (for the automatic Firebase setup). */
export const setFcmOAuthClient = async (clientId: string, clientSecret?: string) => {
    return await adminContractClient.setFcmOAuthClient({ clientId, clientSecret });
};

/** Begin the automatic setup; returns the Google consent URL to open in the browser. */
export const startFirebaseSetup = async (): Promise<StartFirebaseSetupResult> => {
    return await adminContractClient.startFirebaseSetup();
};

/** Renderer view state also permits one local optimistic label while opening Google consent. */
export type FirebaseSetupState =
    | Exclude<ContractFirebaseSetupState, { status: 'awaiting-consent' }>
    | { status: 'awaiting-consent'; step?: string };

export const getFirebaseSetupStatus = async (): Promise<ContractFirebaseSetupState> => {
    return await adminContractClient.getFirebaseSetupStatus();
};

/** Open a URL in the user's default browser (Electron host only). */
export const openExternalUrl = async (url: string) => {
    return await invoke('open-external', url);
};

/** Current Web Push (VAPID) status — public key, whether configured, and contact subject. */
export const getVapidPublicKey = async (): Promise<WebPushStatus> => {
    return await adminContractClient.getWebPushStatus();
};

/** Generate (or regenerate) the VAPID key pair; returns the public key. */
export const generateVapidKeys = async (subject?: string): Promise<GenerateVapidKeysResult> => {
    return await adminContractClient.generateVapidKeys(subject);
};

/** Set the VAPID contact subject (mailto: or https:). */
export const setWebPushSubject = async (subject: string): Promise<WebPushMutationResult> => {
    return await adminContractClient.setWebPushSubject(subject);
};

/** Turn Web Push off (keys are kept). */
export const disableWebPush = async (): Promise<WebPushMutationResult> => {
    return await adminContractClient.disableWebPush();
};

export const getAlerts = async (): Promise<AdminAlert[]> => {
    return (await adminContractClient.listAlerts()).alerts;
};

export const openLogLocation = (): Promise<string> => invoke('open-log-location');

const invokeShellAction = async (channel: ShellVoidResultChannel): Promise<void> => {
    await invoke(channel);
};

export const openAppLocation = (): Promise<void> => invokeShellAction('open-app-location');

export const restartViaTerminal = (): Promise<void> => invokeShellAction('restart-via-terminal');

export const restartServices = (): Promise<void> => invokeShellAction('hot-restart');

export const fullRestart = (): Promise<void> => invokeShellAction('full-restart');

export const clearDevices = async () => {
    return await adminContractClient.purgeDevices();
};

export const getPrivateApiRequirements = async () => {
    return await adminContractClient.getPrivateApiRequirements();
};

/** Send a test push to every registered device. Returns per-attempt counts (+ whether push is configured). */
export const sendTestNotification = async (): Promise<SendTestNotificationResult> => {
    return await adminContractClient.sendTestNotification();
};

export const checkPermissions = async () => {
    return await adminContractClient.getPermissions();
};

export const getContacts = async (): Promise<ContactSummary[]> => {
    return (await adminContractClient.listContacts()).contacts;
};

export const getContactPermissionStatus = async (): Promise<ContactPermissionStatus> => {
    return (await adminContractClient.contactPermissionStatus()).status;
};

export const requestContactPermission = async (): Promise<ContactPermissionStatus> => {
    return (await adminContractClient.requestContactPermission()).status;
};

export const openFullDiskPrefs = (): Promise<void> => invokeShellAction('open-fulldisk-preferences');

export const openAccessibilityPrefs = (): Promise<void> =>
    invokeShellAction('open-accessibility-preferences');

export const openContactsPrefs = (): Promise<void> => invokeShellAction('open-contacts-preferences');

export const openAutomationPrefs = (): Promise<void> => invokeShellAction('open-automation-preferences');

export const openNotificationPrefs = (): Promise<void> => invokeShellAction('open-notification-preferences');

export const getPrivateApiStatus = async (): Promise<PrivateApiStatus> => {
    return await adminContractClient.getPrivateApiStatus();
};

export const reinjectHelper = async (): Promise<ReinjectHelperResult> => {
    return await adminContractClient.reinjectHelper();
};

export const getAttachmentCacheInfo = async (): Promise<AttachmentCacheInfo> => {
    return await adminContractClient.getAttachmentCacheInfo();
};

export const clearAttachmentCache = async (): Promise<AttachmentCacheClearResult> => {
    return await adminContractClient.clearAttachmentCache();
};

export const getBinaryPath = (): Promise<string> => invoke('get-binary-path');

/** Stop any active Zrok share and atomically select the private LAN connection mode. */
export const activateLan = async (): Promise<ActivateLanResult> => {
    return await adminContractClient.activateLan();
};

export type ZrokStatus = ZrokStartResult;

export type ZrokActivationErrorCode =
    | 'selection_failed'
    | 'start_failed'
    | 'shutdown_unconfirmed'
    | 'binary_unavailable'
    | 'readiness_timeout'
    | 'disabled'
    | 'stopped'
    | 'share_failed';

const ZROK_ACTIVATION_ERROR_MESSAGES: Record<ZrokActivationErrorCode, string> = {
    selection_failed:
        'The Zrok selection could not be confirmed and may already be saved. ' +
        'Review the connection settings before trying again.',
    start_failed:
        'Zrok startup could not be confirmed. The saved Zrok selection may be active now or retry when ' +
        'Gator restarts. Review the connection status before trying again.',
    shutdown_unconfirmed:
        'Zrok did not become ready, and Gator could not confirm it stopped. ' +
        'The tunnel may still be publicly reachable; review the local zrok process before trying again.',
    binary_unavailable: 'The zrok binary is not available. Restore the bundled zrok tool before trying again.',
    readiness_timeout:
        'Zrok did not provide a public URL before the deadline and was stopped. ' +
        'Zrok remains selected and will try again when Gator restarts.',
    disabled: 'Zrok is disabled. Save the zrok tunnel selection, then try again.',
    stopped: 'Zrok stopped before it became ready. Try again.',
    share_failed:
        'Zrok did not confirm a new public share. Because Zrok remains selected, a tunnel may still be running ' +
        'or may retry and become public. Review the connection status before continuing.'
};

export const getZrokActivationErrorMessage = (code: unknown): string | null => {
    if (
        typeof code !== 'string' ||
        !Object.prototype.hasOwnProperty.call(ZROK_ACTIVATION_ERROR_MESSAGES, code)
    ) {
        return null;
    }
    return ZROK_ACTIVATION_ERROR_MESSAGES[code as ZrokActivationErrorCode];
};

export class ZrokActivationError extends Error {
    readonly code: ZrokActivationErrorCode;

    constructor(code: ZrokActivationErrorCode) {
        super(getZrokActivationErrorMessage(code) ?? 'Zrok setup could not be completed. Try again.');
        this.name = 'ZrokActivationError';
        this.code = code;
    }
}

/** Save and confirm zrok selection before using the already-enrolled local profile. */
const hasErrorType = (error: unknown, type: string): boolean => {
    try {
        return error instanceof ApiError && error.type === type;
    } catch {
        return false;
    }
};

const isConfirmedZrokSelection = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    try {
        const record = value as Record<PropertyKey, unknown>;
        const proxyService = Reflect.getOwnPropertyDescriptor(record, 'proxy_service');
        const tunnelProvider = Reflect.getOwnPropertyDescriptor(record, 'tunnel_provider');
        return Boolean(
            proxyService &&
            Object.hasOwn(proxyService, 'value') &&
            proxyService.value === 'Zrok' &&
            tunnelProvider &&
            Object.hasOwn(tunnelProvider, 'value') &&
            tunnelProvider.value === 'zrok'
        );
    } catch {
        return false;
    }
};

const performZrokProfileActivation = async (
    onSelectionAuthoritative: () => void | Promise<void>
): Promise<ZrokStatus> => {
    try {
        const confirmed = await updateConfig({ proxy_service: 'Zrok', tunnel_provider: 'zrok' });
        if (!isConfirmedZrokSelection(confirmed)) {
            throw new Error('The server did not confirm the Zrok tunnel selection');
        }
        // The current dashboard waits for boot-scoped config authority here. Do not start a
        // public share merely because the unversioned POST response confirmed its own fields.
        await onSelectionAuthoritative();
    } catch {
        throw new ZrokActivationError('selection_failed');
    }

    let status: ZrokStatus;
    try {
        status = await adminContractClient.startZrok();
    } catch (error) {
        if (hasErrorType(error, 'zrok_timeout_stop_unconfirmed')) {
            throw new ZrokActivationError('shutdown_unconfirmed');
        }
        throw new ZrokActivationError('start_failed');
    }
    if (status.readiness === 'ready') return status;
    if (status.readiness === 'unavailable') {
        throw new ZrokActivationError('binary_unavailable');
    }
    if (status.readiness === 'timed_out') {
        throw new ZrokActivationError('readiness_timeout');
    }
    if (status.readiness === 'disabled') {
        throw new ZrokActivationError('disabled');
    }
    if (status.readiness === 'stopped') {
        throw new ZrokActivationError('stopped');
    }
    throw new ZrokActivationError('share_failed');
};

let zrokProfileActivationTask: Promise<ZrokStatus> | null = null;

export const activateZrokProfile = (
    onSelectionAuthoritative: () => void | Promise<void>
): Promise<ZrokStatus> => {
    if (zrokProfileActivationTask) return zrokProfileActivationTask;

    // Install the shared owner before any config or bridge work can begin. Concurrent callers,
    // including a remounted dialog, join the first attempt and cannot replace its authority callback.
    const task = Promise.resolve().then(() => performZrokProfileActivation(onSelectionAuthoritative));
    zrokProfileActivationTask = task;
    void task.then(
        () => {
            if (zrokProfileActivationTask === task) zrokProfileActivationTask = null;
        },
        () => {
            if (zrokProfileActivationTask === task) zrokProfileActivationTask = null;
        }
    );
    return task;
};

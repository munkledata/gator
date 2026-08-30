import { ApiError } from 'lib/apiClient';
import { adminContractClient } from 'lib/adminContractClient';
import type { SetFcmServiceAccountInput } from '@bluebubbles/admin-contract';
import { showErrorToast, showSuccessToast } from '../utils/ToastUtils';

/**
 * Upload the Firebase service-account JSON to the server, enabling FCM HTTP v1 push.
 * The private key is persisted only on the server (config DB) and is never echoed
 * back over the authenticated API.
 */
export const saveFcmServiceAccount = async (input: SetFcmServiceAccountInput): Promise<boolean> => {
    try {
        await adminContractClient.setFcmServiceAccount(input);
        showSuccessToast({ id: 'fcm', description: 'Firebase service account saved — push notifications are enabled!' });
        return true;
    } catch (error: unknown) {
        showErrorToast({
            id: 'fcm',
            description: error instanceof ApiError
                ? error.message
                : 'Failed to save the service account. Try again.'
        });
        return false;
    }
};

/** Remove the stored service account and disable FCM push. */
export const clearFcmConfiguration = async (): Promise<boolean> => {
    try {
        await adminContractClient.clearFcmServiceAccount();
        showSuccessToast({ id: 'fcm', description: 'Cleared Firebase configuration.' });
        return true;
    } catch (error: unknown) {
        showErrorToast({
            id: 'fcm',
            description: error instanceof ApiError
                ? error.message
                : 'Failed to clear Firebase configuration. Try again.'
        });
        return false;
    }
};

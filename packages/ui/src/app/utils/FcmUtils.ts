import {
    parseFcmServiceAccountCredential,
    type SetFcmServiceAccountInput
} from '@bluebubbles/admin-contract';

export { FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES } from '@bluebubbles/admin-contract';

/**
 * Parse a Firebase **service account** JSON (the file from Firebase console →
 * Project settings → Service accounts → "Generate new private key"). This is the
 * only thing the server needs to send via FCM HTTP v1 — the legacy dual-upload flow
 * (a separate `google-services.json` client config + a Google OAuth dance) is gone.
 *
 * The parser bounds the raw file before parsing it and returns only the three
 * credential fields the server accepts. This keeps vendor metadata and malformed
 * aliases out of the privileged bridge request.
 */
export const parseFcmServiceAccountFile = (value: string): SetFcmServiceAccountInput | null => {
    return parseFcmServiceAccountCredential(value);
};

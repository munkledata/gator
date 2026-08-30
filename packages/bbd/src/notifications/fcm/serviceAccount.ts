import { types as utilTypes } from "node:util";
import {
    parseFcmServiceAccountCredential,
    type SetFcmServiceAccountInput
} from "@bluebubbles/admin-contract";

/**
 * The Firebase service-account credentials the FCM HTTP v1 sender needs.
 *
 * This is the JSON you download from the Firebase console
 * (Project settings → Service accounts → Generate new private key). Only three
 * fields matter for sending: the project id (the v1 endpoint path), the client
 * email (the OAuth JWT issuer), and the private key (signs that JWT). We never
 * need the legacy `google-services.json` client config — that was an Android
 * artifact the old dual-upload flow asked for needlessly.
 */
export type FcmServiceAccount = SetFcmServiceAccountInput;

/**
 * Parse a service account from either the raw JSON string or an already-parsed
 * object (the config store round-trips it as an object). Returns `null` for
 * anything that isn't a usable service account, so callers can treat "FCM not
 * configured" and "FCM misconfigured" the same safe way — never throwing.
 */
export function parseServiceAccount(input: unknown): FcmServiceAccount | null {
    if (typeof input === "object" && input !== null && utilTypes.isProxy(input)) return null;
    return parseFcmServiceAccountCredential(input);
}

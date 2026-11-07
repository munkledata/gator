/**
 * Reads a Firebase service-account file the owner picked. The dashboard checks the file before it
 * uploads it, and the daemon uses the same parser for the copy it stores
 * (packages/bbd/src/notifications/fcm/serviceAccount.ts).
 */
import type { SetFcmServiceAccountInput } from "./contracts";
import { hasExactOwnKeys, isBoundedString, isRecord, isString, type RuntimeGuard } from "./guards";

const isSetFcmServiceAccountInput: RuntimeGuard<SetFcmServiceAccountInput> = (
    value
): value is SetFcmServiceAccountInput =>
    isRecord(value) &&
    hasExactOwnKeys(value, ["projectId", "clientEmail", "privateKey"]) &&
    isBoundedString(value.projectId, 256) &&
    isBoundedString(value.clientEmail, 512) &&
    isBoundedString(value.privateKey, 32_768);

export const FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES = 256 * 1024;

type FcmOwnDataValue = { ok: true; value: unknown } | { ok: false };

function fcmOwnDataValue(record: Record<string, unknown>, key: string): FcmOwnDataValue {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { ok: true, value: undefined };
    return Object.hasOwn(descriptor, "value") ? { ok: true, value: descriptor.value } : { ok: false };
}

/** Parse and detach the three credential fields from a Firebase service-account file or record. */
export function parseFcmServiceAccountCredential(input: unknown): SetFcmServiceAccountInput | null {
    try {
        let value = input;
        if (isString(input)) {
            if (
                input.length > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES ||
                new TextEncoder().encode(input).byteLength > FCM_SERVICE_ACCOUNT_FILE_MAX_BYTES ||
                input.trim() === ""
            )
                return null;
            value = JSON.parse(input) as unknown;
        }
        if (!isRecord(value)) return null;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return null;

        const snakeProjectId = fcmOwnDataValue(value, "project_id");
        const camelProjectId = fcmOwnDataValue(value, "projectId");
        const snakeClientEmail = fcmOwnDataValue(value, "client_email");
        const camelClientEmail = fcmOwnDataValue(value, "clientEmail");
        const snakePrivateKey = fcmOwnDataValue(value, "private_key");
        const camelPrivateKey = fcmOwnDataValue(value, "privateKey");
        if (
            !snakeProjectId.ok ||
            !camelProjectId.ok ||
            !snakeClientEmail.ok ||
            !camelClientEmail.ok ||
            !snakePrivateKey.ok ||
            !camelPrivateKey.ok
        )
            return null;

        const candidate = {
            projectId: snakeProjectId.value ?? camelProjectId.value,
            clientEmail: snakeClientEmail.value ?? camelClientEmail.value,
            privateKey: snakePrivateKey.value ?? camelPrivateKey.value
        };
        return isSetFcmServiceAccountInput(candidate) ? candidate : null;
    } catch {
        return null;
    }
}

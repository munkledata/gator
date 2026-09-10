/**
 * Browser-safe capabilities that a locally approved device credential may carry.
 *
 * Keep this list deliberately small. A daemon operation that does not name one of these scopes is
 * unavailable to device credentials by default; the shared-password and local dashboard migration
 * paths remain separate authorities.
 */
export const DEVICE_CREDENTIAL_SCOPE_VALUES = [
    "server:read",
    "messages:read",
    "messages:write",
    "push:self",
    "personal-data:read",
    "client-state:read-write",
    "error-reports:write"
] as const;

export type DeviceCredentialScope = (typeof DEVICE_CREDENTIAL_SCOPE_VALUES)[number];

/** Reserved wire format for a 256-bit per-device bearer. */
export const DEVICE_CREDENTIAL_TOKEN_PREFIX = "bbd_device_v1_";
const DEVICE_CREDENTIAL_TOKEN_PATTERN = /^bbd_device_v1_[A-Za-z0-9_-]{43}$/;

export function isDeviceCredentialToken(value: unknown): value is string {
    return typeof value === "string" && DEVICE_CREDENTIAL_TOKEN_PATTERN.test(value);
}

/** The ordinary first-party client profile; administrative capabilities are intentionally absent. */
export const DEFAULT_DEVICE_CREDENTIAL_SCOPES: readonly DeviceCredentialScope[] =
    DEVICE_CREDENTIAL_SCOPE_VALUES;

const DEVICE_CREDENTIAL_SCOPE_SET: ReadonlySet<string> = new Set(DEVICE_CREDENTIAL_SCOPE_VALUES);

export function isDeviceCredentialScope(value: unknown): value is DeviceCredentialScope {
    return typeof value === "string" && DEVICE_CREDENTIAL_SCOPE_SET.has(value);
}

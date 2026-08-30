import type { DeviceCredentialScope } from "@bluebubbles/admin-contract";

export interface DeviceAuthPrincipal {
    readonly kind: "device";
    readonly credentialId: string;
    readonly deviceId: string;
    readonly scopes: readonly DeviceCredentialScope[];
}

export type AuthPrincipal =
    | { readonly kind: "shared-password" }
    | DeviceAuthPrincipal
    | { readonly kind: "ui-session" }
    | { readonly kind: "local-admin" }
    | { readonly kind: "download-grant" };

export type DevicePrincipalAuthorization = "ok" | "unauthorized" | "insufficient_scope";

/** Narrow credential authority consumed by transports and operation execution. */
export interface DeviceCredentialAuthority {
    authenticate(token: string | undefined): {
        credentialId: string;
        deviceId: string;
        scopes: readonly DeviceCredentialScope[];
    } | null;
    authorize(
        identity: Pick<DeviceAuthPrincipal, "credentialId" | "deviceId">,
        requiredScopes: readonly DeviceCredentialScope[]
    ): { result: DevicePrincipalAuthorization };
}

export function isDeviceAuthPrincipal(principal: AuthPrincipal | undefined): principal is DeviceAuthPrincipal {
    return principal?.kind === "device";
}

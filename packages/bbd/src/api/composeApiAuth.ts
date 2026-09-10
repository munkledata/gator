import { RateLimiter } from "./auth";
import type { AuthConfig } from "./execute";
import type { DeviceCredentialAuthority } from "./authPrincipal";
import type { SharedPasswordVerification } from "./sharedPasswordAuthority";

export interface ApiAuthCompositionOptions {
    /** Read on every authentication attempt so a live password rotation revokes the old value. */
    readPassword: () => string;
    verifySharedPassword?: (presented: string | undefined) => Promise<SharedPasswordVerification>;
    localToken?: string;
    uiSessionToken?: string;
    legacyQueryAuth?: boolean;
    deviceCredentials?: DeviceCredentialAuthority;
}

/** Compose one live credential view and one brute-force budget shared by every listener. */
export function composeApiAuth(options: ApiAuthCompositionOptions): AuthConfig {
    return {
        get password(): string {
            return options.readPassword();
        },
        localToken: options.localToken,
        uiSessionToken: options.uiSessionToken,
        legacyQueryAuth: options.legacyQueryAuth ?? false,
        verifySharedPassword: options.verifySharedPassword,
        deviceCredentials: options.deviceCredentials,
        rateLimiter: new RateLimiter()
    };
}

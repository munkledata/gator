import { RateLimiter } from "./auth";
import type { AuthConfig } from "./execute";
import type { DeviceCredentialAuthority } from "./authPrincipal";
import type { SharedPasswordVerification } from "./sharedPasswordAuthority";

export interface ApiAuthCompositionOptions {
    /** Read on every authentication attempt so a live password rotation revokes the old value. */
    readPassword: () => string;
    verifySharedPassword?: (presented: string | undefined) => Promise<SharedPasswordVerification>;
    readSharedPasswordGeneration?: () => number | undefined;
    localToken?: string;
    uiSessionToken?: string;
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
        verifySharedPassword: options.verifySharedPassword,
        get sharedPasswordGeneration(): number | undefined {
            return options.readSharedPasswordGeneration?.();
        },
        deviceCredentials: options.deviceCredentials,
        rateLimiter: new RateLimiter()
    };
}

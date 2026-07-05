import { apiClient } from 'lib/apiClient';

/** The `/api/v1/rcs/status` shape (bridge liveness — drives the page's top-level state). */
export interface RcsStatus {
    enabled: boolean;
    running: boolean;
    paired: boolean;
    connected: boolean;
    state: string;
    phoneID?: string;
    phoneResponding?: boolean;
    browserActive?: boolean;
    error?: string;
}

/** The `/api/v1/rcs/pair/status` shape (Gaia pairing state machine + confirmation emoji). */
export interface RcsPairStatus {
    // idle | awaiting_cookies | pairing | awaiting_emoji | paired | failed | disabled
    state: string;
    emoji?: string;
    error?: string;
    started?: boolean;
}

export const getRcsStatus = (): Promise<RcsStatus> => apiClient.request<RcsStatus>('GET', '/api/v1/rcs/status');

export const getRcsPairStatus = (): Promise<RcsPairStatus> =>
    apiClient.request<RcsPairStatus>('GET', '/api/v1/rcs/pair/status');

export const startRcsPairing = (cookies: string): Promise<RcsPairStatus> =>
    apiClient.request<RcsPairStatus>('POST', '/api/v1/rcs/pair/start', { cookies });

export const unpairRcs = (): Promise<{ unpaired: boolean }> =>
    apiClient.request<{ unpaired: boolean }>('POST', '/api/v1/rcs/unpair');

/**
 * Refresh an EXPIRED session's Google cookies WITHOUT re-pairing (libgm v0.6.0+). Used by the
 * "Session expired — re-authenticate" panel when the bridge is paired but disconnected. The
 * sidecar reconnects asynchronously, so the page re-polls `rcs-status` for the settled state.
 */
export const reauthRcsCookies = (cookies: string): Promise<{ reauthed: boolean; connected?: boolean }> =>
    apiClient.request<{ reauthed: boolean; connected?: boolean }>('POST', '/api/v1/rcs/reauth-cookies', { cookies });

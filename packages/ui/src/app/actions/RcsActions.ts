import { adminContractClient } from 'lib/adminContractClient';
import type {
    RcsPairStartResult as SharedRcsPairStartResult,
    RcsPairStatusResult,
    RcsReauthCookiesResult,
    RcsStatusResult,
    RcsUnpairResult as SharedRcsUnpairResult
} from '@bluebubbles/admin-contract';

/** The `/api/v1/rcs/status` shape (capability + liveness — drives the page's top-level state). */
export type RcsStatus = RcsStatusResult;

/** The `/api/v1/rcs/pair/status` shape (Gaia pairing state machine + confirmation emoji). */
export type RcsPairStatus = RcsPairStatusResult;
export type RcsPairStartResult = SharedRcsPairStartResult;
export type RcsUnpairResult = SharedRcsUnpairResult;

export const getRcsStatus = (): Promise<RcsStatus> => adminContractClient.getRcsStatus();

export const getRcsPairStatus = (): Promise<RcsPairStatus> =>
    adminContractClient.getRcsPairStatus();

export const startRcsPairing = (cookies: string): Promise<RcsPairStartResult> =>
    adminContractClient.startRcsPairing({ cookies });

export const unpairRcs = (): Promise<RcsUnpairResult> =>
    adminContractClient.unpairRcs();

/**
 * Refresh an EXPIRED session's Google cookies WITHOUT re-pairing (libgm v0.6.0+). Used by the
 * "Session expired — re-authenticate" panel when the bridge is paired but disconnected. The
 * sidecar reconnects asynchronously, so the page re-polls `rcs-status` for the settled state.
 */
export const reauthRcsCookies = (cookies: string): Promise<RcsReauthCookiesResult> =>
    adminContractClient.reauthRcsCookies({ cookies });

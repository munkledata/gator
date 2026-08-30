import { randomBytes } from "node:crypto";
import type { FirebaseSetupState } from "@bluebubbles/admin-contract";
import { safeEqual } from "../../api/auth";
import { generatePkce } from "../../networking/oauthPkce";
import { buildGoogleAuthUrl, exchangeCodeForToken, type OAuthFetch } from "./googleOAuth";
import { provisionFirebase } from "./firebaseProvisioner";
import type { Logger } from "../../core/logger";
import type { HealthStatus } from "../../core/lifecycle";
import { formatSafeErrorMetadata } from "../../core/safeError";

/**
 * Orchestrates the automatic Firebase setup: hand the UI a Google consent URL,
 * capture the redirect (handled by the loopback /oauth/callback route), then exchange
 * the code, provision the project, and persist the resulting service account — pushing
 * status to the UI throughout. Only one flow runs at a time.
 */

export type SetupState = FirebaseSetupState;
export type SetupStatus = SetupState["status"];

export interface FirebaseSetupDeps {
    fetch: OAuthFetch;
    /** Where Google redirects back, e.g. http://127.0.0.1:1234/oauth/callback. */
    redirectUri: string;
    /** Persist the provisioned service account (same path as set-fcm-server). */
    saveServiceAccount: (account: Record<string, unknown>) => Promise<void>;
    /** Push a state update to connected clients. */
    emit: (state: SetupState) => void;
    projectName?: string;
    logger?: Logger;
    /** Injectable clock/TTL for deterministic tests. OAuth flows expire after ten minutes by default. */
    now?: () => number;
    flowTtlMs?: number;
    /** Lifecycle-aware provisioner wait seam. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface PendingFlow {
    verifier: string;
    state: string;
    clientId: string;
    clientSecret?: string;
    expiresAt: number;
}

interface ActiveProvisioning {
    generation: number;
    controller: AbortController;
    pending: PendingFlow;
    task: Promise<void>;
}

const DEFAULT_FLOW_TTL_MS = 10 * 60 * 1_000;
const EXPIRED_FLOW_MESSAGE = "Firebase setup expired — restart setup";
const CANCELLED_FLOW_MESSAGE = "Google sign-in was cancelled or denied.";
const SETUP_FAILED_MESSAGE = "Firebase setup could not complete. Check the local logs and try again.";
const SETUP_BUSY_MESSAGE = "Firebase setup is already in progress. Wait for it to finish.";
const SETUP_UNAVAILABLE_MESSAGE = "Firebase setup is unavailable while the server is stopping.";
const SETUP_STOPPED_MESSAGE = "Firebase setup stopped before completion.";

class FirebaseSetupStoppedError extends Error {}

export class FirebaseSetupService {
    readonly name = "firebase-setup";
    readonly #deps: FirebaseSetupDeps;
    readonly #projectName: string;
    readonly #now: () => number;
    readonly #flowTtlMs: number;
    #state: SetupState = { status: "idle" };
    #pending: PendingFlow | null = null;
    #beginLease: symbol | null = null;
    #active: ActiveProvisioning | null = null;
    #generation = 1;
    #phase: "open" | "stopping" | "stopped" = "open";
    #stopPromise: Promise<void> | null = null;

    constructor(deps: FirebaseSetupDeps) {
        this.#deps = deps;
        this.#projectName = deps.projectName ?? "Gator";
        this.#now = deps.now ?? Date.now;
        this.#flowTtlMs = deps.flowTtlMs ?? DEFAULT_FLOW_TTL_MS;
    }

    getState(): SetupState {
        this.#expirePending();
        return { ...this.#state };
    }

    /** Local setup-admission lifecycle only; this does not claim Google or FCM reachability. */
    health(): HealthStatus {
        if (this.#phase === "open") {
            return {
                ok: true,
                detail: "Firebase setup admission is open",
                classification: { state: "healthy", requirement: "optional" }
            };
        }
        if (this.#phase === "stopping") {
            return {
                ok: false,
                detail: "Firebase setup is stopping",
                classification: { state: "degraded", requirement: "optional" }
            };
        }
        return {
            ok: false,
            detail: "Firebase setup is stopped",
            classification: { state: "unhealthy", requirement: "optional" }
        };
    }

    /** Initially open for direct callers; Supervisor start also permits a clean later lifecycle. */
    start(): void {
        if (this.#phase === "open") return;
        if (this.#phase === "stopping") throw new Error(SETUP_UNAVAILABLE_MESSAGE);
        this.#generation += 1;
        this.#phase = "open";
        this.#stopPromise = null;
        this.#state = { status: "idle" };
    }

    /** Close admission synchronously, erase pending OAuth material, abort, then drain exact work. */
    stop(): Promise<void> {
        if (this.#stopPromise) return this.#stopPromise;
        this.#phase = "stopping";
        this.#beginLease = null;
        const pending = this.#pending;
        this.#pending = null;
        if (pending) this.#eraseFlow(pending);
        const active = this.#active;
        if (active) this.#eraseFlow(active.pending);

        const drained = active ? active.task.then(() => undefined, () => undefined) : Promise.resolve();
        const stopping = drained.then(() => {
            if (this.#stopPromise === stopping && this.#phase === "stopping") this.#phase = "stopped";
        });
        this.#stopPromise = stopping;
        active?.controller.abort();
        return stopping;
    }

    /** Begin a flow: returns the consent URL for the UI to open in the browser. */
    begin(opts: { clientId: string; clientSecret?: string }): { url: string } {
        this.#assertOpen();
        if (this.#beginLease || this.#active) throw new Error(SETUP_BUSY_MESSAGE);
        const lease = Symbol("firebase-setup-begin");
        this.#beginLease = lease;
        try {
            if (!opts.clientId) throw new Error("A Google OAuth client ID is required");
            const { verifier, challenge } = generatePkce();
            const state = randomBytes(16).toString("base64url");
            const pending: PendingFlow = {
                verifier,
                state,
                clientId: opts.clientId,
                clientSecret: opts.clientSecret,
                expiresAt: this.#now() + this.#flowTtlMs
            };
            this.#pending = pending;
            this.#set({ status: "awaiting-consent" });
            this.#assertOpen();
            if (this.#pending !== pending) throw new Error(SETUP_UNAVAILABLE_MESSAGE);
            return {
                url: buildGoogleAuthUrl({
                    clientId: opts.clientId,
                    redirectUri: this.#deps.redirectUri,
                    challenge,
                    state
                })
            };
        } finally {
            if (this.#beginLease === lease) this.#beginLease = null;
        }
    }

    /** Complete a flow from the OAuth callback (code + state). */
    complete(code: string, state: string): Promise<void> {
        this.#assertOpen();
        const pending = this.#consume(state);
        let resolveTask!: () => void;
        let rejectTask!: (error: unknown) => void;
        const task = new Promise<void>((resolve, reject) => {
            resolveTask = resolve;
            rejectTask = reject;
        });
        const active: ActiveProvisioning = {
            generation: this.#generation,
            controller: new AbortController(),
            pending,
            task
        };
        this.#active = active;
        void this.#runProvisioning(code, active).then(resolveTask, rejectTask);
        return task;
    }

    async #runProvisioning(code: string, active: ActiveProvisioning): Promise<void> {
        const pending = active.pending;
        try {
            if (!code) {
                const error = "Authorization was denied or returned no code";
                this.#setActive(active, { status: "error", error });
                throw new Error(error);
            }

            try {
                this.#setActive(active, { status: "provisioning", step: "Exchanging authorization code…" });
                const fetch = this.#activeFetch(active);
                const accessToken = await exchangeCodeForToken({
                    code,
                    verifier: pending.verifier,
                    clientId: pending.clientId,
                    clientSecret: pending.clientSecret,
                    redirectUri: this.#deps.redirectUri,
                    fetch
                });
                this.#assertActive(active);

                const result = await provisionFirebase({
                    accessToken,
                    fetch,
                    projectName: this.#projectName,
                    onProgress: step => this.#setActive(active, { status: "provisioning", step }),
                    sleep: ms => this.#sleep(active, ms)
                });

                this.#assertActive(active);
                await this.#deps.saveServiceAccount(result.serviceAccount);
                this.#assertActive(active);
                this.#setActive(active, { status: "completed", projectId: result.projectId });
            } catch (e) {
                if (!this.#owns(active) || e instanceof FirebaseSetupStoppedError) {
                    // eslint-disable-next-line preserve-caught-error -- Do not expose abort or provider details at this boundary.
                    throw new Error(SETUP_STOPPED_MESSAGE);
                }
                this.#warnSafely("Firebase auto-setup failed", e);
                this.#setActive(active, { status: "error", error: SETUP_FAILED_MESSAGE });
                // eslint-disable-next-line preserve-caught-error -- Do not expose provider or OAuth details at this boundary.
                throw new Error(SETUP_FAILED_MESSAGE);
            }
        } finally {
            this.#eraseFlow(pending);
            if (this.#active === active) this.#active = null;
        }
    }

    /** Validate and consume a state token when the provider reports cancellation/denial. */
    cancel(state: string): void {
        this.#assertOpen();
        this.#consume(state);
        this.#set({ status: "error", error: CANCELLED_FLOW_MESSAGE });
    }

    #consume(state: string): PendingFlow {
        const pending = this.#pending;
        if (!pending) throw new Error("No Firebase setup is in progress");
        if (this.#now() >= pending.expiresAt) {
            this.#pending = null;
            this.#set({ status: "error", error: EXPIRED_FLOW_MESSAGE });
            throw new Error(EXPIRED_FLOW_MESSAGE);
        }
        // Constant-time compare of the CSRF state token (audit S12). A mismatch does
        // not consume the legitimate flow, but every accepted callback does.
        if (!safeEqual(state, pending.state)) throw new Error("OAuth state mismatch — please restart setup");
        this.#pending = null;
        return pending;
    }

    #expirePending(): void {
        if (!this.#pending || this.#now() < this.#pending.expiresAt) return;
        this.#pending = null;
        this.#set({ status: "error", error: EXPIRED_FLOW_MESSAGE });
    }

    #set(state: SetupState): void {
        const nextState = { ...state };
        this.#state = nextState;
        try {
            this.#deps.emit({ ...nextState });
        } catch (error) {
            this.#warnSafely("Firebase setup state observer failed", error);
        }
    }

    #warnSafely(message: string, error: unknown): void {
        try {
            this.#deps.logger?.warn(`${message}; ${formatSafeErrorMetadata(error)}`);
        } catch {
            // Diagnostics must never control setup state or lifecycle ownership.
        }
    }

    #setActive(active: ActiveProvisioning, state: SetupState): void {
        this.#assertActive(active);
        this.#set(state);
        this.#assertActive(active);
    }

    #activeFetch(active: ActiveProvisioning): OAuthFetch {
        return async (url, init) => {
            this.#assertActive(active);
            const signal = AbortSignal.any([init.signal, active.controller.signal]);
            try {
                const response = await this.#deps.fetch(url, { ...init, signal });
                this.#assertActive(active);
                return response;
            } catch (error) {
                this.#assertActive(active);
                throw error;
            }
        };
    }

    async #sleep(active: ActiveProvisioning, ms: number): Promise<void> {
        this.#assertActive(active);
        if (this.#deps.sleep) {
            await this.#deps.sleep(ms, active.controller.signal);
        } else {
            await sleepWithSignal(ms, active.controller.signal);
        }
        this.#assertActive(active);
    }

    #owns(active: ActiveProvisioning): boolean {
        return (
            this.#phase === "open" &&
            this.#active === active &&
            active.generation === this.#generation &&
            !active.controller.signal.aborted
        );
    }

    #assertActive(active: ActiveProvisioning): void {
        if (!this.#owns(active)) throw new FirebaseSetupStoppedError(SETUP_STOPPED_MESSAGE);
    }

    #assertOpen(): void {
        if (this.#phase !== "open") throw new Error(SETUP_UNAVAILABLE_MESSAGE);
    }

    #eraseFlow(flow: PendingFlow): void {
        flow.verifier = "";
        flow.state = "";
        flow.clientId = "";
        flow.clientSecret = undefined;
        flow.expiresAt = 0;
    }
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new FirebaseSetupStoppedError(SETUP_STOPPED_MESSAGE));
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new FirebaseSetupStoppedError(SETUP_STOPPED_MESSAGE));
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

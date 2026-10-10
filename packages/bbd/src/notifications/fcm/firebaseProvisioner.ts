import type { OAuthFetch } from "./googleOAuth";
import { parseServiceAccount } from "./serviceAccount";
import {
    discardOutboundResponse,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout
} from "../../networking/outboundRequest";

/**
 * Drives the Google Cloud / Firebase APIs to provision an FCM-ready project from an
 * OAuth access token, ending with the service-account JSON our HTTP v1 sender uses.
 *
 * Faithful to the legacy server's sequence, trimmed to what FCM v1 sending actually
 * needs: create (or reuse) the project → enable the required Google APIs → addFirebase →
 * find the auto-created `firebase-adminsdk` service account → mint a key. The old
 * extras (Firestore database/rules, the google-services.json Android app config) are
 * dropped — none are required to send a notification. A phone still accepts these pushes
 * only if its app was built from this same Firebase project (see the README's push setup).
 *
 * Everything is fetch-injected and the inter-poll wait is injectable, so the request
 * sequence unit-tests without real network or real time.
 */

const CRM = "https://cloudresourcemanager.googleapis.com/v1";
const SU = "https://serviceusage.googleapis.com/v1";
const FB = "https://firebase.googleapis.com/v1beta1";
const IAM = "https://iam.googleapis.com/v1";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

/** APIs the project needs enabled before addFirebase + key minting. */
const REQUIRED_SERVICES = [
    "cloudresourcemanager.googleapis.com",
    "firebase.googleapis.com",
    "fcm.googleapis.com",
    "iam.googleapis.com"
];

export type ProvisionProgress = (step: string) => void;

export interface ProvisionerDeps {
    accessToken: string;
    fetch: OAuthFetch;
    /** Display name for the project (also the projectId stem), e.g. "Gator". */
    projectName: string;
    onProgress?: ProvisionProgress;
    /** Wait between operation polls (default real). Tests pass a no-op. */
    sleep?: (ms: number) => Promise<void>;
    /** 4-char projectId suffix (default random). Injectable for deterministic tests. */
    suffix?: () => string;
    /** Max poll attempts per long-running operation. */
    pollAttempts?: number;
    pollDelayMs?: number;
    /** Hard wall-clock deadline for each Google API request. */
    requestTimeoutMs?: number;
    /** Maximum response bytes accepted before cancellation. */
    maxResponseBytes?: number;
}

export interface ProvisionResult {
    projectId: string;
    /** The Firebase service-account JSON (project_id, client_email, private_key, …). */
    serviceAccount: Record<string, unknown>;
}

const realSleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const randomSuffix = (): string => Math.random().toString(36).slice(2, 6);

type ProvisionOperation =
    | "project-list"
    | "project-create"
    | "project-create-poll"
    | "service-enable"
    | "service-enable-poll"
    | "firebase-add"
    | "firebase-add-poll"
    | "service-account-list"
    | "service-account-key-create";

/** Marker for reviewed failure text that cannot contain credentials or provider-controlled prose. */
class SafeFirebaseProvisioningError extends Error {
    /**
     * @param status Google's HTTP status when the failure was an HTTP answer, a plain number
     * that formatSafeErrorMetadata logs as status=N.
     */
    constructor(message: string, readonly status?: number) {
        super(message);
    }
}

type ProvisionResponse = Record<string, unknown>;

function invalidResponse(operation: ProvisionOperation): never {
    throw new SafeFirebaseProvisioningError(`Firebase provisioning response was invalid; operation=${operation}`);
}

function asResponse(value: unknown, operation: ProvisionOperation): ProvisionResponse {
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalidResponse(operation);
    return value as ProvisionResponse;
}

function hasOwn(response: ProvisionResponse, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(response, key);
}

function optionalString(
    response: ProvisionResponse,
    key: string,
    operation: ProvisionOperation
): string | undefined {
    if (!hasOwn(response, key)) return undefined;
    const value = response[key];
    if (typeof value !== "string") invalidResponse(operation);
    return value;
}

function optionalNonEmptyString(
    response: ProvisionResponse,
    key: string,
    operation: ProvisionOperation
): string | undefined {
    const value = optionalString(response, key, operation);
    if (value !== undefined && value.length === 0) invalidResponse(operation);
    return value;
}

function listedProjectId(response: ProvisionResponse): string | undefined {
    if (!hasOwn(response, "projects")) return undefined;
    const projects = response["projects"];
    if (!Array.isArray(projects)) invalidResponse("project-list");
    if (projects.length === 0) return undefined;
    const project = asResponse(projects[0], "project-list");
    return optionalNonEmptyString(project, "projectId", "project-list") ?? invalidResponse("project-list");
}

function listedFirebaseServiceAccountId(response: ProvisionResponse): string | undefined {
    if (!hasOwn(response, "accounts")) return undefined;
    const accounts = response["accounts"];
    if (!Array.isArray(accounts)) invalidResponse("service-account-list");
    for (const value of accounts) {
        const account = asResponse(value, "service-account-list");
        const displayName = optionalString(account, "displayName", "service-account-list");
        if (displayName === undefined || !displayName.includes("firebase-adminsdk")) continue;
        return optionalNonEmptyString(account, "uniqueId", "service-account-list") ??
            invalidResponse("service-account-list");
    }
    return undefined;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function safeHttpStatus(status: number): number | undefined {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

export async function provisionFirebase(deps: ProvisionerDeps): Promise<ProvisionResult> {
    try {
        return await runProvisioning(deps);
    } catch (error) {
        if (error instanceof SafeFirebaseProvisioningError) throw error;
        throw new SafeFirebaseProvisioningError("Firebase provisioning failed; details=omitted");
    }
}

async function runProvisioning(deps: ProvisionerDeps): Promise<ProvisionResult> {
    const fetch = deps.fetch;
    const sleep = deps.sleep ?? realSleep;
    const suffix = deps.suffix ?? randomSuffix;
    const attempts = boundedInteger(deps.pollAttempts, 60, 1, 120);
    const delayMs = boundedInteger(deps.pollDelayMs, 5000, 0, 60_000);
    const requestTimeoutMs = boundedInteger(deps.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1, 30_000);
    const maxResponseBytes = boundedInteger(deps.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1, DEFAULT_MAX_RESPONSE_BYTES);
    const progress = (s: string): void => deps.onProgress?.(s);

    const api = async (
        operation: ProvisionOperation,
        method: string,
        url: string,
        body?: unknown
    ): Promise<ProvisionResponse> => {
        let text: string;
        try {
            text = await withOutboundTimeout(requestTimeoutMs, async signal => {
                const res = await fetch(url, {
                    method,
                    headers: { Authorization: `Bearer ${deps.accessToken}`, "Content-Type": "application/json" },
                    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                    signal,
                    redirect: "manual"
                });
                if (!res.ok) {
                    const status = safeHttpStatus(res.status);
                    await discardOutboundResponse(res);
                    throw new SafeFirebaseProvisioningError(
                        `Firebase provisioning request failed; operation=${operation}; http_status=${status ?? "invalid"}`,
                        status
                    );
                }
                return readBoundedResponseText(res, maxResponseBytes);
            });
        } catch (error) {
            if (error instanceof SafeFirebaseProvisioningError) throw error;
            throw new SafeFirebaseProvisioningError(
                `Firebase provisioning request failed; operation=${operation}; code=${safeOutboundErrorCode(error)}`
            );
        }
        if (!text) return {};
        let parsed: unknown;
        try {
            parsed = JSON.parse(text) as unknown;
        } catch {
            invalidResponse(operation);
        }
        return asResponse(parsed, operation);
    };

    // Poll a long-running operation resource until done:true (CRM/serviceusage/firebase).
    const pollOperation = async (opUrl: string, operation: ProvisionOperation): Promise<void> => {
        for (let i = 0; i < attempts; i++) {
            const op = await api(operation, "GET", opUrl);
            optionalNonEmptyString(op, "name", operation);
            const done = op["done"];
            if (hasOwn(op, "done") && typeof done !== "boolean") invalidResponse(operation);
            const operationError = op["error"];
            if (hasOwn(op, "error") && operationError !== null) asResponse(operationError, operation);
            if (hasOwn(op, "response") && op["response"] !== null) asResponse(op["response"], operation);
            if (done === true) {
                if (operationError !== undefined && operationError !== null) {
                    throw new SafeFirebaseProvisioningError(`Firebase provisioning operation failed; operation=${operation}`);
                }
                return;
            }
            await sleep(delayMs);
        }
        throw new SafeFirebaseProvisioningError(`Firebase provisioning operation timed out; operation=${operation}`);
    };

    // 1) Reuse an existing active project of this name, else create one.
    progress(`Looking for an existing "${deps.projectName}" project…`);
    const filter = encodeURIComponent(`name:${deps.projectName} AND lifecycleState:ACTIVE`);
    const existing = await api("project-list", "GET", `${CRM}/projects?filter=${filter}`);
    let projectId = listedProjectId(existing);

    if (!projectId) {
        projectId = `${deps.projectName.toLowerCase()}-${suffix()}`;
        progress(`Creating project "${projectId}"…`);
        const op = await api("project-create", "POST", `${CRM}/projects`, { name: deps.projectName, projectId });
        const operationName = optionalNonEmptyString(op, "name", "project-create") ?? invalidResponse("project-create");
        await pollOperation(`${CRM}/${operationName}`, "project-create-poll");
    }

    // 2) Enable the required Google APIs.
    for (const service of REQUIRED_SERVICES) {
        progress(`Enabling ${service}…`);
        const op = await api("service-enable", "POST", `${SU}/projects/${projectId}/services/${service}:enable`);
        const operationName = optionalNonEmptyString(op, "name", "service-enable") ??
            invalidResponse("service-enable");
        // Google answers done:true (for example 'operations/noop.DONE_OPERATION') for an API that
        // is already on; the legacy server also skipped those.
        if (!(op["done"] === true && (op["error"] === undefined || op["error"] === null))) {
            await pollOperation(`${SU}/${operationName}`, "service-enable-poll");
        }
    }

    // 3) Add Firebase to the project (auto-creates the firebase-adminsdk service account).
    progress("Adding Firebase to the project…");
    let fbOp: ProvisionResponse | undefined;
    try {
        fbOp = await api("firebase-add", "POST", `${FB}/projects/${projectId}:addFirebase`);
    } catch (error) {
        // 409 means the project already has Firebase (a reused "Gator" project, or a retry after an
        // earlier run got past this step). If Firebase is not actually ready, step 4's wait for the
        // service account still fails with its fixed error.
        if (!(error instanceof SafeFirebaseProvisioningError && error.status === 409)) throw error;
        progress("Firebase was already added to this project.");
    }
    if (fbOp) {
        const firebaseOperationName = optionalNonEmptyString(fbOp, "name", "firebase-add") ??
            invalidResponse("firebase-add");
        await pollOperation(`${FB}/${firebaseOperationName}`, "firebase-add-poll");
    }

    // 4) Find the auto-created firebase-adminsdk service account.
    progress("Locating the Firebase service account…");
    let accountId: string | undefined;
    for (let i = 0; i < attempts; i++) {
        const list = await api("service-account-list", "GET", `${IAM}/projects/${projectId}/serviceAccounts`);
        accountId = listedFirebaseServiceAccountId(list);
        if (accountId) break;
        await sleep(delayMs);
    }
    if (!accountId) {
        throw new SafeFirebaseProvisioningError("Firebase service account was not created in time");
    }

    // 5) Mint a fresh key without touching keys that may belong to another Gator
    // installation or an operator-managed integration. If Google refuses the create
    // because the account has reached its key quota, propagate that safe failure and
    // let the owner decide which existing key, if any, can be removed.
    progress("Generating a service-account key…");
    const keysUrl = `${IAM}/projects/${projectId}/serviceAccounts/${accountId}/keys`;
    const created = await api("service-account-key-create", "POST", keysUrl);
    if (typeof created.privateKeyData !== "string" || created.privateKeyData.length === 0) {
        throw new SafeFirebaseProvisioningError("Firebase service-account key response was invalid");
    }
    let serviceAccount: Record<string, unknown>;
    try {
        const parsed = JSON.parse(Buffer.from(created.privateKeyData, "base64").toString("utf-8")) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || parseServiceAccount(parsed) === null) {
            throw new Error();
        }
        serviceAccount = parsed as Record<string, unknown>;
    } catch {
        throw new SafeFirebaseProvisioningError("Firebase service-account key response was invalid");
    }

    progress("Key generated.");
    return { projectId, serviceAccount };
}

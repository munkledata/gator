import type { z, ZodType, ZodTypeAny } from "zod";
import type { ValidStatus } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import type { DeviceCredentialScope } from "@bluebubbles/admin-contract";
import type { AuthPrincipal } from "./authPrincipal";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/**
 * What an operation handler receives. The services a handler needs are closed over
 * at definition time (see buildCoreOperations), not reached out of a global — so an
 * operation is a pure function of (ctx, input).
 */
export interface OperationContext {
    logger: Logger;
    /**
     * Normalized network-source key computed by the transport (normally the client IP, with a
     * trusted loopback proxy's final X-Forwarded-For hop resolved). Handlers use this rather than
     * caller-controlled payload data when they need per-source resource limits.
     */
    rateLimitKey: string;
    /** A retained compatibility credential when applicable; raw device bearers are omitted. */
    credential?: string;
    /**
     * The caller came through Electron main's closed privileged proxy (which presented its
     * per-boot local token), not merely through the shared password or renderer UI session. A
     * multiplexing dispatcher uses this to gate destructive sub-commands — see `adminOnly`.
     */
    trusted?: boolean;
    /** Safe authenticated identity metadata. Raw device bearer material is never included. */
    principal?: AuthPrincipal;
    /** Opaque repair lease supplied only by the HTTP adapter; never treated as authentication. */
    repairSnapshotToken?: string;
    /** Set only by the validated lease wrapper, never by client input or a raw header. */
    repairSnapshotProvider?: "imessage";
    /** HTTP-only acknowledgement installed by the adapter after a repair page validates. */
    acknowledgeRepairSnapshotPage?: (token: string) => void;
    /** Register one repair-page effect that runs only after the handler output validates. */
    completeRepairSnapshotPageOnSuccess?: (effect: () => void) => void;
    /** Register one repair-page effect that runs when post-handler output validation fails. */
    cancelRepairSnapshotPageOnFailure?: (effect: () => void) => void;
}

export type OperationErrorStatus = Exclude<ValidStatus, 200 | 201>;

/** A reviewed error response that belongs to an operation's public contract. */
export interface OperationErrorContract {
    readonly status: OperationErrorStatus;
    readonly description: string;
    /** Stable machine-readable error type, when the response supplies one. */
    readonly type?: string;
    readonly retryable?: boolean;
    /** Safe example text. Never put credentials or real user data here. */
    readonly exampleMessage?: string;
    /**
     * Fixed safe detail used when a thrown message is absent or not explicitly allowlisted.
     * This is public API prose, not a template: never include request/provider data.
     */
    readonly fallbackMessage?: string;
    /** Other exact, fixed messages this status/type pair may publish verbatim. */
    readonly additionalPublicMessages?: readonly string[];
}

/**
 * One success example. Both values are checked against the operation's Zod schemas before a
 * strict contract can be generated, so examples cannot silently drift away from runtime behavior.
 */
export interface OperationExample<I = unknown, O = unknown> {
    readonly name: string;
    readonly summary?: string;
    readonly input: I;
    readonly output: O;
}

/** One explicitly documented HTTP header carried outside the transport-neutral operation input. */
export interface OperationHeaderContract {
    readonly name: string;
    readonly description: string;
    readonly schema: ZodTypeAny;
}

export interface OperationRequestHeaderContract extends OperationHeaderContract {
    readonly required: boolean;
}

/**
 * A transport-neutral server operation defined once for shared validation and
 * execution. Fastify exposes every registered descriptor; Socket.IO exposes the
 * eligible compatibility subset and deliberately omits `/api/v1/admin/*` operations.
 * This prevents two implementations from drifting even where policy narrows one
 * transport's surface.
 */
export interface Operation<I = unknown, O = unknown> {
    /** Stable name; also the default Socket.IO event. */
    readonly name: string;
    readonly method: HttpMethod;
    /** REST path, e.g. "/api/v1/ping" (":id" style params allowed). */
    readonly path: string;
    /** Override the Socket.IO event name (defaults to `name`). */
    readonly socketEvent?: string;
    /** This protocol depends on HTTP request metadata and must not be mounted on Socket.IO. */
    readonly restOnly?: boolean;
    /** Reject every HTTP query parameter so sensitive input can be accepted only in the JSON body. */
    readonly rejectHttpQuery?: boolean;
    /** Reject JSON-body keys that duplicate trusted route parameters instead of silently overwriting them. */
    readonly rejectHttpBodyPathParams?: boolean;
    /** Whether the password/token is required. */
    readonly auth: boolean;
    /**
     * Restrict this operation to Electron main's closed privileged proxy (which alone owns the
     * per-boot `x-bbd-local-auth` token), rejecting both shared-password and non-admin renderer
     * session paths. Use only for genuine local-admin operations. Defaults to false.
     */
    readonly adminOnly?: boolean;
    /**
     * Every scope a device bearer must currently hold. Absence is an explicit device denial;
     * shared-password, renderer-session, and local-admin compatibility callers are unchanged.
     */
    readonly deviceScopes?: readonly DeviceCredentialScope[];
    /**
     * HTTP-only escape hatch for the self-revocation endpoint. It may authenticate a durable
     * revoked verifier tombstone solely so a lost successful response can be retried as 200.
     */
    readonly allowRevokedDeviceCredential?: boolean;
    /** Input validation. Use a permissive object schema for "no input". */
    readonly input: ZodType<I>;
    /** Runtime schema for the successful `data` value. */
    readonly outputSchema: ZodType<O>;
    /** Reviewed handler/domain errors beyond the shared auth, validation, and 500 envelopes. */
    readonly errors?: readonly OperationErrorContract[];
    /** Safe request/response examples, validated against `input` and `outputSchema`. */
    readonly examples?: readonly OperationExample<I, O>[];
    /** HTTP-only request headers that are not represented in the operation's JSON/query input. */
    readonly requestHeaders?: readonly OperationRequestHeaderContract[];
    /** Optional headers published on a successful HTTP response. */
    readonly successHeaders?: readonly OperationHeaderContract[];
    /** The single implementation used by every adapter that exposes this operation. */
    readonly handler: (ctx: OperationContext, input: I) => Promise<O> | O;
    readonly summary?: string;
}

/**
 * A fully described operation that is safe to use in strict generated contracts.
 *
 * The schemas are the source of truth for TypeScript inference. In particular, a handler cannot
 * make an incompatible return type appear valid by causing a shared `O` generic to widen to a
 * union. Input schemas may normalize requests, and output schemas may normalize handler results.
 */
export type ContractOperation<
    InputSchema extends ZodTypeAny = ZodTypeAny,
    OutputSchema extends ZodTypeAny = ZodTypeAny
> = Omit<
    Operation<z.output<InputSchema>, z.output<OutputSchema>>,
    "input" | "outputSchema" | "examples" | "handler"
> & {
    readonly input: InputSchema;
    readonly outputSchema: OutputSchema;
    readonly examples?: readonly OperationExample<z.input<InputSchema>, z.input<OutputSchema>>[];
    readonly handler: (
        ctx: OperationContext,
        input: z.output<InputSchema>
    ) => Promise<z.input<OutputSchema>> | z.input<OutputSchema>;
};

interface OperationContractMetadata {
    readonly name: string;
    readonly input: ZodTypeAny;
    readonly outputSchema: ZodTypeAny;
    readonly errors?: readonly OperationErrorContract[];
    readonly examples?: readonly OperationExample[];
}

/**
 * Fail closed when a documented example no longer matches the schemas it claims to demonstrate.
 * The thrown message deliberately contains only operation/example names, never example contents.
 */
export function assertOperationExamples(op: OperationContractMetadata): void {
    void validatedOperationExamples(op);
}

/** Return the canonical values Zod validated, ready to publish as documentation examples. */
export function validatedOperationExamples(op: OperationContractMetadata): OperationExample[] {
    if (!op.examples || op.examples.length === 0) return [];

    const names = new Set<string>();
    const validated: OperationExample[] = [];
    for (const example of op.examples) {
        if (!example.name || names.has(example.name)) {
            throw new Error(`operation "${op.name}" has an empty or duplicate example name`);
        }
        names.add(example.name);
        const input = parseExample(
            op.input,
            example.input,
            `input example "${example.name}" does not match operation "${op.name}"`
        );
        const output = parseExample(
            op.outputSchema,
            example.output,
            `output example "${example.name}" does not match operation "${op.name}"`
        );
        validated.push({ ...example, input, output });
    }
    return validated;
}

/** Validate the small amount of non-schema contract metadata before publishing it. */
export function assertOperationErrorContracts(op: Pick<OperationContractMetadata, "name" | "errors">): void {
    const validStatuses = new Set<number>([400, 401, 403, 404, 409, 413, 500, 503]);
    const typedExamples = new Set<string>();
    for (const error of op.errors ?? []) {
        if (!validStatuses.has(error.status) || error.description.trim().length === 0) {
            throw new Error(`operation "${op.name}" has invalid error metadata`);
        }
        if (error.type !== undefined && !/^[a-z0-9_]{1,64}$/.test(error.type)) {
            throw new Error(`operation "${op.name}" has an invalid error type`);
        }
        if (error.exampleMessage !== undefined && error.exampleMessage.trim().length === 0) {
            throw new Error(`operation "${op.name}" has an empty error example message`);
        }
        if (error.fallbackMessage !== undefined && error.fallbackMessage.trim().length === 0) {
            throw new Error(`operation "${op.name}" has an empty error fallback message`);
        }
        const publicMessages = [
            ...(error.exampleMessage === undefined ? [] : [error.exampleMessage]),
            ...(error.fallbackMessage === undefined ? [] : [error.fallbackMessage]),
            ...(error.additionalPublicMessages ?? [])
        ];
        const additionalMessages = error.additionalPublicMessages ?? [];
        if (
            publicMessages.some(message => typeof message !== "string" || message.trim().length === 0) ||
            new Set(additionalMessages).size !== additionalMessages.length
        ) {
            throw new Error(`operation "${op.name}" has invalid public error messages`);
        }
        if (error.type !== undefined) {
            const key = `${error.status}:${error.type}`;
            if (typedExamples.has(key)) {
                throw new Error(`operation "${op.name}" has duplicate typed error metadata`);
            }
            typedExamples.add(key);
        }
    }
}

/** Validate HTTP-only header metadata before it is added to the generated public contract. */
export function assertOperationHeaderContracts(
    op: Pick<Operation, "name" | "requestHeaders" | "successHeaders">
): void {
    for (const [kind, headers] of [
        ["request", op.requestHeaders],
        ["success", op.successHeaders]
    ] as const) {
        const names = new Set<string>();
        for (const header of headers ?? []) {
            const name = header.name.toLowerCase();
            if (
                !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
                header.name !== name ||
                header.description.trim().length === 0 ||
                !header.schema ||
                names.has(name)
            ) {
                throw new Error(`operation "${op.name}" has invalid ${kind} header metadata`);
            }
            names.add(name);
        }
    }
}

function parseExample<T>(schema: ZodType<T>, value: unknown, safeError: string): T {
    try {
        const result = schema.safeParse(value);
        if (result.success) return result.data;
    } catch {
        // Async refinements and user callbacks can throw. A documentation example that cannot be
        // checked synchronously is not safe to publish as a verified example.
    }
    throw new Error(safeError);
}

/**
 * Define an operation. Input/output types are inferred locally (so the handler's
 * `input` is typed from the Zod schema), but the result is **type-erased** to
 * `Operation` so heterogeneous operations can live in one registry/array without
 * the handler's contravariant input type fighting the collection.
 */
export function defineOperation<I, O>(op: Operation<I, O>): Operation {
    // Keep a runtime fence for plain JavaScript and deliberately cast callers. TypeScript callers
    // cannot omit the schema, but the registry must not admit a descriptor that cannot validate its
    // successful response.
    if (!op.outputSchema) {
        throw new Error(`operation "${op.name}" requires outputSchema`);
    }
    assertOperationExamples(op);
    assertOperationErrorContracts(op);
    assertOperationHeaderContracts(op);
    return op as unknown as Operation;
}

/** Apply one reviewed device policy to a cohesive operation family without mutating its members. */
export function withDeviceScopes(
    operations: readonly Operation[],
    deviceScopes: readonly DeviceCredentialScope[]
): Operation[] {
    return operations.map(operation => ({ ...operation, deviceScopes }));
}

/** Define a fully typed operation while retaining input/output inference at its declaration. */
export function defineContractOperation<InputSchema extends ZodTypeAny, OutputSchema extends ZodTypeAny>(
    op: ContractOperation<InputSchema, OutputSchema>
): Operation {
    // ContractOperation already types every field against its schemas. Zod 4's ZodTypeAny is
    // ZodType<unknown>, so TypeScript cannot match a generic schema to its own output here.
    return defineOperation(op as unknown as Operation);
}

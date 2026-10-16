import { ResponseMessage, type ValidStatus } from "@bluebubbles/protocol";
import { z, type ZodType } from "zod";
import {
    assertOperationErrorContracts,
    assertOperationHeaderContracts,
    type Operation,
    type OperationErrorContract,
    type OperationExample,
    validatedOperationExamples
} from "./Operation";
import type { OperationRegistry } from "./registry";

export interface OpenApiInfo {
    title: string;
    version: string;
}

type JsonObject = Record<string, unknown>;

interface GenerateOptions {
    strict: boolean;
}

const ERROR_MESSAGES: Record<Exclude<ValidStatus, 200 | 201>, ResponseMessage> = {
    400: ResponseMessage.BAD_REQUEST,
    401: ResponseMessage.UNAUTHORIZED,
    403: ResponseMessage.FORBIDDEN,
    404: ResponseMessage.NOT_FOUND,
    409: ResponseMessage.CONFLICT,
    413: ResponseMessage.PAYLOAD_TOO_LARGE,
    500: ResponseMessage.SERVER_ERROR,
    503: ResponseMessage.SERVICE_UNAVAILABLE
};

const ERROR_DESCRIPTIONS: Record<Exclude<ValidStatus, 200 | 201>, string> = {
    400: "The request did not match the operation input schema.",
    401: "A valid server password or local-admin token is required.",
    403: "The caller is locked out or lacks local-admin access.",
    404: "The requested resource or operation was not found.",
    409: "The request conflicts with existing state.",
    413: "The request body exceeds the supported size.",
    500: "The operation failed or violated its declared response contract.",
    503: "A required service is temporarily unavailable."
};

/**
 * Generate a schema-complete OpenAPI document. This is deliberately strict: publishing fails when
 * even one registered operation lacks an output contract, so a partial document cannot be
 * mistaken for the complete API. Error responses cover the shared execution errors plus any
 * operation-specific errors declared in `Operation.errors`.
 */
export function generateOpenApi(registry: OperationRegistry, info: OpenApiInfo): Record<string, unknown> {
    return generate(registry, info, { strict: true });
}

/**
 * Compatibility inspection aid with relaxed input/path projection. Successful responses still use
 * the required operation output schema; never publish this relaxed document as the complete API.
 */
export function generatePartialOpenApi(registry: OperationRegistry, info: OpenApiInfo): Record<string, unknown> {
    return generate(registry, info, { strict: false });
}

function generate(registry: OperationRegistry, info: OpenApiInfo, options: GenerateOptions): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};

    for (const op of registry.all()) {
        assertOperationErrorContracts(op);
        assertOperationHeaderContracts(op);
        const examples = validatedOperationExamples(op);

        const pathParameterNames = routeParameterNames(op.path);
        const path = op.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        const method = op.method.toLowerCase();
        const entry = (paths[path] ??= {});
        if (entry[method]) {
            throw new Error(`duplicate HTTP contract: ${op.method} ${op.path}`);
        }

        const inputSchema = schemaForOpenApi(op.input);
        const request = requestContract(op, inputSchema, pathParameterNames, examples, options.strict);
        const operationObject: JsonObject = {
            operationId: op.name,
            summary: op.summary ?? op.name,
            security: securityFor(op),
            responses: responsesFor(op, examples),
            ...request
        };
        entry[method] = operationObject;
    }

    return {
        // Zod's `openapi-3.0` target emits OpenAPI 3.0 Schema Objects (`nullable`, boolean
        // exclusiveMinimum, etc.). Claiming 3.1 would give those keywords different JSON Schema
        // semantics, so stay honest about the dialect until the document moves to 3.1.
        openapi: "3.0.3",
        info,
        ...(options.strict ? {} : { "x-gator-partial-contract": true }),
        paths,
        components: {
            securitySchemes: {
                bearerAuth: {
                    type: "http",
                    scheme: "bearer",
                    description: "Place the configured server password in the Authorization header."
                },
                localAdmin: {
                    type: "apiKey",
                    in: "header",
                    name: "x-bbd-local-auth",
                    description: "Per-boot token owned only by Electron main's privileged local proxy."
                },
                downloadGrant: {
                    type: "apiKey",
                    in: "query",
                    name: "downloadGrant",
                    description: "A 120-second grant scoped to the exact concealed read route and resource."
                }
            },
            schemas: {
                ResponseError: {
                    type: "object",
                    required: ["message"],
                    properties: {
                        type: { type: "string" },
                        message: { type: "string" },
                        retryable: { type: "boolean" }
                    },
                    additionalProperties: false
                }
            }
        }
    };
}

function securityFor(op: Operation): JsonObject[] {
    if (op.adminOnly) return [{ localAdmin: [] }];
    if (!op.auth) return [];
    // Separate objects express OpenAPI's OR semantics: either credential is sufficient.
    return [{ bearerAuth: [] }, { localAdmin: [] }];
}

function requestContract(
    op: Operation,
    inputSchema: JsonObject,
    pathParameterNames: readonly string[],
    examples: readonly OperationExample[],
    strict: boolean
): JsonObject {
    const objectSchema = asObjectSchema(inputSchema);
    if (pathParameterNames.length > 0 && !objectSchema && strict) {
        throw new Error(`operation "${op.name}" needs an object input schema for its path parameters`);
    }

    const properties = objectSchema?.properties ?? {};
    const required = new Set(objectSchema?.required ?? []);
    const parameters: JsonObject[] = [];

    for (const name of pathParameterNames) {
        const schema = properties[name];
        if (!schema && strict) {
            throw new Error(`operation "${op.name}" path parameter "${name}" is absent from its input schema`);
        }
        parameters.push({
            name,
            in: "path",
            required: true,
            schema: schema ?? { type: "string" },
            ...parameterExamples(examples, name)
        });
    }

    for (const header of op.requestHeaders ?? []) {
        parameters.push({
            name: header.name,
            in: "header",
            required: header.required,
            description: header.description,
            schema: schemaForOpenApi(header.schema)
        });
    }

    const pathNames = new Set(pathParameterNames);
    if (op.method === "GET" || op.method === "DELETE") {
        if (!objectSchema && strict) {
            throw new Error(`operation "${op.name}" needs an object input schema for query parameters`);
        }
        for (const [name, schema] of Object.entries(properties)) {
            if (pathNames.has(name)) continue;
            parameters.push({
                name,
                in: "query",
                required: required.has(name),
                schema,
                ...parameterExamples(examples, name)
            });
        }
        return parameters.length > 0 ? { parameters } : {};
    }

    const bodySchema = objectSchema ? withoutProperties(inputSchema, pathNames) : inputSchema;
    const bodyProperties = asObjectSchema(bodySchema)?.properties;
    const permitsUnnamedProperties = bodySchema["additionalProperties"] !== false;
    const hasBody = objectSchema
        ? Object.keys(bodyProperties ?? {}).length > 0 || permitsUnnamedProperties
        : true;
    if (hasBody) {
        const requestExamples = bodyExamples(examples, pathNames);
        return {
            ...(parameters.length > 0 ? { parameters } : {}),
            requestBody: {
                required: (asObjectSchema(bodySchema)?.required.length ?? 0) > 0,
                content: {
                    "application/json": {
                        schema: bodySchema,
                        ...(Object.keys(requestExamples).length > 0 ? { examples: requestExamples } : {})
                    }
                }
            }
        };
    }
    return parameters.length > 0 ? { parameters } : {};
}

interface ObjectSchemaParts {
    properties: Record<string, JsonObject>;
    required: string[];
}

function asObjectSchema(schema: JsonObject): ObjectSchemaParts | null {
    const rawProperties = schema["properties"];
    if (schema["type"] !== "object" || !isObject(rawProperties)) return null;
    const properties: Record<string, JsonObject> = {};
    for (const [name, value] of Object.entries(rawProperties)) {
        if (isObject(value)) properties[name] = value;
    }
    const required = Array.isArray(schema["required"])
        ? schema["required"].filter((value): value is string => typeof value === "string")
        : [];
    return { properties, required };
}

function withoutProperties(schema: JsonObject, excluded: ReadonlySet<string>): JsonObject {
    const objectSchema = asObjectSchema(schema);
    if (!objectSchema) return schema;
    const properties = Object.fromEntries(
        Object.entries(objectSchema.properties).filter(([name]) => !excluded.has(name))
    );
    const required = objectSchema.required.filter(name => !excluded.has(name));
    const result: JsonObject = { ...schema, properties };
    if (required.length > 0) result["required"] = required;
    else delete result["required"];
    return result;
}

function routeParameterNames(path: string): string[] {
    return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map(match => match[1]!);
}

function parameterExamples(operationExamples: readonly OperationExample[], property: string): JsonObject {
    const examples: JsonObject = {};
    for (const example of operationExamples) {
        if (!isObject(example.input) || !(property in example.input)) continue;
        examples[example.name] = {
            ...(example.summary ? { summary: example.summary } : {}),
            value: example.input[property]
        };
    }
    return Object.keys(examples).length > 0 ? { examples } : {};
}

function bodyExamples(operationExamples: readonly OperationExample[], pathNames: ReadonlySet<string>): JsonObject {
    const examples: JsonObject = {};
    for (const example of operationExamples) {
        const value = isObject(example.input)
            ? Object.fromEntries(Object.entries(example.input).filter(([name]) => !pathNames.has(name)))
            : example.input;
        examples[example.name] = {
            ...(example.summary ? { summary: example.summary } : {}),
            value
        };
    }
    return examples;
}

function responsesFor(op: Operation, examples: readonly OperationExample[]): JsonObject {
    const responses: JsonObject = {
        "200": successResponse(op, examples)
    };
    const errors = new Map<Exclude<ValidStatus, 200 | 201>, OperationErrorContract[]>();

    addDefaultError(errors, 400);
    addDefaultError(errors, 500);
    if (op.auth) {
        addDefaultError(errors, 401);
    }
    if (op.auth || op.adminOnly) {
        addDefaultError(errors, 403);
    }
    for (const error of op.errors ?? []) {
        const entries = errors.get(error.status) ?? [];
        entries.push(error);
        errors.set(error.status, entries);
    }

    for (const [status, contracts] of [...errors.entries()].sort(([left], [right]) => left - right)) {
        responses[String(status)] = errorResponse(status, contracts);
    }
    return responses;
}

function addDefaultError(
    errors: Map<Exclude<ValidStatus, 200 | 201>, OperationErrorContract[]>,
    status: Exclude<ValidStatus, 200 | 201>
): void {
    if (!errors.has(status)) errors.set(status, []);
}

function successResponse(op: Operation, operationExamples: readonly OperationExample[]): JsonObject {
    const examples: JsonObject = {};
    for (const example of operationExamples) {
        examples[example.name] = {
            ...(example.summary ? { summary: example.summary } : {}),
            value: { status: 200, message: ResponseMessage.SUCCESS, data: example.output }
        };
    }
    const headers = Object.fromEntries(
        (op.successHeaders ?? []).map(header => [
            header.name,
            { description: header.description, schema: schemaForOpenApi(header.schema) }
        ])
    );
    return {
        description: "Success",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        content: {
            "application/json": {
                schema: {
                    type: "object",
                    required: ["status", "message", "data"],
                    properties: {
                        status: { type: "integer", enum: [200] },
                        message: { type: "string", enum: [ResponseMessage.SUCCESS] },
                        data: schemaForOpenApi(op.outputSchema)
                    },
                    additionalProperties: false
                },
                ...(Object.keys(examples).length > 0 ? { examples } : {})
            }
        }
    };
}

function errorResponse(
    status: Exclude<ValidStatus, 200 | 201>,
    contracts: readonly OperationErrorContract[]
): JsonObject {
    const descriptions = [ERROR_DESCRIPTIONS[status], ...contracts.map(contract => contract.description)];
    const examples: JsonObject = {};
    for (const [index, contract] of contracts.entries()) {
        if (!contract.exampleMessage && !contract.type && contract.retryable === undefined) continue;
        const key = contract.type ?? `error-${index + 1}`;
        examples[key] = {
            value: {
                status,
                message: ERROR_MESSAGES[status],
                error: {
                    ...(contract.type ? { type: contract.type } : {}),
                    message: contract.exampleMessage ?? contract.description,
                    ...(contract.retryable === undefined ? {} : { retryable: contract.retryable })
                }
            }
        };
    }
    return {
        description: [...new Set(descriptions)].join(" "),
        content: {
            "application/json": {
                schema: {
                    type: "object",
                    required: ["status", "message"],
                    properties: {
                        status: { type: "integer", enum: [status] },
                        message: { type: "string", enum: [ERROR_MESSAGES[status]] },
                        error: { $ref: "#/components/schemas/ResponseError" }
                    },
                    additionalProperties: false
                },
                ...(Object.keys(examples).length > 0 ? { examples } : {})
            }
        }
    };
}

/** Convert a runtime Zod contract into the OpenAPI 3.0 Schema Object used by this document. */
export function schemaForOpenApi(schema: ZodType): JsonObject {
    return toOpenApiSchema(schema);
}

function toOpenApiSchema(schema: z.core.$ZodType): JsonObject {
    // "input" describes what a caller sends, before any transform or preprocess step runs.
    // "inline" writes every shared schema out in full instead of linking to a definition.
    // "any" turns a type JSON Schema cannot express into an open schema instead of throwing.
    return z.toJSONSchema(schema, {
        target: "openapi-3.0",
        io: "input",
        reused: "inline",
        unrepresentable: "any",
        override: keepPublishedShape
    }) as JsonObject;
}

/**
 * Keep four shapes this document has always published, where Zod 4's converter would drop
 * information or write something invalid:
 * - an object that drops unknown keys says `additionalProperties: false` and one that keeps them
 *   says `true` (Zod 4 leaves the first open, which would also give body-less POSTs a request body);
 * - a `z.unknown()` or `z.any()` property is not required, because a missing key passes;
 * - an explicit `a.pipe(b)` lists both sides in `allOf` (Zod 4 writes `a` alone);
 * - an empty tuple gets `items: {}` (Zod 4 writes `anyOf: []`, which is not valid JSON Schema).
 */
function keepPublishedShape({
    zodSchema,
    jsonSchema
}: {
    zodSchema: z.core.$ZodTypes;
    jsonSchema: z.core.JSONSchema.BaseSchema;
}): void {
    const def = zodSchema._zod.def;
    if (def.type === "object") {
        if (!def.catchall) jsonSchema.additionalProperties = false;
        else if (def.catchall._zod.def.type === "unknown") jsonSchema.additionalProperties = true;
        if (Array.isArray(jsonSchema.required)) {
            const required = jsonSchema.required.filter(key => !acceptsMissingKey(def.shape[key]));
            if (required.length > 0) jsonSchema.required = required;
            else delete jsonSchema.required;
        }
    } else if (def.type === "pipe" && !isTransform(def.in) && !isTransform(def.out)) {
        const accepted = { ...jsonSchema };
        for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
        jsonSchema.allOf = [accepted, toOpenApiSchema(def.out)];
    } else if (def.type === "tuple" && def.items.length === 0 && !def.rest) {
        jsonSchema.items = {};
    }
}

function acceptsMissingKey(schema: z.core.$ZodType | undefined): boolean {
    const type = schema?._zod.def.type;
    return type === "unknown" || type === "any";
}

function isTransform(schema: z.core.$ZodType): boolean {
    return schema._zod.traits.has("$ZodTransform");
}

function isObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

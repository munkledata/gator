import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Fastify from "fastify";
import ts from "typescript";
import { z } from "zod";
import { ACCEPTED_CONFIG_PATCH_KEYS, UpdateConfigInputSchema } from "@bluebubbles/admin-contract";
import { MESSAGE_PART_INDEX_MAX } from "@bluebubbles/protocol";
import { defineContractOperation, defineOperation, type Operation } from "../src/api/Operation";
import { ATTACHMENT_TEXT_MAX_UTF8_BYTES } from "../src/api/attachmentUploadRoutes";
import { mountFastify } from "../src/api/fastifyAdapter";
import { generateCompleteOpenApi, MANUAL_ROUTE_CONTRACTS } from "../src/api/manualOpenApi";
import { mountLocalOpenApiDocs, OPEN_API_DOCUMENT_PATH } from "../src/api/openApiDocs";
import { generateOpenApi, generatePartialOpenApi, schemaForOpenApi } from "../src/api/openapi";
import { REPAIR_SNAPSHOT_HEADER, withRepairSnapshotPageFence } from "../src/api/operations/recoveryOperations";
import type { RepairSnapshotFence } from "../src/recovery/RepairSnapshotFence";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { TestBackendHost } from "./support/TestBackendHost";

const info = { title: "Contract Test API", version: "1.0.0" };
const silent = createConsoleLogger("openapi-test", { level: "fatal" });
const PASSWORD = "server-password";
const LOCAL_TOKEN = "local-admin-token";

function contractRegistry(): OperationRegistry {
    return new OperationRegistry().registerAll([
        defineContractOperation({
            name: "get-widget",
            method: "GET",
            path: "/api/v1/widget/:id",
            auth: true,
            input: z.object({
                id: z.string().min(1),
                limit: z.coerce.number().int().min(1).optional(),
                tags: z.array(z.string()).optional()
            }),
            outputSchema: z.object({ widget: z.object({ id: z.string(), name: z.string() }) }),
            errors: [
                {
                    status: 404,
                    description: "No widget has that identifier.",
                    type: "widget_not_found",
                    retryable: false,
                    exampleMessage: "widget not found"
                }
            ],
            examples: [
                {
                    name: "found",
                    summary: "Fetch one widget",
                    input: { id: "widget-1", limit: 5, tags: ["active"] },
                    output: { widget: { id: "widget-1", name: "Example" } }
                }
            ],
            handler: (_ctx, input) => ({ widget: { id: input.id, name: "Example" } })
        }),
        defineContractOperation({
            name: "update-widget",
            method: "PUT",
            path: "/api/v1/widget/:id",
            auth: false,
            adminOnly: true,
            input: z.object({ id: z.string().min(1), name: z.string().min(1), count: z.number().optional() }),
            outputSchema: z.object({ updated: z.boolean() }),
            examples: [
                {
                    name: "rename",
                    input: { id: "widget-1", name: "Renamed", count: 2 },
                    output: { updated: true }
                }
            ],
            handler: () => ({ updated: true })
        }),
        defineContractOperation({
            name: "delete-widget",
            method: "DELETE",
            path: "/api/v1/widget/:id",
            auth: true,
            input: z.object({ id: z.string().min(1), force: z.boolean().optional() }),
            outputSchema: z.object({ removed: z.boolean() }),
            handler: () => ({ removed: true })
        }),
        defineContractOperation({
            name: "public-status",
            method: "GET",
            path: "/api/v1/public-status",
            auth: false,
            input: z.object({}),
            outputSchema: z.object({ ok: z.boolean(), note: z.string().nullable() }),
            handler: () => ({ ok: true, note: null })
        })
    ]);
}

test("repair page contracts publish the optional request token and successful echo header", () => {
    const operation = (name: string, method: "GET" | "POST", path: string, input: z.ZodTypeAny) =>
        defineOperation({
            name,
            method,
            path,
            auth: true,
            input,
            outputSchema: z.object({}).strict(),
            handler: () => ({})
        });
    const registry = new OperationRegistry().registerAll(
        withRepairSnapshotPageFence(
            [
                operation("get-chats", "POST", "/api/v1/chat/query", z.object({}).strict()),
                operation(
                    "get-chat-messages",
                    "GET",
                    "/api/v1/chat/:guid/message",
                    z.object({ guid: z.string() }).strict()
                ),
                operation("get-deleted-messages", "GET", "/api/v1/message/deleted", z.object({}).strict())
            ],
            {} as RepairSnapshotFence
        )
    );
    const document = generateOpenApi(registry, info) as {
        paths: Record<string, Record<string, Record<string, unknown>>>;
    };

    for (const [path, method] of [
        ["/api/v1/chat/query", "post"],
        ["/api/v1/chat/{guid}/message", "get"],
        ["/api/v1/message/deleted", "get"]
    ] as const) {
        const contract = document.paths[path]![method]! as {
            parameters?: Array<Record<string, unknown>>;
            responses: Record<string, { headers?: Record<string, Record<string, unknown>> }>;
        };
        const requestHeader = contract.parameters?.find(
            parameter => parameter["name"] === REPAIR_SNAPSHOT_HEADER && parameter["in"] === "header"
        );
        // Zod 4 also publishes the exact GUID pattern the token is checked against.
        const tokenSchema = { type: "string", format: "uuid", pattern: z.regexes.guid.source };
        assert.deepEqual(requestHeader, {
            name: REPAIR_SNAPSHOT_HEADER,
            in: "header",
            required: false,
            description: "Opaque repair snapshot UUID binding this page to an unchanged crawl.",
            schema: tokenSchema
        });
        assert.deepEqual(contract.responses["200"]?.headers?.[REPAIR_SNAPSHOT_HEADER], {
            description: "Exact repair snapshot UUID echoed only when a token-bound page succeeds.",
            schema: tokenSchema
        });
    }
});

function walkTypeScriptFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const child = `${directory}/${entry.name}`;
        if (entry.isDirectory()) files.push(...walkTypeScriptFiles(child));
        else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(child);
    }
    return files;
}

const DIRECT_ROUTE_METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "all"]);

function unwrapExpression(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isTypeAssertionExpression(current) ||
        ts.isSatisfiesExpression(current)
    ) {
        current = current.expression;
    }
    return current;
}

function staticText(expression: ts.Expression | undefined): string | undefined {
    if (!expression) return undefined;
    const value = unwrapExpression(expression);
    return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const property of object.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const propertyName =
            ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) ? property.name.text : undefined;
        if (propertyName === name) return property.initializer;
    }
    return undefined;
}

function routeMethods(expression: ts.Expression | undefined): string[] {
    if (!expression) return [];
    const value = unwrapExpression(expression);
    const values = ts.isArrayLiteralExpression(value) ? [...value.elements] : [value];
    return values
        .map(entry => staticText(entry))
        .filter((entry): entry is string => entry !== undefined)
        .map(entry => entry.toUpperCase());
}

function isManualApiPath(path: string | undefined): path is string {
    return typeof path === "string" && (path === "/api" || path.startsWith("/api/") || path.startsWith("/oauth/"));
}

/**
 * Find statically-declared Fastify routes independently of the receiver variable's name. AST
 * traversal avoids comment/string false positives and covers both convenience methods and
 * `server.route({ method, url })`. The registry adapter's dynamic `op.method`/`op.path` mount is
 * intentionally ignored; registry completeness is checked separately above.
 */
function mountedManualRoutes(source: string, fileName = "route-source.ts"): Set<string> {
    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const mounted = new Set<string>();

    const add = (method: string, path: string | undefined): void => {
        if (isManualApiPath(path)) mounted.add(`${method.toUpperCase()} ${path}`);
    };
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const registration = node.expression.name.text.toLowerCase();
            if (DIRECT_ROUTE_METHODS.has(registration)) {
                add(registration, staticText(node.arguments[0]));
            } else if (registration === "route") {
                const options = node.arguments[0] ? unwrapExpression(node.arguments[0]) : undefined;
                if (options && ts.isObjectLiteralExpression(options)) {
                    const path = staticText(objectProperty(options, "url"));
                    for (const method of routeMethods(objectProperty(options, "method"))) add(method, path);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return mounted;
}

test("strict OpenAPI derives parameter locations, envelopes, examples, errors, and current auth", () => {
    const doc = generateOpenApi(contractRegistry(), info) as Record<string, any>;
    assert.equal(doc.openapi, "3.0.3");
    assert.equal(doc["x-gator-partial-contract"], undefined);

    assert.deepEqual(doc.components.securitySchemes.bearerAuth, {
        type: "http",
        scheme: "bearer",
        description: "Place the configured server password in the Authorization header."
    });
    assert.deepEqual(doc.components.securitySchemes.localAdmin, {
        type: "apiKey",
        in: "header",
        name: "x-bbd-local-auth",
        description: "Per-boot token owned only by Electron main's privileged local proxy."
    });
    assert.deepEqual(doc.components.securitySchemes.downloadGrant, {
        type: "apiKey",
        in: "query",
        name: "downloadGrant",
        description: "A 120-second grant scoped to the exact concealed read route and resource."
    });
    assert.equal(doc.components.securitySchemes.apiKey, undefined, "query-string passwords are not advertised");

    const get = doc.paths["/api/v1/widget/{id}"].get;
    assert.deepEqual(get.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.equal(get.requestBody, undefined);
    assert.deepEqual(
        get.parameters.map((parameter: Record<string, unknown>) => [parameter.name, parameter.in, parameter.required]),
        [
            ["id", "path", true],
            ["limit", "query", false],
            ["tags", "query", false]
        ]
    );
    assert.equal(get.parameters[0].examples.found.value, "widget-1");
    assert.equal(get.parameters[1].examples.found.value, 5);
    assert.deepEqual(get.parameters[2].examples.found.value, ["active"]);

    const success = get.responses["200"].content["application/json"];
    assert.deepEqual(success.schema.required, ["status", "message", "data"]);
    assert.equal(success.schema.properties.data.properties.widget.properties.id.type, "string");
    assert.deepEqual(success.examples.found.value, {
        status: 200,
        message: "Success",
        data: { widget: { id: "widget-1", name: "Example" } }
    });
    assert.equal(
        get.responses["404"].content["application/json"].schema.properties.error.$ref,
        "#/components/schemas/ResponseError"
    );
    assert.deepEqual(get.responses["404"].content["application/json"].examples.widget_not_found.value, {
        status: 404,
        message: "Not Found",
        error: { type: "widget_not_found", message: "widget not found", retryable: false }
    });

    const update = doc.paths["/api/v1/widget/{id}"].put;
    assert.deepEqual(update.security, [{ localAdmin: [] }]);
    assert.equal(update.responses["401"], undefined);
    assert.ok(update.responses["403"], "admin-only operations advertise the local-admin denial");
    assert.deepEqual(
        update.parameters.map((parameter: Record<string, unknown>) => parameter.name),
        ["id"]
    );
    assert.deepEqual(Object.keys(update.requestBody.content["application/json"].schema.properties).sort(), [
        "count",
        "name"
    ]);
    assert.deepEqual(update.requestBody.content["application/json"].schema.required, ["name"]);
    assert.deepEqual(update.requestBody.content["application/json"].examples.rename.value, {
        name: "Renamed",
        count: 2
    });

    const remove = doc.paths["/api/v1/widget/{id}"].delete;
    assert.equal(remove.requestBody, undefined);
    assert.deepEqual(
        remove.parameters.map((parameter: Record<string, unknown>) => [parameter.name, parameter.in]),
        [
            ["id", "path"],
            ["force", "query"]
        ]
    );
    const publicStatus = doc.paths["/api/v1/public-status"].get;
    assert.deepEqual(publicStatus.security, []);
    assert.equal(
        publicStatus.responses["200"].content["application/json"].schema.properties.data.properties.note.nullable,
        true,
        "the OpenAPI 3.0 document uses the converter's OpenAPI 3.0 nullable keyword"
    );
});

test("update-config OpenAPI publishes exactly the finite top-level patch-key contract", () => {
    const operation = defineContractOperation({
        name: "finite-update-config",
        method: "POST",
        path: "/api/v1/config",
        auth: true,
        adminOnly: true,
        input: UpdateConfigInputSchema,
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => ({ ok: true })
    });
    const doc = generateOpenApi(new OperationRegistry().register(operation), info) as Record<string, any>;
    const schema = doc.paths["/api/v1/config"].post.requestBody.content["application/json"].schema;

    assert.equal(ACCEPTED_CONFIG_PATCH_KEYS.length, 102);
    assert.ok(Array.isArray(schema.allOf), "the raw guard and finite object remain conjunctive");
    const strictConjuncts = schema.allOf.filter(
        (candidate: Record<string, unknown>) =>
            candidate.type === "object" &&
            candidate.additionalProperties === false &&
            candidate.properties !== null &&
            typeof candidate.properties === "object"
    );
    assert.equal(strictConjuncts.length, 1, "one allOf conjunct closes the reviewed patch-key set");
    const strictConjunct = strictConjuncts[0];
    assert.deepEqual(
        schema.allOf.filter((candidate: Record<string, unknown>) => candidate !== strictConjunct),
        [{}],
        "the raw own-key guard contributes only a neutral conjunct and cannot broaden the strict object"
    );
    assert.equal(strictConjunct.required, undefined, "every reviewed config patch key remains optional");
    assert.deepEqual(
        Object.keys(strictConjunct.properties).sort(),
        [...ACCEPTED_CONFIG_PATCH_KEYS].sort(),
        "OpenAPI exposes every and only the reviewed top-level update key"
    );
    for (const rejectedKey of [
        "futureConfigKey",
        "legacy_plugin_value",
        "zrokReservedToken",
        "zrok_reserved_token",
        "__proto__",
        "constructor",
        "prototype"
    ]) {
        assert.equal(Object.hasOwn(strictConjunct.properties, rejectedKey), false, rejectedKey);
    }
});

test("the complete document covers every registry operation and every honest manual route", () => {
    const registry = contractRegistry();
    const doc = generateCompleteOpenApi(registry, info) as Record<string, any>;

    assert.equal(doc["x-gator-document-scope"], "operation-registry-and-reviewed-manual-routes");
    assert.equal(doc["x-gator-docs-hosting"], "local-admin-only on the primary listener");

    for (const operation of registry.all()) {
        const path = operation.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        assert.equal(
            doc.paths[path]?.[operation.method.toLowerCase()]?.operationId,
            operation.name,
            `${operation.method} ${operation.path} is documented from its registry contract`
        );
    }
    for (const route of MANUAL_ROUTE_CONTRACTS) {
        const path = route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        const operation = doc.paths[path]?.[route.method.toLowerCase()];
        assert.equal(operation?.operationId, route.operationId);
        assert.equal(operation?.["x-gator-route-kind"], "manual-fastify");
        assert.equal(operation?.["x-gator-network-scope"], route.networkScope);
    }

    const attachment = doc.paths["/api/v1/attachment/{guid}/download"].get;
    assert.equal(attachment.responses["200"].content["application/octet-stream"].schema.format, "binary");
    assert.ok(attachment.responses["206"], "range responses are explicit");
    assert.ok(attachment.responses["416"], "unsatisfied ranges are explicit");
    assert.equal(attachment.responses["401"], undefined, "concealed reads do not falsely advertise a 401 oracle");

    const grantPaths = [
        "/api/v1/attachment/{guid}/download",
        "/api/v1/attachment/{guid}/metadata",
        "/api/v1/chat/{guid}/background",
        "/api/v1/contact/{id}/avatar",
        "/api/v1/rcs/attachment/{mediaID}/download"
    ];
    const advertisedGrantPaths = Object.entries(doc.paths)
        .filter(([, pathItem]: [string, any]) =>
            pathItem.get?.security?.some((requirement: Record<string, unknown>) => "downloadGrant" in requirement)
        )
        .map(([path]) => path)
        .sort();
    assert.deepEqual(advertisedGrantPaths, grantPaths, "only the five concealed read routes accept download grants");
    for (const path of grantPaths) {
        const operation = doc.paths[path].get;
        assert.deepEqual(operation.security, [{ bearerAuth: [] }, { localAdmin: [] }, { downloadGrant: [] }]);
        const parameter = operation.parameters.find((item: Record<string, unknown>) => item.name === "downloadGrant");
        assert.deepEqual(
            {
                in: parameter?.in,
                required: parameter?.required,
                type: parameter?.schema.type,
                maxLength: parameter?.schema.maxLength
            },
            { in: "query", required: false, type: "string", maxLength: 64 },
            `${path} explicitly documents its scoped grant query parameter`
        );
    }

    const upload = doc.paths["/api/v1/message/attachment/upload"].post;
    assert.deepEqual(upload.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.equal(
        upload.parameters?.some((parameter: Record<string, unknown>) => parameter.name === "downloadGrant") ?? false,
        false,
        "ordinary authenticated routes do not advertise download grants"
    );
    const uploadSchema = upload.requestBody.content["multipart/form-data"].schema;
    assert.equal(uploadSchema.properties.file.format, "binary");
    assert.equal(uploadSchema.properties.text.type, "string");
    assert.equal(uploadSchema.properties.text.minLength, 1);
    assert.equal(uploadSchema.properties.text.maxLength, ATTACHMENT_TEXT_MAX_UTF8_BYTES);
    assert.equal(uploadSchema.properties.selectedMessageGuid.type, "string");
    assert.equal(uploadSchema.properties.selectedMessageGuid.minLength, 1);
    assert.equal(uploadSchema.properties.partIndex.type, "integer");
    assert.equal(uploadSchema.properties.partIndex.minimum, 0);
    assert.equal(uploadSchema.properties.partIndex.maximum, MESSAGE_PART_INDEX_MAX);
    assert.deepEqual(uploadSchema.required.sort(), ["chatGuid", "file"]);
    const uploadResultBranches = upload.responses["200"].content["application/json"].schema.properties.data.anyOf;
    assert.equal(uploadResultBranches.length, 2);
    assert.deepEqual(uploadResultBranches[0].required, ["viaPrivateApi"]);
    assert.deepEqual(uploadResultBranches[1].required, ["guid", "viaPrivateApi", "attemptGuid"]);
    assert.deepEqual(uploadResultBranches[1].properties.viaPrivateApi.enum, [false]);
    assert.equal(uploadResultBranches[1].properties.clientAttemptGeneration.type, "integer");
    assert.deepEqual(doc.components.schemas.ResponseError.properties.requestId, {
        type: "string",
        format: "uuid",
        description: "Opaque correlation ID for an unexpected server error."
    });
    const manualInternalError = upload.responses["500"].content["application/json"].schema.properties.error;
    assert.equal(manualInternalError.properties.requestId.format, "uuid");
    assert.equal(manualInternalError.required.includes("requestId"), false, "the additive field stays optional");

    const groupIcon = doc.paths["/api/v1/chat/{guid}/icon"].post;
    assert.match(groupIcon.responses["400"].description, /RCS chat/);
    assert.deepEqual(groupIcon.responses["400"].content["application/json"].example, {
        status: 400,
        message: "Bad Request",
        error: {
            type: "unsupported_rcs_action",
            retryable: false,
            message: "This action is not supported for RCS."
        }
    });

    const oauth = doc.paths["/oauth/callback"].get;
    assert.deepEqual(oauth.security, []);
    assert.equal(oauth["x-gator-network-scope"], "loopback-oauth-callback");
    assert.ok(oauth.responses["200"].content["text/html"]);

    const docs = doc.paths["/api/v1/openapi.json"].get;
    assert.deepEqual(docs.security, [{ localAdmin: [] }]);
    assert.equal(docs["x-gator-network-scope"], "primary-listener");
    assert.equal(doc.components.securitySchemes.apiKey, undefined);
    assert.doesNotMatch(JSON.stringify(doc), /[?&](?:password|guid|token)=/i);
});

test("manual OpenAPI schemas have a reviewed deterministic snapshot", () => {
    const document = generateCompleteOpenApi(new OperationRegistry(), {
        title: "Manual Route Snapshot",
        version: "1.0.0"
    });
    const digest = createHash("sha256").update(JSON.stringify(document)).digest("hex");
    assert.equal(digest, "a9ca06d8c7fb07d1dd97946a29c7b3bd8e3ef91e20c2f59c50a4070c20b65dc8");
});

test("the complete production OpenAPI document has a reviewed deterministic snapshot", async () => {
    // Served by a real composed daemon, so it covers every registered operation and manual route.
    // To review a deliberate contract change, dump the document before and after the change, diff
    // the two files, and only then update the digest. From packages/bbd:
    //   BBD_OPENAPI_DUMP=/tmp/openapi-before.json npx tsx --test \
    //     --test-name-pattern="complete production OpenAPI" test/openapi.test.ts
    // (use an absolute path: the file is written relative to the test's working directory).
    const host = await TestBackendHost.create();
    try {
        const response = await host.fetch(OPEN_API_DOCUMENT_PATH, {}, "local-admin");
        assert.equal(response.status, 200);
        const document = (await response.json()) as { info: { version: string } };
        // Release builds stamp their version here; the contract itself is what this test pins.
        document.info.version = "pinned";
        const dumpPath = process.env.BBD_OPENAPI_DUMP;
        if (dumpPath) writeFileSync(dumpPath, `${JSON.stringify(document, null, 2)}\n`);
        const digest = createHash("sha256").update(JSON.stringify(document)).digest("hex");
        assert.equal(
            digest,
            "b95d1dca70a2437c32051fd8bf94c1db6c4571de5fa9b92d9b3537862fa0ab61",
            `the published API document changed (digest ${digest}); review a BBD_OPENAPI_DUMP diff before updating it`
        );
    } finally {
        await host.close();
    }
});

test("manual route inventory recognizes generic receivers, object routes, and every registration method", () => {
    const mounted = mountedManualRoutes(`
        genericServer.get("/api/v1/from-generic-receiver", handler);
        renamed.patch('/api/v1/patched', handler);
        gateway.head(\`/api/v1/head-only\`, handler);
        listener.options("/api/v1/preflight", handler);
        catchAll.all("/api/v1/all-methods", handler);
        api.route({
            url: "/oauth/object-callback",
            method: ["GET", "POST"] as const,
            handler
        });
        api.route({ method: "DELETE", handler, url: "/api/v1/object-delete" });
        api.route({ method: dynamicMethod, url: dynamicRegistryPath, handler });
        unrelated.get("/not-an-api-route", handler);
    `);

    assert.deepEqual([...mounted].sort(), [
        "ALL /api/v1/all-methods",
        "DELETE /api/v1/object-delete",
        "GET /api/v1/from-generic-receiver",
        "GET /oauth/object-callback",
        "HEAD /api/v1/head-only",
        "OPTIONS /api/v1/preflight",
        "PATCH /api/v1/patched",
        "POST /oauth/object-callback"
    ]);
});

test("manual route source inventory cannot drift away from the complete document", () => {
    const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
    const files = walkTypeScriptFiles(sourceRoot);
    const mounted = new Set<string>();

    for (const file of files) {
        const source = readFileSync(file, "utf8");
        for (const route of mountedManualRoutes(source, file)) mounted.add(route);
    }

    const documented = new Set(MANUAL_ROUTE_CONTRACTS.map(route => `${route.method} ${route.path}`));
    assert.deepEqual([...mounted].sort(), [...documented].sort());
});

test("the runtime document is local-admin-only and absent from API-only TLS/tunnel listeners", async () => {
    const registry = contractRegistry();
    const auth = { password: PASSWORD, localToken: LOCAL_TOKEN };
    const localUi = Fastify();
    mountFastify(localUi, registry, { logger: silent, auth, allowLocalAdmin: true });
    mountLocalOpenApiDocs(localUi, { registry, info, auth });

    try {
        const anonymous = await localUi.inject({ method: "GET", url: OPEN_API_DOCUMENT_PATH });
        assert.equal(anonymous.statusCode, 401);

        const passwordOnly = await localUi.inject({
            method: "GET",
            url: OPEN_API_DOCUMENT_PATH,
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(passwordOnly.statusCode, 403);
        assert.equal(passwordOnly.json().error.type, "local_admin_required");

        const localAdmin = await localUi.inject({
            method: "GET",
            url: OPEN_API_DOCUMENT_PATH,
            headers: { "x-bbd-local-auth": LOCAL_TOKEN }
        });
        assert.equal(localAdmin.statusCode, 200);
        assert.equal(localAdmin.headers["cache-control"], "no-store");
        assert.equal(localAdmin.json().paths["/api/v1/openapi.json"].get.operationId, "download-local-openapi");
    } finally {
        await localUi.close();
    }

    // backend.ts mounts the same API-only shape for public TLS and the zrok tunnel: operation
    // registry, but no UI-only docs route. The primary-listener capability is rejected before
    // routing; an ordinary authenticated caller then proves that the document itself is absent.
    const apiOnly = Fastify();
    mountFastify(apiOnly, registry, { logger: silent, auth, allowLocalAdmin: false });
    try {
        const rejectedCapability = await apiOnly.inject({
            method: "GET",
            url: OPEN_API_DOCUMENT_PATH,
            headers: { "x-bbd-local-auth": LOCAL_TOKEN }
        });
        assert.equal(rejectedCapability.statusCode, 401);

        const absentDocument = await apiOnly.inject({
            method: "GET",
            url: OPEN_API_DOCUMENT_PATH,
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(absentDocument.statusCode, 404);
    } finally {
        await apiOnly.close();
    }
});

test("published examples are canonical schema output, not unchecked source objects", () => {
    const requestSecret = "strip-this-request-key";
    const responseSecret = "strip-this-response-key";
    const operation = defineContractOperation({
        name: "canonical-example",
        method: "POST",
        path: "/api/v1/canonical-example",
        auth: false,
        input: z.object({ count: z.coerce.number() }),
        outputSchema: z.object({ ok: z.boolean() }),
        examples: [
            {
                name: "normalized",
                input: { count: "7", requestSecret } as unknown as { count: number },
                output: { ok: true, responseSecret } as unknown as { ok: boolean }
            }
        ],
        handler: () => ({ ok: true })
    });

    const doc = generateOpenApi(new OperationRegistry().register(operation), info) as Record<string, any>;
    const endpoint = doc.paths["/api/v1/canonical-example"].post;
    assert.deepEqual(endpoint.requestBody.content["application/json"].examples.normalized.value, { count: 7 });
    assert.deepEqual(endpoint.responses["200"].content["application/json"].examples.normalized.value.data, {
        ok: true
    });
    assert.doesNotMatch(JSON.stringify(doc), /strip-this-(request|response)-key/);
});

test("bare JSON null schemas remain null-only in OpenAPI 3.0", () => {
    assert.deepEqual(
        schemaForOpenApi(
            z
                .object({
                    value: z.null(),
                    nullableText: z.string().nullable(),
                    literalNullText: z.literal("null")
                })
                .strict()
        ),
        {
            type: "object",
            properties: {
                value: {
                    nullable: true,
                    type: "string",
                    enum: [null]
                },
                nullableText: { type: "string", nullable: true },
                literalNullText: { type: "string", enum: ["null"] }
            },
            required: ["value", "nullableText", "literalNullText"],
            additionalProperties: false
        }
    );
});

test("operation definitions fail closed before an output-less descriptor can reach OpenAPI", () => {
    const legacy = {
        name: "legacy-only",
        method: "GET",
        path: "/api/v1/legacy-only",
        auth: false,
        input: z.object({}),
        handler: () => ({ ok: true })
    } as unknown as Operation;

    assert.throws(() => defineOperation(legacy), /operation "legacy-only" requires outputSchema/);
});

test("the explicitly partial generator marks the document while retaining typed success responses", () => {
    const inspected = defineOperation({
        name: "partial-inspection",
        method: "GET",
        path: "/api/v1/partial-inspection/:id",
        auth: true,
        input: z.string(),
        outputSchema: z.object({ inspected: z.boolean() }).strict(),
        handler: () => ({ inspected: true })
    });
    const doc = generatePartialOpenApi(new OperationRegistry().register(inspected), info) as Record<string, any>;

    assert.equal(doc["x-gator-partial-contract"], true);
    const operation = doc.paths["/api/v1/partial-inspection/{id}"].get;
    assert.deepEqual(operation.parameters, [{ name: "id", in: "path", required: true, schema: { type: "string" } }]);
    assert.deepEqual(operation.responses["200"].content["application/json"].schema.properties.data, {
        type: "object",
        properties: { inspected: { type: "boolean" } },
        required: ["inspected"],
        additionalProperties: false
    });
});

test("strict generation rejects path/schema drift and duplicate HTTP contracts", () => {
    const missingPathInput = defineContractOperation({
        name: "missing-path-input",
        method: "GET",
        path: "/api/v1/widgets/:id",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true })
    });
    assert.throws(
        () => generateOpenApi(new OperationRegistry().register(missingPathInput), info),
        /path parameter "id" is absent/
    );

    const first = defineContractOperation({
        name: "duplicate-one",
        method: "GET",
        path: "/api/v1/duplicate",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true })
    });
    const second = defineContractOperation({
        name: "duplicate-two",
        method: "GET",
        path: "/api/v1/duplicate",
        auth: false,
        input: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: () => ({ ok: true })
    });
    assert.throws(
        () => generateOpenApi(new OperationRegistry().registerAll([first, second]), info),
        /duplicate HTTP contract: GET \/api\/v1\/duplicate/
    );
});

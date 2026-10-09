import assert from "node:assert/strict";
import { test } from "node:test";
import {
    AdminDashboardOperations,
    CREATE_WEBHOOK_INPUT_FIXTURE,
    DELETE_WEBHOOK_SUCCESS_FIXTURE,
    LIST_WEBHOOKS_SUCCESS_FIXTURE,
    UPDATED_WEBHOOK_FIXTURE,
    UPDATE_WEBHOOK_INPUT_FIXTURE,
    WEBHOOK_FIXTURE,
    CreateWebhookInputSchema as SharedCreateWebhookInputSchema,
    DeleteWebhookInputSchema,
    DeleteWebhookResultSchema,
    isPublicHttpsUrl,
    ListWebhooksInputSchema as SharedListWebhooksInputSchema,
    ListWebhooksResultSchema as SharedListWebhooksResultSchema,
    UpdateWebhookInputSchema as SharedUpdateWebhookInputSchema,
    WebhookResultSchema as SharedWebhookResultSchema
} from "@bluebubbles/admin-contract";
import Fastify from "fastify";
import { executeOperation } from "../src/api/execute";
import { mountFastify, LOCAL_AUTH_HEADER } from "../src/api/fastifyAdapter";
import { generateOpenApi } from "../src/api/openapi";
import {
    buildWebhookOperations,
    CreateWebhookInputSchema,
    UpdateWebhookInputSchema,
    WebhookResultSchema
} from "../src/api/operations/webhookOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { SecretStorageUnavailableError } from "../src/data/config-db/VaultedConfigStore";
import { InMemoryWebhookStore, type WebhookStore } from "../src/webhooks/Webhook";

const quietLogger = createConsoleLogger("webhook-operations-test", { level: "fatal" });
const PASSWORD = "shared-password";
const LOCAL_TOKEN = "local-webhook-admin-token";
const SECRET = "never-return-this-signing-secret";

test("webhook store uses string ids, numeric timestamps, and true in-place update semantics", async () => {
    const store = new InMemoryWebhookStore({
        genId: () => "webhook-string-id",
        now: () => 1_800_000_000_000
    });
    const created = await store.create({
        url: "https://hooks.example.com/original",
        events: ["new-message"],
        secret: SECRET
    });

    assert.equal(typeof created.id, "string");
    assert.equal(created.id, "webhook-string-id");
    assert.equal(typeof created.createdAt, "number");
    assert.equal(created.createdAt, 1_800_000_000_000);
    assert.equal(await store.update("unknown-webhook", { url: "https://hooks.example.com/missing" }), null);
    assert.equal(await store.delete("unknown-webhook"), false);

    const updated = await store.update(created.id, { url: "https://hooks.example.com/updated" });
    assert.equal(updated?.id, created.id, "an update keeps the original string id");
    assert.equal(updated?.createdAt, created.createdAt, "an update keeps the original timestamp");
    assert.equal(updated?.secret, SECRET, "an omitted secret stays available internally for signing");
    assert.equal((await store.list()).length, 1, "an update never inserts a replacement row");
});

test("webhook URL schemas own the 2048-character bound independently of the shared host policy", () => {
    const urlAt = (length: number): string => {
        const prefix = "https://hooks.example.com/";
        return prefix + "u".repeat(length - prefix.length);
    };
    const atLimit = urlAt(2_048);
    const oneOver = urlAt(2_049);
    assert.equal(isPublicHttpsUrl(atLimit), true);
    assert.equal(isPublicHttpsUrl(oneOver), true, "the shared public-host predicate is length-agnostic");
    assert.equal(CreateWebhookInputSchema.safeParse({ url: atLimit }).success, true);
    assert.equal(CreateWebhookInputSchema.safeParse({ url: oneOver }).success, false);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "webhook-id", url: atLimit }).success, true);
    assert.equal(UpdateWebhookInputSchema.safeParse({ id: "webhook-id", url: oneOver }).success, false);
    assert.equal(
        WebhookResultSchema.safeParse({
            id: "webhook-id",
            url: atLimit,
            events: ["*"],
            createdAt: 1,
            lastUsedAt: null,
            secretConfigured: false
        }).success,
        true
    );
    assert.equal(
        WebhookResultSchema.safeParse({
            id: "webhook-id",
            url: oneOver,
            events: ["*"],
            createdAt: 1,
            lastUsedAt: null,
            secretConfigured: false
        }).success,
        false
    );
});

test("webhook delete uses the exact shared contract and rejects unsafe ids before store effects", async () => {
    const deleted: string[] = [];
    const store: WebhookStore = {
        async create() {
            throw new Error("create is outside this focused delete test");
        },
        async update() {
            return null;
        },
        async list() {
            return [];
        },
        async delete(id) {
            deleted.push(id);
            return id !== "missing";
        },
        async markUsed() {
            throw new Error("markUsed is outside this focused delete test");
        }
    };
    const operation = buildWebhookOperations({ store }).find(candidate => candidate.name === "delete-webhook")!;

    assert.equal(operation.name, AdminDashboardOperations.deleteWebhook.name);
    assert.equal(operation.method, AdminDashboardOperations.deleteWebhook.method);
    assert.equal(operation.path, AdminDashboardOperations.deleteWebhook.path);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(operation.input, DeleteWebhookInputSchema);
    assert.equal(operation.input, AdminDashboardOperations.deleteWebhook.inputSchema);
    assert.equal(operation.outputSchema, DeleteWebhookResultSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.deleteWebhook.outputSchema);
    assert.deepEqual(operation.examples?.[0]?.output, DELETE_WEBHOOK_SUCCESS_FIXTURE);
    assert.deepEqual(operation.errors, [
        {
            status: 404,
            description: "No webhook has that identifier.",
            type: "webhook_not_found",
            retryable: false,
            exampleMessage: "no such webhook"
        }
    ]);

    const context = { logger: quietLogger, rateLimitKey: "local-test" };
    const auth = { password: PASSWORD };
    const id = "legacy.webhook_~-42";
    const success = await executeOperation(operation, { input: { id }, trusted: true }, context, auth);
    assert.equal(success.status, 200);
    assert.deepEqual(success.data, DELETE_WEBHOOK_SUCCESS_FIXTURE);
    assert.deepEqual(deleted, [id]);

    const invalidInputs: unknown[] = [
        {},
        { id: "" },
        { id: "x".repeat(257) },
        { id: "." },
        { id: ".." },
        { id: "legacy/webhook" },
        { id: "legacy+query?#%" },
        { id: "legacy webhook" },
        { id: "café" },
        { id: "\uD800" },
        { id: 42 },
        { id: "valid", privateCanary: "PRIVATE_WEBHOOK_DELETE_INPUT_CANARY" }
    ];
    for (const input of invalidInputs) {
        const response = await executeOperation(operation, { input, trusted: true }, context, auth);
        assert.equal(response.status, 400);
        assert.doesNotMatch(JSON.stringify(response), /PRIVATE_WEBHOOK_DELETE/);
    }
    assert.deepEqual(deleted, [id], "invalid inputs never reach the webhook store");

    const denied = await executeOperation(operation, { input: { id: "remote" }, credential: PASSWORD }, context, auth);
    assert.equal(denied.status, 403);
    assert.deepEqual(deleted, [id], "password-authenticated deletion remains local-admin-only");

    const missing = await executeOperation(operation, { input: { id: "missing" }, trusted: true }, context, auth);
    assert.equal(missing.status, 404);
    assert.equal(missing.error?.type, "webhook_not_found");
    assert.deepEqual(deleted, [id, "missing"]);
});

test("webhook list, create, and update spread the exact shared contracts and fixtures", () => {
    const operations = buildWebhookOperations({ store: new InMemoryWebhookStore() });
    const list = operations.find(operation => operation.name === AdminDashboardOperations.listWebhooks.name)!;
    const create = operations.find(operation => operation.name === AdminDashboardOperations.createWebhook.name)!;
    const update = operations.find(operation => operation.name === AdminDashboardOperations.updateWebhook.name)!;

    assert.deepEqual(
        { name: list.name, method: list.method, path: list.path },
        {
            name: AdminDashboardOperations.listWebhooks.name,
            method: AdminDashboardOperations.listWebhooks.method,
            path: AdminDashboardOperations.listWebhooks.path
        }
    );
    assert.equal(list.input, SharedListWebhooksInputSchema);
    assert.equal(list.input, AdminDashboardOperations.listWebhooks.inputSchema);
    assert.equal(list.outputSchema, SharedListWebhooksResultSchema);
    assert.equal(list.outputSchema, AdminDashboardOperations.listWebhooks.outputSchema);
    assert.deepEqual(list.examples?.[0], {
        name: "registered-webhooks",
        input: {},
        output: LIST_WEBHOOKS_SUCCESS_FIXTURE
    });

    assert.deepEqual(
        { name: create.name, method: create.method, path: create.path },
        {
            name: AdminDashboardOperations.createWebhook.name,
            method: AdminDashboardOperations.createWebhook.method,
            path: AdminDashboardOperations.createWebhook.path
        }
    );
    assert.equal(create.input, SharedCreateWebhookInputSchema);
    assert.equal(create.input, AdminDashboardOperations.createWebhook.inputSchema);
    assert.equal(create.outputSchema, SharedWebhookResultSchema);
    assert.equal(create.outputSchema, AdminDashboardOperations.createWebhook.outputSchema);
    assert.deepEqual(create.examples?.[0], {
        name: "signed-message-webhook",
        input: CREATE_WEBHOOK_INPUT_FIXTURE,
        output: WEBHOOK_FIXTURE
    });

    assert.deepEqual(
        { name: update.name, method: update.method, path: update.path },
        {
            name: AdminDashboardOperations.updateWebhook.name,
            method: AdminDashboardOperations.updateWebhook.method,
            path: AdminDashboardOperations.updateWebhook.path
        }
    );
    assert.equal(update.input, SharedUpdateWebhookInputSchema);
    assert.equal(update.input, AdminDashboardOperations.updateWebhook.inputSchema);
    assert.equal(update.outputSchema, SharedWebhookResultSchema);
    assert.equal(update.outputSchema, AdminDashboardOperations.updateWebhook.outputSchema);
    assert.deepEqual(update.examples?.[0], {
        name: "change-subscriptions",
        input: UPDATE_WEBHOOK_INPUT_FIXTURE,
        output: UPDATED_WEBHOOK_FIXTURE
    });

    for (const operation of [list, create, update]) {
        assert.equal(operation.auth, true);
        assert.equal(operation.adminOnly, true);
    }
});

test("webhook secret reads and writes report a redacted retryable 503 when Keychain storage is unavailable", async () => {
    const privateCanary = "PRIVATE_WEBHOOK_KEYCHAIN_CANARY_2b70";
    const unavailable = (): never => {
        throw new SecretStorageUnavailableError(privateCanary);
    };
    const store: WebhookStore = {
        async create() {
            return unavailable();
        },
        async update() {
            return unavailable();
        },
        async list() {
            return unavailable();
        },
        async delete() {
            throw new Error("delete is outside this focused Keychain test");
        },
        async markUsed() {
            throw new Error("markUsed is outside this focused Keychain test");
        }
    };
    const operations = buildWebhookOperations({ store });
    const cases = [
        { name: "create-webhook", input: { url: "https://hooks.example.com/keychain", secret: privateCanary } },
        { name: "update-webhook", input: { id: "webhook-id", secret: privateCanary } },
        { name: "list-webhooks", input: {} }
    ] as const;
    const expected = {
        status: 503,
        message: "Service Unavailable",
        error: {
            message: "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
            type: "secret_storage_unavailable",
            retryable: true
        }
    };

    for (const testCase of cases) {
        const operation = operations.find(candidate => candidate.name === testCase.name)!;
        assert.ok(operation.errors?.some(error => error.type === "secret_storage_unavailable"));
        const response = await executeOperation(
            operation,
            { input: testCase.input, trusted: true },
            { logger: quietLogger },
            { password: PASSWORD }
        );
        assert.deepEqual(response, expected, testCase.name);
        assert.doesNotMatch(JSON.stringify(response), /PRIVATE_/);
    }
});

test("legacy webhook URLs remain listable and patchable but cannot be newly registered", async () => {
    const store = new InMemoryWebhookStore({
        genId: () => WEBHOOK_FIXTURE.id,
        now: () => WEBHOOK_FIXTURE.createdAt
    });
    await store.create({
        url: "http://127.0.0.1/legacy-private-target",
        events: ["legacy-event"],
        secret: "PRIVATE_LEGACY_WEBHOOK_SECRET"
    });
    const operations = buildWebhookOperations({ store });
    const list = operations.find(operation => operation.name === "list-webhooks")!;
    const create = operations.find(operation => operation.name === "create-webhook")!;
    const update = operations.find(operation => operation.name === "update-webhook")!;
    const context = { logger: quietLogger, rateLimitKey: "local-test" };
    const auth = { password: PASSWORD };

    const listed = await executeOperation(list, { input: {}, trusted: true }, context, auth);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data, {
        webhooks: [
            {
                id: WEBHOOK_FIXTURE.id,
                url: "http://127.0.0.1/legacy-private-target",
                events: ["legacy-event"],
                createdAt: WEBHOOK_FIXTURE.createdAt,
                lastUsedAt: null,
                secretConfigured: true
            }
        ]
    });
    assert.doesNotMatch(JSON.stringify(listed), /PRIVATE_LEGACY_WEBHOOK_SECRET/);

    const patched = await executeOperation(
        update,
        { input: { id: WEBHOOK_FIXTURE.id, events: [] }, trusted: true },
        context,
        auth
    );
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.data, {
        id: WEBHOOK_FIXTURE.id,
        url: "http://127.0.0.1/legacy-private-target",
        events: ["*"],
        createdAt: WEBHOOK_FIXTURE.createdAt,
        lastUsedAt: null,
        secretConfigured: true
    });

    const beforeInvalid = structuredClone(await store.list());
    const invalidCreate = await executeOperation(
        create,
        { input: { url: "https://10.0.0.1/private" }, trusted: true },
        context,
        auth
    );
    assert.equal(invalidCreate.status, 400);
    const invalidUpdate = await executeOperation(
        update,
        { input: { id: WEBHOOK_FIXTURE.id, url: "http://hooks.example.com/insecure" }, trusted: true },
        context,
        auth
    );
    assert.equal(invalidUpdate.status, 400);
    assert.deepEqual(await store.list(), beforeInvalid, "rejected URL inputs never reach the store");
});

test("webhook OpenAPI is fully typed, local-admin only, and has no response secret field", () => {
    const operations = buildWebhookOperations({ store: new InMemoryWebhookStore() });
    assert.equal(operations.length, 4);
    assert.ok(
        operations.every(operation => operation.adminOnly),
        "every webhook CRUD route is local-admin only"
    );
    assert.ok(
        operations.every(operation => operation.outputSchema),
        "every webhook CRUD response is typed"
    );

    const document = generateOpenApi(new OperationRegistry().registerAll(operations), {
        title: "Webhook Contract Test",
        version: "1.0.0"
    }) as Record<string, any>;
    const collection = document.paths["/api/v1/webhook"];
    const item = document.paths["/api/v1/webhook/{id}"];
    const createResult = collection.post.responses["200"].content["application/json"].schema.properties.data;

    assert.deepEqual(collection.post.security, [{ localAdmin: [] }]);
    assert.deepEqual(collection.get.security, [{ localAdmin: [] }]);
    assert.deepEqual(item.put.security, [{ localAdmin: [] }]);
    assert.deepEqual(item.delete.security, [{ localAdmin: [] }]);
    assert.equal(createResult.properties.id.type, "string");
    assert.equal(createResult.properties.createdAt.type, "integer");
    assert.equal(createResult.properties.secretConfigured.type, "boolean");
    assert.equal(createResult.properties.secret, undefined, "the response contract cannot expose a stored secret");
    assert.equal(createResult.additionalProperties, false);
    assert.equal(item.put.parameters[0].schema.type, "string");
    assert.equal(
        item.put.responses["404"].content["application/json"].examples.webhook_not_found.value.error.type,
        "webhook_not_found"
    );
    assert.equal(
        item.delete.responses["404"].content["application/json"].examples.webhook_not_found.value.error.type,
        "webhook_not_found"
    );
});

test("HTTP webhook CRUD requires local admin, redacts secrets, and reports unknown ids", async () => {
    const store = new InMemoryWebhookStore({
        genId: () => "webhook-string-id",
        now: () => 1_800_000_000_000
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildWebhookOperations({ store })), {
        logger: quietLogger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN },
        allowLocalAdmin: true
    });
    const localHeaders = { [LOCAL_AUTH_HEADER]: LOCAL_TOKEN };
    const passwordHeaders = { authorization: `Bearer ${PASSWORD}` };

    try {
        const deniedRequests = [
            { method: "POST" as const, url: "/api/v1/webhook", payload: { url: "https://hooks.example.com/a" } },
            { method: "GET" as const, url: "/api/v1/webhook" },
            {
                method: "PUT" as const,
                url: "/api/v1/webhook/unknown-webhook",
                payload: { url: "https://hooks.example.com/b" }
            },
            { method: "DELETE" as const, url: "/api/v1/webhook/unknown-webhook" }
        ];
        for (const request of deniedRequests) {
            const response = await app.inject({ ...request, headers: passwordHeaders });
            assert.equal(response.statusCode, 403, `${request.method} ${request.url} must require local admin`);
            assert.equal(response.json().error?.type, "admin_only");
        }
        assert.deepEqual(await store.list(), [], "remote password requests cannot mutate webhook state");

        const extraField = await app.inject({
            method: "POST",
            url: "/api/v1/webhook",
            headers: localHeaders,
            payload: { id: "client-selected-id", url: "https://hooks.example.com/a" }
        });
        assert.equal(extraField.statusCode, 400, "strict create input rejects client-selected persistence fields");

        const create = await app.inject({
            method: "POST",
            url: "/api/v1/webhook",
            headers: localHeaders,
            payload: {
                url: "https://hooks.example.com/original",
                events: ["new-message"],
                secret: SECRET
            }
        });
        assert.equal(create.statusCode, 200);
        assert.deepEqual(create.json().data, {
            id: "webhook-string-id",
            url: "https://hooks.example.com/original",
            events: ["new-message"],
            createdAt: 1_800_000_000_000,
            lastUsedAt: null,
            secretConfigured: true
        });
        assert.doesNotMatch(create.body, new RegExp(SECRET), "create never returns the supplied secret");
        assert.equal((await store.list())[0]?.secret, SECRET, "the store retains the secret for delivery signing");

        const list = await app.inject({ method: "GET", url: "/api/v1/webhook", headers: localHeaders });
        assert.equal(list.statusCode, 200);
        assert.equal(typeof list.json().data.webhooks[0].id, "string");
        assert.equal(typeof list.json().data.webhooks[0].createdAt, "number");
        assert.equal(list.json().data.webhooks[0].secretConfigured, true);
        assert.doesNotMatch(list.body, new RegExp(SECRET), "list never returns a stored secret");

        const update = await app.inject({
            method: "PUT",
            url: "/api/v1/webhook/webhook-string-id",
            headers: localHeaders,
            payload: {
                id: "body-id-must-not-win",
                url: "https://hooks.example.com/updated",
                events: ["updated-message"]
            }
        });
        assert.equal(update.statusCode, 200);
        assert.deepEqual(update.json().data, {
            id: "webhook-string-id",
            url: "https://hooks.example.com/updated",
            events: ["updated-message"],
            createdAt: 1_800_000_000_000,
            lastUsedAt: null,
            secretConfigured: true
        });
        assert.doesNotMatch(update.body, new RegExp(SECRET), "update never returns a retained secret");
        assert.equal((await store.list())[0]?.secret, SECRET, "omitting secret preserves it internally");
        assert.equal((await store.list()).length, 1, "PUT updates rather than inserting a new row");

        const emptyUpdate = await app.inject({
            method: "PUT",
            url: "/api/v1/webhook/webhook-string-id",
            headers: localHeaders,
            payload: {}
        });
        assert.equal(emptyUpdate.statusCode, 400, "an empty patch is rejected");

        const missingUpdate = await app.inject({
            method: "PUT",
            url: "/api/v1/webhook/unknown-webhook",
            headers: localHeaders,
            payload: { url: "https://hooks.example.com/missing" }
        });
        assert.equal(missingUpdate.statusCode, 404);
        assert.equal(missingUpdate.json().error?.type, "webhook_not_found");
        assert.equal((await store.list()).length, 1, "unknown PUT never creates a webhook");

        const clearSecret = await app.inject({
            method: "PUT",
            url: "/api/v1/webhook/webhook-string-id",
            headers: localHeaders,
            payload: { secret: null }
        });
        assert.equal(clearSecret.statusCode, 200);
        assert.equal(clearSecret.json().data.secretConfigured, false);
        assert.equal((await store.list())[0]?.secret, undefined);

        const missingDelete = await app.inject({
            method: "DELETE",
            url: "/api/v1/webhook/unknown-webhook",
            headers: localHeaders
        });
        assert.equal(missingDelete.statusCode, 404);
        assert.equal(missingDelete.json().error?.type, "webhook_not_found");

        const remove = await app.inject({
            method: "DELETE",
            url: "/api/v1/webhook/webhook-string-id",
            headers: localHeaders
        });
        assert.equal(remove.statusCode, 200);
        assert.deepEqual(remove.json().data, { removed: true });
        assert.deepEqual(await store.list(), []);
    } finally {
        await app.close();
    }
});

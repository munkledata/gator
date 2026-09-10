import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceCredentialSummary } from "@bluebubbles/admin-contract";
import { buildDeviceCredentialOperations } from "../src/api/operations/deviceCredentialOperations";
import { executeOperation, type AuthConfig } from "../src/api/execute";
import type { DeviceAuthPrincipal } from "../src/api/authPrincipal";
import { generateOpenApi } from "../src/api/openapi";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";

const credentialId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const logger = createConsoleLogger("device-credential-operation-test", { level: "fatal" });
const principal: DeviceAuthPrincipal = {
    kind: "device",
    credentialId,
    deviceId,
    scopes: ["push:self"]
};
const credential: DeviceCredentialSummary = {
    id: credentialId,
    deviceId,
    name: "Test phone",
    scopes: ["push:self"],
    createdAt: 1,
    lastUsedAt: null,
    revokedAt: null
};

function authority(result: "ok" | "unauthorized" | "insufficient_scope" = "ok"): AuthConfig {
    return {
        password: "shared-password",
        deviceCredentials: {
            authenticate: () => null,
            authorize: () => ({ result })
        }
    };
}

test("current-device self-revocation is scoped, principal-bound, and ordered fail-safe", async () => {
    const events: string[] = [];
    const operations = buildDeviceCredentialOperations({
        store: {
            list: () => [],
            issue: () => {
                throw new Error("not used");
            },
            revoke: id => {
                events.push(`revoke:${id}`);
                return { credential: { ...credential, revokedAt: 2 }, revoked: true };
            }
        },
        configStore: {
            removeDevice: id => {
                events.push(`remove:${id}`);
                return Promise.resolve();
            }
        },
        sockets: {
            disconnectDeviceCredential: id => {
                events.push(`disconnect:${id}`);
                return 1;
            }
        },
        logger: { warn: message => events.push(`warn:${message}`) }
    });
    const operation = operations.find(candidate => candidate.name === "revoke-current-device-credential");
    assert.ok(operation);
    assert.deepEqual(
        {
            method: operation.method,
            path: operation.path,
            restOnly: operation.restOnly,
            adminOnly: operation.adminOnly,
            deviceScopes: operation.deviceScopes,
            allowRevokedDeviceCredential: operation.allowRevokedDeviceCredential
        },
        {
            method: "POST",
            path: "/api/v1/device-credentials/revoke-self",
            restOnly: true,
            adminOnly: undefined,
            deviceScopes: ["push:self"],
            allowRevokedDeviceCredential: true
        }
    );

    const sharedPassword = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        { logger },
        authority()
    );
    assert.deepEqual(sharedPassword, {
        status: 403,
        message: "Forbidden",
        error: {
            message: "current-device revocation requires a scoped device credential",
            type: "device_credential_self_revoke_required",
            retryable: false
        }
    });
    assert.deepEqual(events, []);

    const extraInput = await executeOperation(
        operation,
        { input: { id: deviceId }, principal },
        { logger },
        authority()
    );
    assert.equal(extraInput.status, 400, "self-revocation accepts no caller-selected credential or device ID");
    assert.deepEqual(events, []);

    const reducedScope = await executeOperation(
        operation,
        { input: {}, principal: { ...principal, scopes: ["server:read"] } },
        { logger },
        authority("insufficient_scope")
    );
    assert.deepEqual(reducedScope, {
        status: 403,
        message: "Forbidden",
        error: {
            type: "insufficient_scope",
            message: "device credential does not permit this operation"
        }
    });
    assert.deepEqual(events, []);

    const result = await executeOperation(operation, { input: {}, principal }, { logger }, authority());
    assert.deepEqual(result, {
        status: 200,
        message: "Success",
        data: { revoked: true, deviceId, deviceRemoved: true }
    });
    assert.deepEqual(events, [`revoke:${credentialId}`, `disconnect:${credentialId}`, `remove:${deviceId}`]);
});

test("current-device self-revocation remains successful when cleanup must be retried locally", async () => {
    const events: string[] = [];
    const operation = buildDeviceCredentialOperations({
        store: {
            list: () => [],
            issue: () => {
                throw new Error("not used");
            },
            revoke: () => ({ credential: { ...credential, revokedAt: 2 }, revoked: false })
        },
        configStore: {
            removeDevice: () => Promise.reject(new Error("simulated cleanup failure"))
        },
        sockets: {
            disconnectDeviceCredential: id => {
                events.push(`disconnect:${id}`);
                return 1;
            }
        },
        logger: { warn: message => events.push(message) }
    }).find(candidate => candidate.name === "revoke-current-device-credential");
    assert.ok(operation);

    const result = await executeOperation(operation, { input: {}, principal }, { logger }, authority());
    assert.deepEqual(result, {
        status: 200,
        message: "Success",
        data: { revoked: false, deviceId, deviceRemoved: false }
    });
    assert.deepEqual(events, [
        `disconnect:${credentialId}`,
        "device credential self-revoked; push registration cleanup incomplete"
    ]);
});

test("a revoked bearer can repeat only self-revocation and receive schema-valid success", async () => {
    const revokedToken = `bbd_device_v1_${"R".repeat(43)}`;
    const operation = buildDeviceCredentialOperations({
        store: {
            list: () => [],
            issue: () => {
                throw new Error("not used");
            },
            revoke: id => {
                assert.equal(id, credentialId);
                return { credential: { ...credential, revokedAt: 2 }, revoked: false };
            }
        },
        configStore: { removeDevice: () => Promise.resolve() },
        sockets: { disconnectDeviceCredential: () => 0 },
        logger: { warn: () => undefined }
    }).find(candidate => candidate.name === "revoke-current-device-credential");
    assert.ok(operation);

    const auth: AuthConfig = {
        password: "shared-password",
        deviceCredentials: {
            authenticate: () => null,
            authorize: () => ({ result: "unauthorized" }),
            authenticateForSelfRevocation: token =>
                token === revokedToken
                    ? {
                          credentialId,
                          deviceId,
                          scopes: ["push:self"]
                      }
                    : null,
            authorizeForSelfRevocation: identity => ({
                result:
                    identity.credentialId === credentialId && identity.deviceId === deviceId ? "ok" : "unauthorized"
            })
        }
    };
    const result = await executeOperation(operation, { input: {}, credential: revokedToken }, { logger }, auth);
    assert.deepEqual(result, {
        status: 200,
        message: "Success",
        data: { revoked: false, deviceId, deviceRemoved: true }
    });
});

test("current-device self-revocation OpenAPI exposes neither a bearer nor push-key material", () => {
    const operation = buildDeviceCredentialOperations({
        store: {
            list: () => [],
            issue: () => {
                throw new Error("not used");
            },
            revoke: () => ({ credential, revoked: true })
        },
        configStore: { removeDevice: () => Promise.resolve() },
        sockets: { disconnectDeviceCredential: () => 0 },
        logger: { warn: () => undefined }
    }).find(candidate => candidate.name === "revoke-current-device-credential");
    assert.ok(operation);

    interface SchemaNode {
        additionalProperties?: unknown;
        properties?: Record<string, SchemaNode>;
    }
    const document = generateOpenApi(new OperationRegistry().register(operation), {
        title: "Self-revocation contract",
        version: "1.0.0"
    }) as {
        paths: Record<
            string,
            {
                post: {
                    requestBody?: { content: { "application/json": { schema: SchemaNode } } };
                    responses: Record<string, { content: { "application/json": { schema: SchemaNode } } }>;
                };
            }
        >;
    };
    const contract = document.paths["/api/v1/device-credentials/revoke-self"]?.post;
    assert.ok(contract);
    assert.equal(contract.requestBody, undefined, "the empty self-revocation contract publishes no request body");
    const successSchema = contract.responses["200"]?.content["application/json"].schema;
    const dataSchema = successSchema?.properties?.data;
    assert.ok(dataSchema);
    assert.equal(dataSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(dataSchema.properties ?? {}).sort(), ["deviceId", "deviceRemoved", "revoked"]);
    const serializedContract = JSON.stringify(dataSchema);
    for (const forbidden of ["pushEncryptionKey", "pushEncryption", "credentialId", "token", "verifier"]) {
        assert.equal(serializedContract.includes(forbidden), false, `public contract exposed ${forbidden}`);
    }
});

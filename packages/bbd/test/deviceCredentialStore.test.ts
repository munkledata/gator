import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DeviceCredentialStore } from "../src/data/config-db/DeviceCredentialStore";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("push authority binds a stable installation UUID to only an active scoped credential", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-device-credential-"));
    const database = new TestApplicationDatabase(path.join(directory, "config.db"));
    try {
        const store = new DeviceCredentialStore(database.connection, () => 1_000);
        const installationId = store.serverInstallationId();
        assert.match(installationId, CANONICAL_UUID_V4);
        assert.equal(store.serverInstallationId(), installationId);
        assert.equal(
            new DeviceCredentialStore(database.connection, () => 2_000).serverInstallationId(),
            installationId,
            "a new runtime reads the same durable installation identity"
        );

        const issued = store.issue("Phone", ["messages:read", "push:self"]);
        assert.deepEqual(store.list(), [issued.credential], "the bounded credential inventory query remains valid");
        assert.equal(store.authenticateForSelfRevocation(issued.token), null, "an active bearer is not revocation-only");
        const allowed = store.pushDeviceAuthority(["messages:read", "push:self"]);
        assert.equal(allowed.managedDeviceIds.has(issued.credential.deviceId), true);
        assert.equal(allowed.authorizedDeviceIds.has(issued.credential.deviceId), true);
        assert.equal(allowed.authorizedPrincipalIdsByDeviceId.get(issued.credential.deviceId), issued.credential.id);

        store.revoke(issued.credential.id);
        assert.deepEqual(store.authenticateForSelfRevocation(issued.token), {
            credentialId: issued.credential.id,
            deviceId: issued.credential.deviceId,
            scopes: ["messages:read", "push:self"]
        });
        assert.deepEqual(
            store.authorizeForSelfRevocation({
                credentialId: issued.credential.id,
                deviceId: issued.credential.deviceId
            }),
            { result: "ok" },
            "the exact revoked tombstone supports an idempotent self-revoke retry"
        );
        assert.deepEqual(
            store.authorizeForSelfRevocation({
                credentialId: issued.credential.id,
                deviceId: "00000000-0000-4000-8000-000000000000"
            }),
            { result: "unauthorized" },
            "a revoked verifier cannot be rebound to another device"
        );
        const revoked = store.pushDeviceAuthority(["messages:read", "push:self"]);
        assert.equal(revoked.managedDeviceIds.has(issued.credential.deviceId), true);
        assert.equal(revoked.authorizedDeviceIds.has(issued.credential.deviceId), false);
        assert.equal(revoked.authorizedPrincipalIdsByDeviceId.has(issued.credential.deviceId), false);

        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'server-installation-id-v1'")
            .run(installationId.toUpperCase());
        assert.throws(() => store.serverInstallationId(), /server installation identity storage is invalid/);
    } finally {
        database.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

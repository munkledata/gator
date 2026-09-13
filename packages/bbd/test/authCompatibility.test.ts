import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { z } from "zod";
import { defineOperation } from "../src/api/Operation";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import type { AuthConfig } from "../src/api/execute";
import type { Logger } from "../src/core/logger";

const PASSWORD_CANARY = "HTTP_LEGACY_PASSWORD_CANARY_7f19";

function recordingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        lines.push(message);
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, lines };
}

function buildApp(auth: AuthConfig, logger: Logger) {
    const operation = defineOperation({
        name: "auth-compatibility-probe",
        method: "GET",
        path: "/api/v1/auth-compatibility-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => ({ ok: true })
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), { auth, logger });
    // Exercise the default-deny hook's concealed byte-route branch too. The route body must not run
    // when legacy query auth is disabled.
    app.get("/api/v1/attachment/:guid/download", async () => ({ exposed: true }));
    return app;
}

test("HTTP query credentials are permanently rejected, observed safely, and cannot override Bearer", async () => {
    const { logger, lines } = recordingLogger();
    const app = buildApp({ password: PASSWORD_CANARY }, logger);
    try {
        const bearerWithRetiredAlias = await app.inject({
            method: "GET",
            url: `/api/v1/auth-compatibility-probe?password=${encodeURIComponent(PASSWORD_CANARY)}`,
            headers: { authorization: `Bearer ${PASSWORD_CANARY}` }
        });
        assert.equal(bearerWithRetiredAlias.statusCode, 200, "Bearer owns the authentication decision");

        for (const alias of ["password", "guid", "token"] as const) {
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const response = await app.inject({
                    method: "GET",
                    url: `/api/v1/auth-compatibility-probe?${alias}=${encodeURIComponent(PASSWORD_CANARY)}`
                });
                assert.equal(response.statusCode, 401, `${alias} must never authenticate from a URL`);
            }
        }

        const concealed = await app.inject({
            method: "GET",
            url: `/api/v1/attachment/file-canary/download?password=${encodeURIComponent(PASSWORD_CANARY)}`
        });
        assert.equal(concealed.statusCode, 404, "protected byte routes retain their concealed denial");

        assert.deepEqual(lines, [
            "legacy authentication transport observed; transport=http source=query alias=password deprecated=true",
            "legacy authentication transport observed; transport=http source=query alias=guid deprecated=true",
            "legacy authentication transport observed; transport=http source=query alias=token deprecated=true"
        ]);
        assert.equal(JSON.stringify(lines).includes(PASSWORD_CANARY), false, "telemetry retained the credential");

        const wrongBearer = await app.inject({
            method: "GET",
            url: `/api/v1/auth-compatibility-probe?password=${encodeURIComponent(PASSWORD_CANARY)}`,
            headers: { authorization: "Bearer definitely-wrong" }
        });
        assert.equal(wrongBearer.statusCode, 401, "a wrong Bearer cannot downgrade to the retired URL value");
        assert.equal(lines.length, 3, "each retired alias warns at most once per listener");
    } finally {
        await app.close();
    }
});

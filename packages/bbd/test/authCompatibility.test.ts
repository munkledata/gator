import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { z } from "zod";
import { defineOperation } from "../src/api/Operation";
import { parseLegacyQueryAuthSetting } from "../src/api/authCompatibility";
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

test("explicit HTTP query compatibility is bounded and redacted while Bearer cannot downgrade", async () => {
    const { logger, lines } = recordingLogger();
    const app = buildApp({ password: PASSWORD_CANARY, legacyQueryAuth: true }, logger);
    try {
        const bearer = await app.inject({
            method: "GET",
            url: "/api/v1/auth-compatibility-probe",
            headers: { authorization: `Bearer ${PASSWORD_CANARY}` }
        });
        assert.equal(bearer.statusCode, 200);
        assert.deepEqual(lines, [], "the preferred header transport emits no migration warning");

        for (const alias of ["password", "guid", "token"] as const) {
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const response = await app.inject({
                    method: "GET",
                    url: `/api/v1/auth-compatibility-probe?${alias}=${encodeURIComponent(PASSWORD_CANARY)}`
                });
                assert.equal(response.statusCode, 200, `${alias} remains compatible during the migration window`);
            }
        }

        assert.deepEqual(lines, [
            "legacy authentication transport observed; transport=http source=query alias=password deprecated=true",
            "legacy authentication transport observed; transport=http source=query alias=guid deprecated=true",
            "legacy authentication transport observed; transport=http source=query alias=token deprecated=true"
        ]);
        assert.equal(JSON.stringify(lines).includes(PASSWORD_CANARY), false, "telemetry retained the credential");

        const noDowngrade = await app.inject({
            method: "GET",
            url: `/api/v1/auth-compatibility-probe?password=${encodeURIComponent(PASSWORD_CANARY)}`,
            headers: { authorization: "Bearer definitely-wrong" }
        });
        assert.equal(noDowngrade.statusCode, 401, "a supplied Authorization header owns the auth decision");
        assert.equal(lines.length, 3, "the ignored query does not create another source observation");
    } finally {
        await app.close();
    }
});

test("legacy HTTP query auth defaults off and stays off when explicitly disabled", async () => {
    for (const legacyQueryAuth of [undefined, false] as const) {
        const { logger, lines } = recordingLogger();
        const auth: AuthConfig = legacyQueryAuth === undefined
            ? { password: PASSWORD_CANARY }
            : { password: PASSWORD_CANARY, legacyQueryAuth };
        const app = buildApp(auth, logger);
        try {
            for (const alias of ["password", "guid", "token"] as const) {
                const response = await app.inject({
                    method: "GET",
                    url: `/api/v1/auth-compatibility-probe?${alias}=${encodeURIComponent(PASSWORD_CANARY)}`
                });
                assert.equal(response.statusCode, 401, `${alias} must not authenticate without explicit opt-in`);
            }
            const concealed = await app.inject({
                method: "GET",
                url: `/api/v1/attachment/file-canary/download?password=${encodeURIComponent(PASSWORD_CANARY)}`
            });
            assert.equal(concealed.statusCode, 404, "protected byte routes retain their concealed denial");

            const bearer = await app.inject({
                method: "GET",
                url: "/api/v1/auth-compatibility-probe",
                headers: { authorization: `Bearer ${PASSWORD_CANARY}` }
            });
            assert.equal(bearer.statusCode, 200);
            assert.equal(lines.length, 3, "one fixed warning is retained for each observed disabled alias");
            assert.equal(JSON.stringify(lines).includes(PASSWORD_CANARY), false);
        } finally {
            await app.close();
        }
    }
});

test("legacy query-auth environment setting accepts only an explicit binary choice", () => {
    assert.equal(parseLegacyQueryAuthSetting(undefined), undefined);
    assert.equal(parseLegacyQueryAuthSetting(""), undefined);
    assert.equal(parseLegacyQueryAuthSetting("1"), true);
    assert.equal(parseLegacyQueryAuthSetting("0"), false);
    assert.throws(() => parseLegacyQueryAuthSetting("false"), /must be either 0 or 1/);
});

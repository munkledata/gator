import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import type { FastifyInstance } from "fastify";
import { composePrimaryHttpListener } from "../src/api/composePrimaryHttpListener";
import { composeTlsApiListener } from "../src/api/composeTlsApiListener";
import { composeTunnelApiListener } from "../src/api/composeTunnelApiListener";
import { composeAuthenticatedSocketHub } from "../src/api/composeAuthenticatedSocketHub";
import { createSafeFastifyFrameworkErrors } from "../src/api/frameworkErrors";
import { mountRcsAttachmentRoutes } from "../src/api/rcsAttachmentRoutes";
import { mountFastify } from "../src/api/fastifyAdapter";
import { DownloadGrantService } from "../src/api/downloadGrant";
import { buildDownloadGrantOperations } from "../src/api/operations/downloadGrantOperations";
import { OperationRegistry } from "../src/api/registry";
import { RcsMediaCache } from "../src/rcs/RcsMediaCache";
import { rcsAttachmentGuid } from "../src/rcs/rcsProviderIdentity";
import { CertificateService } from "../src/networking/CertificateService";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("transport-test", { level: "fatal" });
const epoch = `gpe1_${"A".repeat(43)}`;
const staleEpoch = `gpe1_${"B".repeat(42)}A`;
const image = Buffer.from([255, 216, 255, 1, 2]);

async function get(url: string, password?: string): Promise<{ status: number; bytes: Buffer }> {
    const headers = password ? { authorization: `Bearer ${password}` } : {};
    if (!url.startsWith("https:")) {
        const response = await fetch(url, { headers });
        return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
    }
    return await new Promise((resolve, reject) => {
        const request = https.get(url, { rejectUnauthorized: false, headers }, response => {
            const chunks: Buffer[] = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => resolve({ status: response.statusCode!, bytes: Buffer.concat(chunks) }));
            response.on("error", reject);
        });
        request.on("error", reject);
        request.setTimeout(3_000, () => request.destroy(new Error("test request timed out")));
    });
}

test("all production listeners carry realistic and maximum RCS attachment IDs with grants and owner checks", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-listener-ids-"));
    const certificates = new CertificateService(path.join(dir, "certs"), logger, {
        privateTemporaryDirectory: path.join(dir, "scratch")
    });
    try {
        const material = await certificates.ensureSelfSigned("localhost", ["127.0.0.1"]);
        for (const listener of ["primary", "tls", "tunnel"] as const) {
            await t.test(listener, async () => {
                const auth = { password: "example-listener-password" };
                const grants = new DownloadGrantService();
                const registry = new OperationRegistry().registerAll(buildDownloadGrantOperations(grants));
                const attachments = [
                    { messageId: "123456", mediaID: "12345678-1234-4234-8234-123456789abc" },
                    { messageId: "📱".repeat(256), mediaID: "m".repeat(1_024) }
                ].map(ids => ({
                    ...ids,
                    mimeType: "image/jpeg",
                    fileName: "synthetic.jpg",
                    sizeBytes: image.length,
                    decryptionKey: "a2V5"
                }));
                let lookups = 0;
                const lookup = (messageId: string, mediaID: string) => {
                    lookups += 1;
                    return attachments.find(att => att.messageId === messageId && att.mediaID === mediaID);
                };
                const mediaCache = new RcsMediaCache({
                    cacheDir: path.join(dir, listener),
                    lookup,
                    logger,
                    sidecar: { baseUrl: () => "http://127.0.0.1:1", secret: "synthetic" },
                    fetchImpl: async () => new Response(image, { status: 200 })
                });
                const routes = {
                    mount(app: FastifyInstance) {
                        mountFastify(app, registry, { logger, auth, downloadGrants: grants });
                        mountRcsAttachmentRoutes(app, {
                            cache: { getAttachment: lookup },
                            mediaCache,
                            enabled: () => true,
                            currentProviderEpoch: () => epoch,
                            auth,
                            logger
                        });
                    }
                };
                const options = {
                    bodyLimit: 1_048_576,
                    connectionTimeout: 2_000,
                    requestTimeout: 3_000,
                    keepAliveTimeout: 1_000,
                    frameworkErrors: createSafeFastifyFrameworkErrors(logger),
                    registry,
                    auth,
                    logger,
                    sockets: composeAuthenticatedSocketHub(),
                    routes
                };
                let base: string;
                let stop: () => Promise<void>;
                if (listener === "primary") {
                    const composed = composePrimaryHttpListener({ ...options, port: 0, host: "127.0.0.1" });
                    await composed.service.start();
                    base = `http://127.0.0.1:${composed.readPort()}`;
                    stop = async () => {
                        await composed.service.stop?.();
                    };
                } else if (listener === "tls") {
                    const handle = composeTlsApiListener(options).createListener(material);
                    base = `https://127.0.0.1:${await handle.listen({ port: 0, host: "127.0.0.1" })}`;
                    stop = async () => {
                        await handle.close();
                    };
                } else {
                    const composed = composeTunnelApiListener(options);
                    composed.attachRoutes(routes);
                    await composed.service.start();
                    base = `http://${composed.backendTarget()!}`;
                    stop = async () => {
                        await composed.service.stop?.();
                    };
                }
                try {
                    for (const att of attachments) {
                        const id = rcsAttachmentGuid(att.messageId, att.mediaID, epoch);
                        assert.ok(id.length > 100);
                        const route = `/api/v1/rcs/attachment/${id}/download`;
                        assert.deepEqual(await get(base + route, auth.password), { status: 200, bytes: image });
                        const signed = grants.issue("rcs-attachment-download", id);
                        assert.deepEqual(await get(base + signed.url), { status: 200, bytes: image });
                        const before = lookups;
                        assert.equal((await get(base + route)).status, 404);
                        const stale = rcsAttachmentGuid(att.messageId, att.mediaID, staleEpoch);
                        assert.equal(
                            (await get(`${base}/api/v1/rcs/attachment/${stale}/download`, auth.password)).status,
                            404
                        );
                        assert.equal(lookups, before, "unauthenticated and stale epochs never reach owner lookup");
                        const wrongOwner = rcsAttachmentGuid("other-message", att.mediaID, epoch);
                        assert.equal(
                            (await get(`${base}/api/v1/rcs/attachment/${wrongOwner}/download`, auth.password)).status,
                            404
                        );
                    }
                    const before = lookups;
                    assert.equal(
                        (await get(`${base}/api/v1/rcs/attachment/${"a".repeat(2_796)}/download`, auth.password))
                            .status,
                        414
                    );
                    assert.equal(lookups, before, "oversized route parameters are rejected before application work");
                } finally {
                    await stop();
                    await mediaCache.stop();
                    grants.stop();
                }
            });
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

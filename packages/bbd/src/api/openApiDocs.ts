import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { FastifyInstance } from "fastify";
import { authenticateFastifyRequest, getFastifyRequestAuth, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";
import { generateCompleteOpenApi } from "./manualOpenApi";
import type { OpenApiInfo } from "./openapi";
import type { OperationRegistry } from "./registry";

export const OPEN_API_DOCUMENT_PATH = "/api/v1/openapi.json";

export interface OpenApiDocsDeps {
    registry: OperationRegistry;
    info: OpenApiInfo;
    auth: AuthConfig;
}

/**
 * Mount the complete document on the primary listener only. The backend controls listener scope;
 * this handler independently requires the per-boot local-admin token, so the shared server
 * password is never sufficient even if a future caller mounts it in the wrong place.
 */
export function mountLocalOpenApiDocs(app: FastifyInstance, deps: OpenApiDocsDeps): void {
    app.get("/api/v1/openapi.json", async (request, reply) => {
        const requestAuth = getFastifyRequestAuth(request) ?? (await authenticateFastifyRequest(request, deps.auth));
        if (rejectFastifyAuth(reply, requestAuth)) return reply;
        if (!requestAuth.trusted) {
            return reply.status(403).send(
                failure(403, ResponseMessage.FORBIDDEN, {
                    type: "local_admin_required",
                    retryable: false,
                    message: "the API document is available only through the privileged local shell"
                })
            );
        }

        reply.header("Cache-Control", "no-store");
        return reply.type("application/json").send(generateCompleteOpenApi(deps.registry, deps.info));
    });
}

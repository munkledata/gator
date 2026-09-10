import type { FastifyInstance, FastifyReply } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { ContactsService, AvatarSize } from "../contacts/ContactsService";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface ContactAvatarRoutesDeps {
    contacts: ContactsService;
    auth: AuthConfig;
}

const CONTACT_AVATAR_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

/** Apply route-specific isolation before authentication so every response branch inherits it. */
function applyContactAvatarSecurityHeaders(reply: FastifyReply): void {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", CONTACT_AVATAR_CONTENT_SECURITY_POLICY);
    reply.header("Referrer-Policy", "no-referrer");
}

/** Sniff the image type from magic bytes (contact photos are JPEG/PNG); default JPEG. */
function imageMime(buf: Buffer): string {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
    return "image/jpeg";
}

/**
 * Raw contact-avatar bytes — outside the JSON-envelope operation layer because the body is
 * binary (mirrors {@link file://./attachmentRoutes.ts}). Auth goes through the SAME shared
 * password+lockout helper the operations use, and an unauthorized/absent avatar collapses to
 * 404 so the route isn't a password oracle or a contact-id probe.
 */
export function mountContactAvatarRoutes(app: FastifyInstance, deps: ContactAvatarRoutesDeps): void {
    app.get(
        "/api/v1/contact/:id/avatar",
        {
            // Global authentication runs before this handler and may conceal a rejection with an
            // early response. A route-level onSend hook still covers that branch, so every avatar
            // response receives the same isolation policy whether or not the handler is reached.
            onSend: async (_request, reply, payload) => {
                applyContactAvatarSecurityHeaders(reply);
                return payload;
            }
        },
        async (request, reply) => {
            const requestAuth = await authenticateFastifyRequest(request, deps.auth);
            if (rejectFastifyAuth(reply, requestAuth, { concealUnauthorized: true })) return reply;

            const id = (request.params as { id: string }).id;
            const sizeParam = (request.query as { size?: string }).size;
            const size: AvatarSize = sizeParam === "full" ? "full" : "thumb";

            const bytes = await deps.contacts.getAvatar(id, size);
            if (!bytes) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
            // Avatars are immutable for a given (id, photo); the client cache-busts via avatarEtag.
            reply.type(imageMime(bytes));
            reply.header("Cache-Control", "private, max-age=86400");
            return reply.send(bytes);
        }
    );
}

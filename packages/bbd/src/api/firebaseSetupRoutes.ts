import type { FastifyInstance } from "fastify";
import type { FirebaseSetupService } from "../notifications/fcm/FirebaseSetupService";
import { isLoopback } from "./fastifyAdapter";
import { setSecurityHeaders } from "./securityHeaders";

/**
 * The OAuth loopback endpoint for the automatic Firebase setup. Google redirects the
 * browser here (`?code=…&state=…`) after consent; we kick off provisioning in the
 * background — it takes minutes and pushes progress over the socket — and immediately
 * return a small page telling the user they can close the tab. This route is
 * intentionally unauthenticated: it's the public half of the OAuth redirect.
 */
const page = (title: string, body: string): string =>
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
     <style>body{font-family:-apple-system,system-ui,sans-serif;max-width:30em;margin:4em auto;text-align:center;color:#333}
     h1{font-size:1.4em}</style></head>
     <body><h1>${title}</h1><p>${body}</p></body></html>`;

export function mountFirebaseSetupRoutes(app: FastifyInstance, service: FirebaseSetupService): void {
    app.get("/oauth/callback", async (request, reply) => {
        // Google redirects the local browser to 127.0.0.1, so this only ever needs to
        // answer loopback. Refuse off-host callers (audit S12) so a remote attacker can't
        // submit their own code to hijack the Firebase provisioning, even if the daemon is
        // exposed on a public interface or behind a proxy.
        if (!isLoopback(request.ip)) {
            return reply.status(404).type("text/plain").send("Not found");
        }
        const q = (request.query ?? {}) as Record<string, unknown>;
        const code = typeof q.code === "string" && q.code.length > 0 ? q.code : undefined;
        const state = typeof q.state === "string" && q.state.length > 0 ? q.state : undefined;
        const providerReturnedError = Object.hasOwn(q, "error");
        reply.header("Content-Type", "text/html; charset=utf-8");
        reply.header("Cache-Control", "no-store");
        setSecurityHeaders(reply);

        if (providerReturnedError) {
            if (!state) {
                return reply
                    .status(400)
                    .send(page("Something went wrong", "This sign-in response could not be verified. Close this window and restart setup."));
            }
            try {
                service.cancel(state);
            } catch {
                return reply
                    .status(400)
                    .send(page("Something went wrong", "This sign-in response could not be verified. Close this window and restart setup."));
            }
            return reply.send(page("Setup cancelled", "You can close this window and try again from Gator."));
        }
        if (!code || !state) {
            // A state-bearing callback is an attempted use even when the provider omits the
            // authorization code. Validate and consume it so it cannot be replayed later.
            if (state) {
                try {
                    service.cancel(state);
                } catch {
                    return reply
                        .status(400)
                        .send(page("Something went wrong", "This sign-in response could not be verified. Close this window and restart setup."));
                }
            }
            return reply
                .status(400)
                .send(page("Something went wrong", "No authorization code was returned. Close this window and retry."));
        }

        // Provisioning runs for minutes; don't block the response on it. Errors are
        // captured into the service's status (surfaced in the app), so swallow only
        // failures from work that passed the synchronous state-admission boundary.
        let completion: Promise<void>;
        try {
            completion = service.complete(code, state);
        } catch {
            return reply
                .status(400)
                .send(page("Something went wrong", "This sign-in response could not be verified. Close this window and restart setup."));
        }
        void completion.catch(() => undefined);
        return reply.send(page("Gator is setting up Firebase…", "You can close this window and return to the app to watch progress."));
    });
}

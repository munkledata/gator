import Fastify, { type FastifyServerOptions } from "fastify";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { ApiRoutesComposition } from "./composeApiRoutes";
import type { AuthenticatedSocketHub } from "./composeAuthenticatedSocketHub";
import type { AuthConfig } from "./execute";
import type { OperationRegistry } from "./registry";
import { mountSocket, type SocketOperationOwner } from "./socketAdapter";
import { createPolicySocketServer } from "./socketPolicy";

type PrimaryHttpPhase = "new" | "starting" | "running" | "stopping" | "stopped" | "failed";

export interface PrimaryHttpListenerOptions {
    port: number;
    host: string;
    bodyLimit: number;
    connectionTimeout: number;
    requestTimeout: number;
    keepAliveTimeout: number;
    frameworkErrors: NonNullable<FastifyServerOptions["frameworkErrors"]>;
    routes: Pick<ApiRoutesComposition, "mount">;
    /** Borrowed live registry; operations registered before service start must remain visible. */
    registry: OperationRegistry;
    auth: AuthConfig;
    sockets: Pick<AuthenticatedSocketHub, "attach" | "current" | "detach">;
    logger: Logger;
}

export interface PrimaryHttpListenerComposition {
    service: Service;
    readPort(): number;
}

function primaryHttpHealth(phase: PrimaryHttpPhase, listening: () => boolean): HealthStatus {
    if (phase === "starting") {
        return {
            ok: false,
            detail: "primary HTTP listener is starting",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    if (phase === "stopping") {
        return {
            ok: false,
            detail: "primary HTTP listener is stopping",
            classification: { state: "degraded", requirement: "required" }
        };
    }
    if (phase === "running" && listening()) {
        return {
            ok: true,
            detail: "primary HTTP listener is accepting connections",
            classification: { state: "healthy", requirement: "required" }
        };
    }
    return {
        ok: false,
        detail: "primary HTTP listener is unavailable",
        classification: { state: "unhealthy", requirement: "required" }
    };
}

/** Own the primary Fastify/Socket.IO listener without taking ownership of borrowed route services. */
export function composePrimaryHttpListener(
    options: PrimaryHttpListenerOptions
): PrimaryHttpListenerComposition {
    const app = Fastify({
        bodyLimit: options.bodyLimit,
        frameworkErrors: options.frameworkErrors,
        connectionTimeout: options.connectionTimeout,
        requestTimeout: options.requestTimeout,
        keepAliveTimeout: options.keepAliveTimeout
    });
    let phase: PrimaryHttpPhase = "new";
    let boundPort = options.port;
    let stopPromise: Promise<void> | null = null;
    let socketOperations: SocketOperationOwner | null = null;

    const service: Service = {
        name: "http",
        async start() {
            phase = "starting";
            try {
                options.routes.mount(app, "primary");
                await app.listen({ port: options.port, host: options.host });
                const address = app.server.address();
                if (address && typeof address === "object") boundPort = address.port;
                const socketIo = createPolicySocketServer(app.server, {
                    listener: "primary",
                    logger: options.logger,
                    maxHttpBufferSize: options.bodyLimit
                });
                options.sockets.attach("primary", socketIo);
                socketOperations = mountSocket(socketIo, options.registry, {
                    logger: options.logger,
                    auth: options.auth,
                    allowUiSession: true
                });
                options.logger.info("backend: listener started; listener=primary");
                phase = "running";
            } catch (error) {
                phase = "failed";
                throw error;
            }
        },
        stop() {
            if (stopPromise) return stopPromise;
            const admittedSocketOperations = socketOperations;
            admittedSocketOperations?.closeAdmission();
            phase = "stopping";
            stopPromise = (async () => {
                try {
                    const socketIo = options.sockets.current("primary");
                    if (socketIo !== null) options.sockets.detach("primary", socketIo);
                    const socketClose = new Promise<void>((resolve, reject) => {
                        if (socketIo === null) {
                            resolve();
                            return;
                        }
                        try {
                            socketIo.close(error => error ? reject(error) : resolve());
                        } catch (error) {
                            reject(error);
                        }
                    });
                    const outcomes = await Promise.allSettled([
                        socketClose,
                        app.close(),
                        admittedSocketOperations?.drain() ?? Promise.resolve()
                    ]);
                    if (outcomes.some(outcome => outcome.status === "rejected")) {
                        throw new Error("primary HTTP listener shutdown did not complete");
                    }
                } finally {
                    phase = "stopped";
                }
            })();
            return stopPromise;
        },
        health: () => primaryHttpHealth(phase, () => app.server.listening)
    };

    return {
        service,
        readPort: () => boundPort
    };
}

import type { Server } from "socket.io";

/** Close the socket transport while Fastify independently closes their shared HTTP server. */
export function closeSocketServer(socketIo: Server): Promise<void> {
    let onClosed!: (error?: Error) => void;
    const callback = new Promise<Error | undefined>(resolve => {
        onClosed = error => {
            // Either owner can win the shared server close. Only this exact already-closed
            // outcome is harmless; a genuine adapter/transport error must still fail shutdown.
            if (
                error &&
                !(
                    (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING" &&
                    socketIo.httpServer.listening === false
                )
            ) {
                resolve(error);
            } else {
                resolve(undefined);
            }
        };
    });
    let returned: Promise<void>;
    try {
        returned = socketIo.close(onClosed);
    } catch (error) {
        returned = Promise.reject(error);
    }
    // Socket.IO exposes both a callback error and a promise. Its promise deliberately ignores
    // HTTP callback errors, while earlier async failures may reject without calling back.
    return Promise.all([callback, returned]).then(([error]) => {
        if (error) throw error;
    });
}

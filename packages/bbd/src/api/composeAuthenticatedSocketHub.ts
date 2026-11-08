import type { Server as SocketServer } from "socket.io";
import type { DeviceCredentialScope } from "@bluebubbles/admin-contract";
import {
    AUTHED_ROOM,
    DASHBOARD_ROOM,
    SOCKET_AUTH_PRINCIPAL_DATA_KEY,
    deviceCredentialScopeRoom
} from "./socketAdapter";

export type AuthenticatedSocketListener = "primary" | "tls" | "tunnel";

export interface AuthenticatedSocketHub {
    /**
     * Dashboard-only broadcast: only the dashboard's own renderer-session socket receives it, and it
     * receives nothing else. Config snapshots, alerts, Firebase setup progress and Message Backup
     * status use it, and so does the scheduled-message change event beside the phone broadcast.
     */
    readonly emitToDashboard: (event: string, data: unknown) => void;
    /**
     * The phone broadcast: shared-password (compatibility) sockets plus devices carrying at least
     * one of the named scopes, never the dashboard's socket. Each production event names the scope
     * it needs; dashboard-only events use emitToDashboard instead.
     */
    readonly emitToDeviceScopes: (scopes: readonly DeviceCredentialScope[], event: string, data: unknown) => void;
    /** Publish a listener's exact Socket.IO owner without transferring its close lifecycle. */
    attach(listener: AuthenticatedSocketListener, server: SocketServer): void;
    /** Read the exact current owner for listener-local close and health decisions. */
    current(listener: AuthenticatedSocketListener): SocketServer | null;
    /** Clear only the generation that requested detachment. */
    detach(listener: AuthenticatedSocketListener, expected: SocketServer): void;
    /** Immediately close every live socket authenticated by one revoked device credential. */
    disconnectDeviceCredential(credentialId: string): number;
    /** Immediately close every compatibility socket admitted by the shared password. */
    disconnectSharedPasswordSockets(): number;
}

/**
 * Own the three authenticated broadcast references while leaving socket creation, mounting, and
 * closure with their listener services. Broadcast order remains primary, TLS, then tunnel.
 */
export function composeAuthenticatedSocketHub(): AuthenticatedSocketHub {
    const sockets: Record<AuthenticatedSocketListener, SocketServer | null> = {
        primary: null,
        tls: null,
        tunnel: null
    };

    // Sent on every listener. Only the primary listener admits the renderer session today, so the
    // TLS and tunnel rooms stay empty, and a shared-password socket on any listener receives nothing.
    const emitToDashboard = (event: string, data: unknown): void => {
        sockets.primary?.to(DASHBOARD_ROOM).emit(event, data);
        sockets.tls?.to(DASHBOARD_ROOM).emit(event, data);
        sockets.tunnel?.to(DASHBOARD_ROOM).emit(event, data);
    };

    const emitToDeviceScopes = (scopes: readonly DeviceCredentialScope[], event: string, data: unknown): void => {
        const rooms = [AUTHED_ROOM, ...[...new Set(scopes)].map(deviceCredentialScopeRoom)];
        for (const server of [sockets.primary, sockets.tls, sockets.tunnel]) {
            if (!server) continue;
            let target = server.to(rooms[0]!);
            for (const room of rooms.slice(1)) target = target.to(room);
            target.emit(event, data);
        }
    };

    const disconnectDeviceCredential = (credentialId: string): number => {
        let disconnected = 0;
        for (const server of [sockets.primary, sockets.tls, sockets.tunnel]) {
            if (!server) continue;
            for (const socket of server.sockets.sockets.values()) {
                const principal = (socket.data as Record<string, unknown>)[SOCKET_AUTH_PRINCIPAL_DATA_KEY];
                if (
                    typeof principal !== "object" ||
                    principal === null ||
                    (principal as Record<string, unknown>).kind !== "device" ||
                    (principal as Record<string, unknown>).credentialId !== credentialId
                ) {
                    continue;
                }
                socket.disconnect(true);
                disconnected += 1;
            }
        }
        return disconnected;
    };

    const disconnectSharedPasswordSockets = (): number => {
        let disconnected = 0;
        for (const server of [sockets.primary, sockets.tls, sockets.tunnel]) {
            if (!server) continue;
            for (const socket of server.sockets.sockets.values()) {
                const principal = (socket.data as Record<string, unknown>)[SOCKET_AUTH_PRINCIPAL_DATA_KEY];
                if (
                    typeof principal !== "object" ||
                    principal === null ||
                    (principal as Record<string, unknown>).kind !== "shared-password"
                ) {
                    continue;
                }
                socket.disconnect(true);
                disconnected += 1;
            }
        }
        return disconnected;
    };

    return {
        emitToDashboard,
        emitToDeviceScopes,
        disconnectDeviceCredential,
        disconnectSharedPasswordSockets,
        attach(listener, server) {
            sockets[listener] = server;
        },
        current(listener) {
            return sockets[listener];
        },
        detach(listener, expected) {
            if (sockets[listener] === expected) sockets[listener] = null;
        }
    };
}

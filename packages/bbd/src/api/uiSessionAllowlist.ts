import { AdminDashboardOperations as Dashboard } from "@bluebubbles/admin-contract";
import { failure, ResponseMessage, type ResponseFormat } from "@bluebubbles/protocol";

/**
 * What the dashboard's renderer session (principal `ui-session`) may call. Electron adds that
 * session to every request from the dashboard's own page without a native prompt, so any script
 * running in that page could use it; it must reach only what the dashboard itself needs.
 */
export interface UiSessionAllowlist {
    /** Operation names. executeOperation refuses every other operation for this session. */
    readonly operations: ReadonlySet<string>;
    /**
     * `METHOD /route` keys of routes that are not operations (binary routes). The HTTP adapter admits
     * this session only to these and to the listed operations' routes, before the body is read.
     */
    readonly manualRoutes: ReadonlySet<string>;
}

/**
 * The dashboard's reads, and the writes it makes over ordinary fetch: deleting scheduled messages
 * and its alert list. Everything the dashboard changes through Electron's confirmed bridge arrives
 * as `local-admin` instead, so no adminOnly operation is listed. Nor are creating and changing a
 * scheduled message: the daemon sends one later without asking again, so the dashboard sends those
 * two through the bridge, which asks on the Mac first. Nothing here sends, edits, unsends or deletes
 * a message, or reads message history.
 * packages/bbd/test/uiSessionAllowlist.test.ts pins this list against the dashboard's contract map.
 */
const DASHBOARD_SESSION_OPERATIONS = [
    Dashboard.getConfigSnapshot,
    Dashboard.getEnvironment,
    Dashboard.getCapabilityMatrix,
    Dashboard.getRuntimeIdentity,
    Dashboard.getAutoStartStatus,
    Dashboard.getKeepAwakeStatus,
    Dashboard.getFcmStatus,
    Dashboard.getWebPushStatus,
    Dashboard.listDevices,
    Dashboard.getFirebaseSetupStatus,
    Dashboard.getPublicIp,
    Dashboard.listContacts,
    Dashboard.contactPermissionStatus,
    Dashboard.getPermissions,
    Dashboard.getPrivateApiRequirements,
    Dashboard.getPrivateApiStatus,
    Dashboard.getTlsStatus,
    Dashboard.getFindMyKeyStatus,
    Dashboard.queryChats,
    Dashboard.listScheduledMessages,
    Dashboard.deleteScheduledMessage,
    Dashboard.deleteAllScheduledMessages,
    Dashboard.getStatisticsSnapshot,
    Dashboard.listAlerts,
    Dashboard.clearAlerts,
    Dashboard.markAlertsAsRead
];

export const DASHBOARD_SESSION_ALLOWLIST: UiSessionAllowlist = {
    operations: new Set(DASHBOARD_SESSION_OPERATIONS.map(operation => operation.name)),
    // The contact photos in the Contacts table (packages/ui/src/app/components/tables/ContactsTable.tsx).
    manualRoutes: new Set(["GET /api/v1/contact/:id/avatar"])
};

/** The fixed answer to any other call from the dashboard's session. */
export function uiSessionForbidden(): ResponseFormat<never> {
    return failure(403, ResponseMessage.FORBIDDEN, {
        type: "ui_session_forbidden",
        message: "the dashboard session does not permit this request"
    });
}

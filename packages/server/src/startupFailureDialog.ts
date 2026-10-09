import type { DaemonStartupPart } from "@bluebubbles/admin-contract";

/** Electron's log folder for Gator (app.getPath("logs")), written the way Finder's Go to Folder accepts it. */
export const GATOR_LOG_FOLDER = "~/Library/Logs/Gator";

/** The daemon did not become ready. `part` is the fixed part id the daemon reported, if it reported one. */
export class BackendStartupFailure extends Error {
    readonly part: DaemonStartupPart | undefined;

    constructor(message: string, part: DaemonStartupPart | undefined) {
        super(message);
        this.name = "BackendStartupFailure";
        this.part = part;
    }
}

/**
 * The detail text of the "Gator couldn't start" dialog, one item per line. `partLabel` is the
 * fixed label of the part the daemon reported; without one, the shell's own reason is shown.
 */
export function startupFailureDialogDetail(partLabel: string | undefined, shellReason: string): string {
    return [
        partLabel === undefined
            ? `Gator's background service stopped before it could say which part failed (${shellReason}).`
            : `The part that failed: ${partLabel}.`,
        "Gator will close now. Nothing was deleted.",
        "",
        `To find out why, click Open Log Folder (or open ${GATOR_LOG_FOLDER} in Finder) and read the last lines ` +
            "of bbd.log and startup-error.log. Then follow the section “Gator won't start” in the operator runbook."
    ].join("\n");
}

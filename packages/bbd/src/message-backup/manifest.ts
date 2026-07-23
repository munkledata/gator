import fsp from "node:fs/promises";
import path from "node:path";

/**
 * The incremental-state manifest, stored ON THE DESTINATION (`attachments-manifest.json`
 * at the backup root). Destination-authoritative by design: wiping or switching the
 * destination naturally triggers a full re-copy/re-export, and no local state can go
 * stale against the share. One file doubles as:
 *  - per-attachment copy state (guid -> relative path + size) for incremental copying;
 *  - per-chat export state (guid -> max message date + count) for skip-unchanged exports.
 *
 * A corrupt or missing manifest degrades to "empty" — all copies/exports are idempotent
 * overwrites, so the worst case is redundant work, never data loss.
 */

export interface ChatExportState {
    maxMessageDate: number;
    messageCount: number;
}

export interface AttachmentCopyState {
    /** Path relative to the backup's attachments/ dir. */
    path: string;
    size: number;
}

export interface BackupManifest {
    version: 1;
    chats: Record<string, ChatExportState>;
    attachments: Record<string, AttachmentCopyState>;
}

export const MANIFEST_NAME = "attachments-manifest.json";

export function emptyManifest(): BackupManifest {
    return { version: 1, chats: {}, attachments: {} };
}

export async function loadManifest(backupRoot: string): Promise<BackupManifest> {
    try {
        const raw = await fsp.readFile(path.join(backupRoot, MANIFEST_NAME), "utf8");
        const parsed = JSON.parse(raw) as Partial<BackupManifest>;
        if (parsed?.version !== 1 || typeof parsed.chats !== "object" || typeof parsed.attachments !== "object") {
            return emptyManifest();
        }
        return { version: 1, chats: parsed.chats ?? {}, attachments: parsed.attachments ?? {} };
    } catch {
        return emptyManifest();
    }
}

/** Write via `.partial` + rename so a crash mid-write never leaves a torn manifest. */
export async function saveManifest(backupRoot: string, manifest: BackupManifest): Promise<void> {
    await fsp.mkdir(backupRoot, { recursive: true });
    const target = path.join(backupRoot, MANIFEST_NAME);
    const partial = `${target}.partial`;
    await fsp.writeFile(partial, JSON.stringify(manifest), "utf8");
    await fsp.rename(partial, target);
}

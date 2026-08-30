import type { RendererLogEntry } from "@bluebubbles/admin-contract/shell";

export type { RendererLogEntry } from "@bluebubbles/admin-contract/shell";

/** Admit one detached daemon log entry before it crosses an Electron renderer boundary. */
export function parseRendererLogEntry(value: unknown): RendererLogEntry | null {
    if (!value || typeof value !== "object") return null;
    const entry = value as Record<string, unknown>;
    if (
        typeof entry.message !== "string" ||
        new TextEncoder().encode(entry.message).byteLength > 16 * 1024 ||
        typeof entry.type !== "string" ||
        !/^[a-z]{1,16}$/u.test(entry.type)
    ) {
        return null;
    }
    return { message: entry.message, type: entry.type };
}

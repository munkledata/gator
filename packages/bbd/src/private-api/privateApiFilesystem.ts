import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { isPrivateApiVolumeUuid } from "@bluebubbles/admin-contract";
import { minimalChildProcessEnv } from "../core/childProcessEnv";

export type PrivateApiVolumeResolver = (parentPath: string, currentDev: bigint) => string | undefined;

const LOOKUP_TIMEOUT_MS = 3_000;
const LOOKUP_MAX_BYTES = 512 * 1024;
const DEVICE_RE = /^disk[0-9]{1,5}(?:s[0-9]{1,5}){0,3}$/u;

interface MountedVolume {
    readonly uuid: string;
    readonly mountPoint: string;
    readonly mountIdentity: fs.BigIntStats;
}

function sameDirectory(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return (
        left.isDirectory() && right.isDirectory() && !left.isSymbolicLink() && !right.isSymbolicLink() &&
        left.dev === right.dev && left.ino === right.ino && left.uid === right.uid &&
        left.mode === right.mode && left.birthtimeNs === right.birthtimeNs
    );
}

/**
 * One lazy, bounded lookup context per ownership operation, never a process-wide dev/UUID cache.
 * df selects the actual mounted device for the pinned parent (including APFS firmlinks). Matching
 * only stat.dev against a list of mounts is ambiguous on Macs whose root and Data views share it.
 * diskutil supplies that device's persistent VolumeUUID, not its reboot-sensitive device number.
 */
export function createPrivateApiVolumeResolver(): PrivateApiVolumeResolver {
    let deadline: number | undefined;
    const volumes = new Map<string, MountedVolume | undefined>();
    const run = (command: string, args: string[], input?: string): string | undefined => {
        deadline ??= performance.now() + LOOKUP_TIMEOUT_MS;
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return undefined;
        const result = spawnSync(command, args, {
            encoding: "utf8",
            timeout: remaining,
            killSignal: "SIGKILL",
            maxBuffer: LOOKUP_MAX_BYTES,
            input,
            env: minimalChildProcessEnv(process.env, { LC_ALL: "C", LANG: "C" })
        });
        return result.status === 0 && !result.error && !result.signal ? result.stdout : undefined;
    };

    return (parentPath, currentDev) => {
        if (process.platform !== "darwin" || !path.isAbsolute(parentPath) ||
            path.resolve(parentPath) !== parentPath) return undefined;
        try {
            const before = fs.lstatSync(parentPath, { bigint: true });
            if (!before.isDirectory() || before.isSymbolicLink() || before.dev !== currentDev ||
                fs.realpathSync.native(parentPath) !== parentPath) return undefined;

            // The fixed POSIX output has one row for this one path. Its /dev/disk identity is
            // passed as an argv value, never interpolated into a shell command.
            const listing = run("/bin/df", ["-P", "-I", parentPath]);
            if (!listing) return undefined;
            const rows = listing.trim().split(/\r?\n/u);
            if (rows.length !== 2) return undefined;
            const row = rows[1]!.match(/^\/dev\/(disk[0-9]+(?:s[0-9]+)*)\s+\d+\s+\d+\s+-?\d+\s+\d+%\s+(\/[^\r\n]*)$/u);
            const device = row?.[1];
            const mountPoint = row?.[2];
            if (!device || !DEVICE_RE.test(device) || !mountPoint ||
                path.resolve(mountPoint) !== mountPoint ||
                fs.realpathSync.native(mountPoint) !== mountPoint) return undefined;

            if (!volumes.has(device)) {
                // Cache failures as well, so one operation never repeatedly invokes a failing
                // subprocess. Every subsequent public operation gets a new context.
                volumes.set(device, undefined);
                const output = run("/usr/sbin/diskutil", ["info", "-plist", device]);
                if (!output) return undefined;
                // The shared resolver is bundled into both ESM daemon code and the CommonJS
                // Electron shell. Use macOS's converter instead of an ESM-only parser dependency.
                const json = run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], output);
                if (!json) return undefined;
                const parsed: unknown = JSON.parse(json);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
                const info = parsed as Record<string, unknown>;
                if (info.DeviceIdentifier !== device || typeof info.VolumeUUID !== "string" ||
                    info.MountPoint !== mountPoint || !path.isAbsolute(mountPoint) ||
                    fs.realpathSync.native(mountPoint) !== mountPoint) return undefined;
                const uuid = info.VolumeUUID.toLowerCase();
                if (!isPrivateApiVolumeUuid(uuid)) return undefined;
                const mountIdentity = fs.lstatSync(mountPoint, { bigint: true });
                if (!mountIdentity.isDirectory() || mountIdentity.isSymbolicLink() ||
                    mountIdentity.dev !== currentDev) return undefined;
                volumes.set(device, { uuid, mountPoint, mountIdentity });
            }

            const volume = volumes.get(device);
            if (!volume || volume.mountPoint !== mountPoint) return undefined;
            const mountNow = fs.lstatSync(volume.mountPoint, { bigint: true });
            const after = fs.lstatSync(parentPath, { bigint: true });
            if (!sameDirectory(volume.mountIdentity, mountNow) || mountNow.dev !== currentDev ||
                fs.realpathSync.native(volume.mountPoint) !== volume.mountPoint ||
                !sameDirectory(before, after) || fs.realpathSync.native(parentPath) !== parentPath)
                return undefined;
            return volume.uuid;
        } catch {
            // Missing/ambiguous identity, inaccessible paths, and failed discovery grant no
            // authority. Never substitute a new device number or silently drop volume binding.
            return undefined;
        }
    };
}

import fs from "node:fs";
import path from "node:path";

export class TerminalRestartError extends Error {
    constructor() {
        super("Gator could not restart in Terminal. Quit and reopen Gator before trying again.");
        this.name = "TerminalRestartError";
    }
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export interface TerminalRestartPaths {
    programPath: string;
    tempPath: string;
    homePath: string;
    userName: string;
    parentPid: number;
}

export interface PreparedTerminalRestart {
    readonly commandPath: string;
    waitUntilReady(): Promise<void>;
    approveLaunch(): void;
    discard(): void;
}

/** Host-owned paths only. No renderer input, credential, config mutation, or shell profile is used. */
export function prepareTerminalRestart(options: TerminalRestartPaths): PreparedTerminalRestart {
    let directory: string | undefined;
    try {
        for (const value of [options.programPath, options.tempPath, options.homePath, options.userName]) {
            if (!value || /[\0\r\n]/.test(value)) throw new TerminalRestartError();
        }
        if (!Number.isSafeInteger(options.parentPid) || options.parentPid <= 1) throw new TerminalRestartError();
        if (!path.isAbsolute(options.programPath) || path.resolve(options.programPath) !== options.programPath) {
            throw new TerminalRestartError();
        }
        const executable = fs.lstatSync(options.programPath);
        if (!executable.isFile() || executable.isSymbolicLink()) throw new TerminalRestartError();
        fs.accessSync(options.programPath, fs.constants.X_OK);
        const temp = fs.realpathSync(options.tempPath);
        const tempStat = fs.lstatSync(temp);
        if (!tempStat.isDirectory() || tempStat.uid !== process.getuid?.() || (tempStat.mode & 0o022) !== 0) {
            throw new TerminalRestartError();
        }
        directory = fs.mkdtempSync(path.join(temp, "gator-terminal-"));
        fs.chmodSync(directory, 0o700);
        const owner = fs.lstatSync(directory);
        const commandPath = path.join(directory, "Gator.command");
        const readyPath = path.join(directory, "terminal.ready");
        const launchPath = path.join(directory, "launch.ready");
        const claimPath = path.join(directory, "claim");
        const assertDirectory = (): void => {
            const current = fs.lstatSync(directory!);
            if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== owner.dev ||
                current.ino !== owner.ino || current.uid !== owner.uid || (current.mode & 0o777) !== 0o700) {
                throw new TerminalRestartError();
            }
        };
        const discard = (): void => {
            try {
                assertDirectory();
                for (const target of [launchPath, readyPath, commandPath]) {
                    try { fs.unlinkSync(target); } catch { /* Only exact one-use artifacts. */ }
                }
                try { fs.rmdirSync(claimPath); } catch { /* An active Terminal may own the claim. */ }
                try { fs.rmdirSync(directory!); } catch { /* Never recursively remove a directory. */ }
            } catch { /* A replaced directory is not ours to clean. */ }
        };
        const script = [
            "#!/bin/sh", "umask 077",
            `if ! /bin/mkdir ${quote(claimPath)} 2>/dev/null; then exit 1; fi`,
            "cleanup() {",
            `  /bin/rm -f -- ${[commandPath, readyPath, launchPath].map(quote).join(" ")}`,
            `  /bin/rmdir -- ${quote(claimPath)} ${quote(directory)} 2>/dev/null || :`,
            "}", "trap cleanup 0", "trap 'exit 1' HUP INT TERM",
            "printf '%s\\n' 'Gator Terminal restart: waiting for confirmed shutdown.'",
            `printf 'ready\\n' > ${quote(readyPath)}`,
            "gator_restart_ticks=0",
            `while kill -0 ${options.parentPid} 2>/dev/null; do`,
            `  if [ ! -d ${quote(directory)} ] || [ "$gator_restart_ticks" -ge 2400 ]; then`,
            "    printf '%s\\n' 'Gator Terminal restart: handoff did not complete.'; exit 1",
            "  fi",
            "  gator_restart_ticks=$((gator_restart_ticks + 1))", "  /bin/sleep 0.1", "done",
            `if [ ! -f ${quote(launchPath)} ]; then`,
            "  printf '%s\\n' 'Gator Terminal restart: launch was not approved.'; exit 1", "fi",
            "cleanup", "trap - 0",
            "printf '%s\\n' 'Gator Terminal restart: starting installed app; live output follows.'",
            // Terminal can already be running with unrelated credentials or Electron overrides.
            // Reset its environment too, not just the environment of the open(1) launcher.
            `exec /usr/bin/env -i ${[
                `HOME=${options.homePath}`, `USER=${options.userName}`, `LOGNAME=${options.userName}`,
                "PATH=/usr/bin:/bin:/usr/sbin:/sbin", `TMPDIR=${temp}`, "LANG=en_US.UTF-8", "SHELL=/bin/sh"
            ].map(quote).join(" ")} ${quote(options.programPath)}`, ""
        ].join("\n");
        fs.writeFileSync(commandPath, script, { flag: "wx", mode: 0o700 });
        return {
            commandPath,
            async waitUntilReady() {
                const deadline = Date.now() + 20_000;
                while (Date.now() < deadline) {
                    assertDirectory();
                    try {
                        const fd = fs.openSync(readyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
                        try {
                            const stat = fs.fstatSync(fd);
                            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner.uid || stat.size > 6 ||
                                (stat.mode & 0o777) !== 0o600) {
                                throw new TerminalRestartError();
                            }
                            // The shell creates the file before its single printf write lands.
                            if (stat.size === 6) {
                                if (fs.readFileSync(fd, "utf8") !== "ready\n") throw new TerminalRestartError();
                                return;
                            }
                        } finally { fs.closeSync(fd); }
                    } catch (error) {
                        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
                            throw new TerminalRestartError();
                        }
                    }
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                throw new TerminalRestartError();
            },
            approveLaunch() {
                assertDirectory();
                fs.writeFileSync(launchPath, "launch\n", { flag: "wx", mode: 0o600 });
            },
            discard
        };
    } catch {
        // Preparation only owns the newly created empty directory/command, never app state.
        if (directory) {
            try { fs.unlinkSync(path.join(directory, "Gator.command")); } catch { /* Best effort. */ }
            try { fs.rmdirSync(directory); } catch { /* No recursive removal. */ }
        }
        throw new TerminalRestartError();
    }
}

export async function performTerminalRestart(options: {
    prepare(): PreparedTerminalRestart;
    openTerminal(commandPath: string): Promise<void>;
    stopBackend(): Promise<void>;
    exit(): void;
}): Promise<void> {
    let prepared: PreparedTerminalRestart | undefined;
    try {
        prepared = options.prepare();
        await options.openTerminal(prepared.commandPath);
        await prepared.waitUntilReady();
        await options.stopBackend();
        prepared.approveLaunch();
        options.exit();
    } catch {
        prepared?.discard();
        throw new TerminalRestartError();
    }
}

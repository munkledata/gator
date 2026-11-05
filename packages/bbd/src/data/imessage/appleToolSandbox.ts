import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { minimalChildProcessEnv } from "../../core/childProcessEnv";

/**
 * The only place that starts Apple's `sips`, `aa` and `afconvert` tools, and Gator's own
 * `gator-video-poster` (packages/video-poster), which reads videos with Apple's AVFoundation.
 *
 * These tools parse files that strangers can send:
 * - sips (Apple's ImageIO): photo attachments and synced chat backgrounds;
 * - aa (AppleArchive): archives;
 * - afconvert (AudioToolbox): voice messages;
 * - gator-video-poster (AVFoundation): video attachments.
 * So every run starts inside a deny-by-default macOS sandbox (`/usr/bin/sandbox-exec`). It allows
 * only that one input file, one output folder and sips' own temp files. With no network, no other
 * files and no other programs, a bug in Apple's parser cannot reach chat.db, Gator's state or the
 * RCS session, even though Gator itself has Full Disk Access.
 *
 * If the sandbox cannot start, the run fails with code ESANDBOX and callers fall back (no image
 * size, the original file served, no chat background, no video preview). The tools never run
 * unsandboxed.
 *
 * Checked on macOS 27 with synthetic files:
 * - sizes for PNG, JPEG, GIF, TIFF and HEIC;
 * - conversions to JPEG, PNG and GIF, from HEIC too and with resize;
 * - aa list and extract;
 * - posters from H.264 and HEVC videos, including a rotated one.
 * Two tools need one extra permission each:
 * - Decoding HEIC and video frames needs the IOSurface graphics driver, so sips conversions and
 *   gator-video-poster may open that one driver.
 * - afconvert finds its audio codecs through Apple's audio component registry, so afconvert runs
 *   may look up that one system service. Without it every codec, AAC included, is "unknown".
 */

const execFileAsync = promisify(execFile);

export interface AppleToolRun {
    /** Apple's tools by their fixed path, or Gator's bundled frame grabber by name. */
    tool: "/usr/bin/sips" | "/usr/bin/aa" | "/usr/bin/afconvert" | "gator-video-poster";
    /**
     * For gator-video-poster only: the bundled program, at the path the Electron shell checked
     * against its native manifest (BBD_VIDEO_POSTER_BIN).
     */
    toolPath?: string;
    args: readonly string[];
    /** The one file the tool may read. */
    inputPath: string;
    /** The one folder the tool may read and write, for runs that create files. */
    outputDirectory?: string;
    timeoutMs: number;
    maxBuffer: number;
}

/**
 * The sandbox rules for one run. Paths never appear in this text: they arrive as `-D` parameters,
 * so a crafted file name cannot change the rules.
 */
export function appleToolSandboxProfile(tool: AppleToolRun["tool"], hasOutput: boolean): string {
    const lines = [
        "(version 1)",
        "(deny default)",
        // Apple's baseline that every process needs: system libraries, frameworks and the like.
        '(import "system.sb")',
        '(allow process-exec (literal (param "TOOL")))',
        '(allow file-read* (literal (param "TOOL")) (literal (param "INPUT")))',
        "(allow file-read-metadata)"
    ];
    if (hasOutput) {
        lines.push('(allow file-read* file-write* (subpath (param "OUTPUT")))');
    }
    if (hasOutput && tool === "/usr/bin/sips") {
        // sips converts through '<UUID>' and '.<UUID>-<suffix>' files directly in the per-user temp
        // folder, and ignores TMPDIR. This allows only such names there, nothing inside folders.
        // (No {n} repeat counts: the sandbox regex engine silently fails them.)
        lines.push(
            '(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.?[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+(-[A-Za-z0-9]+)?$"))'
        );
    }
    if (hasOutput && (tool === "/usr/bin/sips" || tool === "gator-video-poster")) {
        // Decoding HEIC photos and video frames needs the IOSurface graphics driver, which Apple's
        // App Sandbox lets every sandboxed app open. Without it, sips still exits 0 but writes an
        // empty or all-black picture, and gator-video-poster reports "Cannot Decode".
        lines.push('(allow iokit-open-user-client (iokit-user-client-class "IOSurfaceRootUserClient"))');
    }
    if (tool === "/usr/bin/afconvert") {
        // AudioToolbox lists its codecs (the AAC encoder, the Opus decoder) through this registry,
        // which Apple's App Sandbox lets every sandboxed app reach. Checked on macOS 27: without it
        // afconvert reports "The format 'aac' is unknown"; with it, nothing else is needed.
        lines.push('(allow mach-lookup (global-name "com.apple.audio.AudioComponentRegistrar"))');
    }
    return lines.join("\n");
}

/**
 * The sandbox-exec arguments: the rules, the paths as -D values, then the tool and its arguments.
 * `realTool` is the program that runs, which is the tool's own fixed path unless one is given
 * (gator-video-poster's checked bundled path).
 */
export function appleToolSandboxArguments(
    run: AppleToolRun,
    realInput: string,
    realOutput?: string,
    realTool: string = run.tool
): string[] {
    return [
        "-p",
        appleToolSandboxProfile(run.tool, realOutput !== undefined),
        "-D",
        `TOOL=${realTool}`,
        "-D",
        `INPUT=${realInput}`,
        ...(realOutput !== undefined ? ["-D", `OUTPUT=${realOutput}`] : []),
        realTool,
        ...run.args
    ];
}

/** Run sips, aa, afconvert or gator-video-poster inside its sandbox and return what it printed. */
export async function runAppleToolInSandbox(run: AppleToolRun): Promise<string> {
    // The sandbox matches real paths only (a /tmp path given for a /private/tmp file is denied).
    const realInput = await fs.promises.realpath(run.inputPath);
    const realOutput =
        run.outputDirectory === undefined ? undefined : await fs.promises.realpath(run.outputDirectory);
    let realTool: string = run.tool;
    if (run.tool === "gator-video-poster") {
        if (!run.toolPath) throw new Error("gator-video-poster needs the bundled program's path");
        realTool = await fs.promises.realpath(run.toolPath);
    }
    try {
        const { stdout } = await execFileAsync(
            "/usr/bin/sandbox-exec",
            appleToolSandboxArguments(run, realInput, realOutput, realTool),
            {
                env: minimalChildProcessEnv(),
                shell: false,
                timeout: run.timeoutMs,
                killSignal: "SIGKILL",
                maxBuffer: run.maxBuffer
            }
        );
        return stdout;
    } catch (error) {
        // sandbox-exec itself is missing, or it could not set up the sandbox or start the tool.
        const { code, stderr } = (error ?? {}) as { code?: unknown; stderr?: unknown };
        if (code === "ENOENT" || (typeof stderr === "string" && stderr.startsWith("sandbox-exec:"))) {
            throw Object.assign(new Error("image tool sandbox could not start"), { code: "ESANDBOX" });
        }
        throw error;
    }
}

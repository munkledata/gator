/**
 * The launchd plist behind the dashboard's "Auto Start Method" setting: host-platform/autoStart.ts
 * writes it so Gator.app starts at login, with KeepAlive false (quitting the app really quits it).
 *
 * It is a per-user **LaunchAgent** (`gui/<uid>` domain), not a system `LaunchDaemon`: TCC grants
 * (Full Disk Access, Automation) and the keychain only work for a program in the user's GUI session.
 */

export interface LaunchAgentConfig {
    /** Reverse-DNS label, e.g. "app.bluebubbles.bbd". */
    label: string;
    /** Absolute path to the daemon executable. */
    programPath: string;
    args?: readonly string[];
    keepAlive?: boolean;
    runAtLoad?: boolean;
    stdoutPath?: string;
    stderrPath?: string;
    /** Extra environment for the agent. */
    environment?: Record<string, string>;
}

const INVALID_XML_ERROR = "LaunchAgent configuration contains invalid XML characters.";

function plistArray(values: readonly string[]): string {
    return ["<array>", ...values.map(v => `        <string>${escapeXml(v)}</string>`), "    </array>"].join("\n");
}

function plistDict(entries: Record<string, string>): string {
    const lines = Object.entries(entries).flatMap(([k, v]) => [
        `        <key>${escapeXml(k)}</key>`,
        `        <string>${escapeXml(v)}</string>`
    ]);
    return ["<dict>", ...lines, "    </dict>"].join("\n");
}

function escapeXml(s: string): string {
    for (const character of s) {
        const codePoint = character.codePointAt(0)!;
        const valid =
            codePoint === 0x09 ||
            codePoint === 0x0a ||
            codePoint === 0x0d ||
            (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
            (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
            (codePoint >= 0x10000 && codePoint <= 0x10ffff);
        if (!valid) throw new Error(INVALID_XML_ERROR);
    }
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Generate the LaunchAgent plist XML for the given config. */
export function generateLaunchAgentPlist(config: LaunchAgentConfig): string {
    const programArguments = [config.programPath, ...(config.args ?? [])];
    const rows: string[] = [
        `    <key>Label</key>\n    <string>${escapeXml(config.label)}</string>`,
        `    <key>ProgramArguments</key>\n    ${plistArray(programArguments)}`,
        `    <key>RunAtLoad</key>\n    <${config.runAtLoad === false ? "false" : "true"}/>`,
        `    <key>KeepAlive</key>\n    <${config.keepAlive === false ? "false" : "true"}/>`
    ];
    if (config.stdoutPath) rows.push(`    <key>StandardOutPath</key>\n    <string>${escapeXml(config.stdoutPath)}</string>`);
    if (config.stderrPath) rows.push(`    <key>StandardErrorPath</key>\n    <string>${escapeXml(config.stderrPath)}</string>`);
    if (config.environment) rows.push(`    <key>EnvironmentVariables</key>\n    ${plistDict(config.environment)}`);

    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${rows.join("\n")}
</dict>
</plist>
`;
}

/**
 * Environment values an ordinary macOS child may inherit from the Electron shell.
 *
 * This is an allowlist: new cloud, signing, developer-tool, or bootstrap credentials therefore
 * stay out of descendants by default. A launch site may add only the values in that child's
 * reviewed contract through `additions`.
 */
const CHILD_PROCESS_ENV_ALLOWLIST = [
    "HOME",
    "PATH",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "__CF_USER_TEXT_ENCODING",
    "XPC_FLAGS",
    "XPC_SERVICE_NAME"
] as const;

export type ChildProcessEnvSource = Readonly<Record<string, string | undefined>>;

/** Build a fresh least-privilege environment for one child process. */
export function minimalChildProcessEnv(
    source: ChildProcessEnvSource = process.env,
    additions: ChildProcessEnvSource = {}
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of CHILD_PROCESS_ENV_ALLOWLIST) {
        const value = source[key];
        if (value !== undefined) env[key] = value;
    }
    for (const [key, value] of Object.entries(additions)) {
        if (value !== undefined) env[key] = value;
    }
    return env;
}

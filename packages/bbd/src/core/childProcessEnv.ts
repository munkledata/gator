/**
 * Environment values that ordinary native child processes may inherit from the daemon.
 *
 * This is intentionally an allowlist instead of a denylist: newly introduced credentials
 * (cloud tokens, signing passwords, BBD_* bootstrap secrets, and similar values) therefore stay
 * out of descendants by default. Callers with a real child contract may add specific values via
 * `additions`; that explicit exception is visible at the spawn site and can be reviewed there.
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

/** Build a fresh, least-privilege environment for a child process. */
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

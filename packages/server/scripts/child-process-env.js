"use strict";

// Keep build/signing tools in the same ordinary macOS user session without forwarding the
// developer shell's cloud, GitHub, SSH-agent, signing, Node, or dynamic-loader credentials.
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
];

function minimalChildProcessEnv(source = process.env, additions = {}) {
    const env = {};
    for (const key of CHILD_PROCESS_ENV_ALLOWLIST) {
        if (source[key] !== undefined) env[key] = source[key];
    }
    for (const [key, value] of Object.entries(additions)) {
        if (value !== undefined) env[key] = value;
    }
    return env;
}

exports.minimalChildProcessEnv = minimalChildProcessEnv;

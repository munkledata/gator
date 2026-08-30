/**
 * Logging as an injectable abstraction.
 *
 * In the legacy server, `Logger.ts` imports `Server`, and every log call funnels
 * through `Server().log()`, which mutates `notificationCount`, pokes the alerts
 * interface, and emits to the UI — a hard circular dependency that makes the
 * god-object impossible to isolate or test.
 *
 * bbd inverts this: the core depends only on the {@link Logger} interface. The
 * production daemon uses {@link createConsoleLogger}; its configured sink also
 * feeds the bounded in-memory log stream and rotating file log. Warnings and above
 * are always persisted, while `persistLogs` includes lower levels. Keeping
 * the interface independent from those sinks makes tests and future logger changes
 * local to the composition root.
 */

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface Logger {
    trace(msg: string, ...args: unknown[]): void;
    debug(msg: string, ...args: unknown[]): void;
    info(msg: string, ...args: unknown[]): void;
    warn(msg: string, ...args: unknown[]): void;
    error(msg: string, ...args: unknown[]): void;
    fatal(msg: string, ...args: unknown[]): void;
    /** Derive a logger that tags every line with additional bindings. */
    child(bindings: Record<string, unknown>): Logger;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60
};

interface ConsoleLoggerOptions {
    level?: LogLevel;
    bindings?: Record<string, unknown>;
    /** Sink, primarily for tests. Defaults to console. */
    sink?: (level: LogLevel, line: string, bindings: Record<string, unknown>) => void;
}

/**
 * The zero-dependency logger used by production and tests. Production supplies a
 * buffered sink in `daemon-entry.ts`; `backend.ts` also tees warnings and above to
 * the rotating file sink and includes lower levels when `persistLogs` is enabled.
 */
export function createConsoleLogger(name: string, opts: ConsoleLoggerOptions = {}): Logger {
    const threshold = LEVEL_ORDER[opts.level ?? "info"];
    const bindings = { component: name, ...opts.bindings };
    const sink =
        opts.sink ??
        ((level, line) => {
            const fn = level === "error" || level === "fatal" ? console.error : console.log;
            fn(line);
        });

    const log = (level: LogLevel, msg: string, args: unknown[]): void => {
        if (LEVEL_ORDER[level] < threshold) return;
        const suffix = args.length ? " " + args.map(stringify).join(" ") : "";
        const safeBindings = redact(bindings, new WeakSet<object>()) as Record<string, unknown>;
        sink(level, sanitizeLogText(`[${level}] ${name}: ${msg}${suffix}`), safeBindings);
    };

    return {
        trace: (m, ...a) => log("trace", m, a),
        debug: (m, ...a) => log("debug", m, a),
        info: (m, ...a) => log("info", m, a),
        warn: (m, ...a) => log("warn", m, a),
        error: (m, ...a) => log("error", m, a),
        fatal: (m, ...a) => log("fatal", m, a),
        child: extra => createConsoleLogger(name, { ...opts, bindings: { ...bindings, ...extra } })
    };
}

/**
 * Keys whose values are never useful enough in a log to justify their exposure. This remains a
 * defense-in-depth net: high-risk call sites should log reviewed metadata instead of relying on
 * pattern matching, but interpolated strings and Error stacks are sanitized as well so one missed
 * call site cannot trivially copy a credential or private message into every sink.
 */
const SECRET_KEY_RE =
    /password|passwd|passphrase|token|secret|private[-_]?key|privatekey|authorization|api[-_]?key|credential|cookie|signature/i;
const PRIVATE_CONTENT_KEY_RE =
    /^(?:message|messageText|privateMessage|private_message|text|body|content|caption|payload|data|dataBase64|attributedBody|attachmentPath|filePath)$/i;
const GOOGLE_COOKIE_KEY_RE =
    /^(?:SID|HSID|SSID|APISID|SAPISID|OSID|LSID|SIDCC|NID|AEC|SOCS|OTZ|CONSENT|ACCOUNT_CHOOSER|GAPS|COMPASS|__Secure-[A-Za-z0-9_-]+|__Host-[A-Za-z0-9_-]+)$/;
const REDACTED = "[redacted]";
const PRIVATE_PATH = "[private-path]";

const SECRET_LABELS = [
    "password",
    "passwd",
    "passphrase",
    "token",
    "access[-_]?token",
    "refresh[-_]?token",
    "id[-_]?token",
    "secret",
    "client[-_]?secret",
    "webhook[-_]?secret",
    "private[-_]?key",
    "api[-_]?key",
    "authorization",
    "proxy[-_]?authorization",
    "credential",
    "cookie",
    "set[-_]?cookie",
    "x[-_]?bb[-_]?signature",
    "private[-_]?message",
    "message[-_]?content",
    "attachment[-_]?path",
    "file[-_]?path",
    "dataBase64"
].join("|");

const LABELED_SECRET_RE = new RegExp(
    `(["']?)(${SECRET_LABELS})\\1\\s*[:=]\\s*(?:\\[redacted\\]|"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;}\\]]+)`,
    "gi"
);
const GOOGLE_COOKIE_VALUE_RE =
    /\b(SID|HSID|SSID|APISID|SAPISID|OSID|LSID|SIDCC|NID|AEC|SOCS|OTZ|CONSENT|ACCOUNT_CHOOSER|GAPS|COMPASS|__Secure-[A-Za-z0-9_-]+|__Host-[A-Za-z0-9_-]+)(?:\s*[:=]\s*|\s+)(?:\[redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[^\s,;]+/gi;
const COOKIE_HEADER_RE = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi;
const WEB_URL_RE = /\b(?:https?|wss?):\/\/[^\s<>"']+/gi;
const UNIX_PRIVATE_PATH_RE =
    /\/(?:Users|home)\/[^\s\r\n,;)\]}]+|\/(?:private\/)?var\/folders\/[^\s\r\n,;)\]}]+|\/(?:private\/)?tmp\/[^\s\r\n,;)\]}]+/g;
const WINDOWS_PRIVATE_PATH_RE = /\b[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\s\r\n,;)\]}]+/gi;
const UNC_PRIVATE_PATH_RE = /\\\\[^\\\s]+\\[^\s\r\n,;)\]}]+/g;
const QUOTED_PRIVATE_PATH_RE =
    /(["'])(?:\/(?:Users|home)\/|\/(?:private\/)?var\/folders\/|\/(?:private\/)?tmp\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\|\\\\[^\\\s]+\\)[^"'\r\n]+\1/gi;

/**
 * Produce a useful URL label without user-info, path values, query values, or fragments. Keeping
 * the scheme and host is enough to diagnose which service/setting failed without
 * retaining the credential-bearing request URL itself. The label deliberately contains no `://`
 * sequence so repeated sanitization by the logger, memory buffer, and file sink is idempotent.
 */
function safeUrlLabel(raw: string): string {
    let candidate = raw;
    let suffix = "";
    while (/[),.;\]}]$/.test(candidate)) {
        suffix = candidate.slice(-1) + suffix;
        candidate = candidate.slice(0, -1);
    }
    try {
        const url = new URL(candidate);
        const details: string[] = [`scheme=${url.protocol.slice(0, -1)}`, `host=${url.host}`];
        if (url.username || url.password) details.push("userinfo=[redacted]");
        if (url.pathname && url.pathname !== "/") details.push("path=[redacted]");
        if (url.search) details.push("query=[redacted]");
        if (url.hash) details.push("fragment=[redacted]");
        return `<url ${details.join(" ")}>${suffix}`;
    } catch {
        return `[redacted-url]${suffix}`;
    }
}

/**
 * Sanitize already-flattened log text before it reaches console, memory, live subscribers, or
 * disk. It intentionally handles only high-confidence forms; arbitrary prose cannot be reliably
 * classified as private message content, so call sites must still avoid logging payload bodies.
 */
export function sanitizeLogText(value: string): string {
    return value
        .replace(WEB_URL_RE, safeUrlLabel)
        .replace(AUTH_SCHEME_RE, (_match, scheme: string) => `${scheme} ${REDACTED}`)
        .replace(COOKIE_HEADER_RE, (_match, header: string) => `${header}: ${REDACTED}`)
        .replace(GOOGLE_COOKIE_VALUE_RE, (_match, key: string) => `${key}=${REDACTED}`)
        .replace(LABELED_SECRET_RE, (_match, _quote: string, key: string) => `${key}=${REDACTED}`)
        .replace(QUOTED_PRIVATE_PATH_RE, (_match, quote: string) => `${quote}${PRIVATE_PATH}${quote}`)
        .replace(WINDOWS_PRIVATE_PATH_RE, PRIVATE_PATH)
        .replace(UNC_PRIVATE_PATH_RE, PRIVATE_PATH)
        .replace(UNIX_PRIVATE_PATH_RE, PRIVATE_PATH);
}

/** Recursively copy a value, replacing secret-keyed leaves with a placeholder. Cycle-safe. */
const redact = (v: unknown, seen: WeakSet<object>): unknown => {
    if (typeof v === "string") return sanitizeLogText(v);
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v as object)) return "[circular]";
    seen.add(v as object);
    if (Array.isArray(v)) return v.map(item => redact(item, seen));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] =
            SECRET_KEY_RE.test(k) || PRIVATE_CONTENT_KEY_RE.test(k) || GOOGLE_COOKIE_KEY_RE.test(k)
                ? REDACTED
                : redact(val, seen);
    }
    return out;
};

const stringify = (v: unknown): string => {
    if (v instanceof Error) return sanitizeLogText(v.stack ?? `${v.name}: ${v.message}`);
    if (typeof v === "object" && v !== null) {
        try {
            return JSON.stringify(redact(v, new WeakSet<object>()));
        } catch {
            return sanitizeLogText(String(v));
        }
    }
    return sanitizeLogText(String(v));
};

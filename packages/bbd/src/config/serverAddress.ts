/**
 * The public-facing server address must be https. Clients reach the server over the
 * internet, so an http:// address would expose the password and message traffic in
 * the clear. We still permit http for loopback and private-LAN hosts — that's the
 * legitimate "LAN URL" case where there's no certificate and no internet exposure.
 */

// This deny-list intentionally rejects C0/C1 control bytes in a persisted network endpoint.
// eslint-disable-next-line no-control-regex
const SERVER_ADDRESS_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

function parseHttpServerAddress(value: string): URL | null {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
    } catch {
        return null;
    }
}

function isPrivateIpv4OrName(host: string): boolean {
    if (/^localhost$/iu.test(host)) return true;
    const parts = host.split(".");
    if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/u.test(part))) return false;
    const octets = parts.map(Number);
    if (octets.some(octet => octet > 255)) return false;
    const [first, second] = octets;
    return (
        first === 127 ||
        first === 10 ||
        (first === 192 && second === 168) ||
        (first === 172 && second !== undefined && second >= 16 && second <= 31)
    );
}

function isPrivateHost(parsed: URL): boolean {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/u, "");
    if (host === "::1" || isPrivateIpv4OrName(host)) return true;
    // Unique-local IPv6 (fc00::/7) and link-local IPv6 (fe80::/10) are LAN-only equivalents.
    if (/^f[cd][0-9a-f]{2}:/iu.test(host) || /^fe[89ab][0-9a-f]:/iu.test(host)) return true;

    // WHATWG canonicalizes `::ffff:192.168.1.5` to `::ffff:c0a8:105`. Convert the final
    // two hextets back to dotted IPv4 so mapped public addresses cannot masquerade as LAN hosts.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(host);
    if (!mapped) return false;
    const high = Number.parseInt(mapped[1]!, 16);
    const low = Number.parseInt(mapped[2]!, 16);
    return isPrivateIpv4OrName(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`);
}

/** True if `value` is an insecure http:// URL aimed at a public (non-LAN) host. */
export function isInsecurePublicUrl(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const candidate = value.trim();
    if (!/^http:/iu.test(candidate)) return false;
    const parsed = parseHttpServerAddress(candidate);
    if (!parsed || parsed.protocol !== "http:") {
        // An unparseable http:// string isn't a valid LAN address either — reject it.
        return true;
    }
    return !isPrivateHost(parsed);
}

/**
 * Whether a value is safe to persist as the public server address.
 *
 * Undefined means the setting was not part of a patch and the empty string clears it. Every
 * non-empty value must otherwise be a canonical HTTP(S) URL with no surrounding whitespace,
 * userinfo, query, or fragment. A reusable credential must never enter a public address that can
 * be copied into QR codes, events, pushes, or proxy logs. Public endpoints require HTTPS; loopback
 * and private-LAN endpoints may use HTTP.
 */
export function isSecureServerAddress(value: unknown): boolean {
    if (value === undefined || value === "") return true;
    if (typeof value !== "string" || value !== value.trim() || SERVER_ADDRESS_CONTROL_CHARACTERS.test(value)) {
        return false;
    }

    const parsed = parseHttpServerAddress(value);
    if (!parsed || parsed.hostname.length === 0) return false;

    // Reject even empty `?` / `#` delimiters. Persisted server addresses are base locations, not
    // request URLs; callers add reviewed paths and short-lived download grants separately.
    if (value.includes("?") || value.includes("#")) return false;

    // WHATWG drops an empty `@` marker, so inspect the raw authority as well as the parsed fields.
    const authorityMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/iu.exec(value);
    if (!authorityMatch) return false;
    const authority = authorityMatch[1] ?? "";
    if (authority.includes("@") || parsed.username.length > 0 || parsed.password.length > 0) return false;

    return parsed.protocol === "https:" || isPrivateHost(parsed);
}

/** Throw a clear error if the address is an insecure public http:// URL. */
export function assertSecureServerAddress(value: unknown): void {
    if (isInsecurePublicUrl(value)) {
        throw new Error("Insecure http:// server addresses are not allowed — use https://");
    }
}

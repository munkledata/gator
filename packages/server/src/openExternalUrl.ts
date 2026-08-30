export const MAX_EXTERNAL_URL_BYTES = 2_048;

export type ExternalUrlOpener = (url: string) => Promise<unknown>;

export type OpenExternalUrlResult =
    | { success: true }
    | { success: false; message: string };

const invalidUrl = (): OpenExternalUrlResult => ({
    success: false,
    message: "Only a bounded credential-free http(s) URL may be opened"
});

const openFailed = (): OpenExternalUrlResult => ({
    success: false,
    message: "The URL could not be opened"
});

function byteLength(value: string): number {
    return new TextEncoder().encode(value).byteLength;
}

/** Return one bounded, credential-free canonical URL or null without invoking host effects. */
export function canonicalExternalHttpUrl(input: unknown): string | null {
    if (
        typeof input !== "string" ||
        input.length > MAX_EXTERNAL_URL_BYTES ||
        byteLength(input) > MAX_EXTERNAL_URL_BYTES
    ) {
        return null;
    }

    let parsed: URL;
    try {
        parsed = new URL(input);
    } catch {
        return null;
    }
    if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username !== "" ||
        parsed.password !== ""
    ) {
        return null;
    }

    const canonicalUrl = parsed.toString();
    return byteLength(canonicalUrl) <= MAX_EXTERNAL_URL_BYTES ? canonicalUrl : null;
}

/** Validate renderer input and report success only after the host opener actually resolves. */
export async function openExternalUrl(input: unknown, opener: ExternalUrlOpener): Promise<OpenExternalUrlResult> {
    const canonicalUrl = canonicalExternalHttpUrl(input);
    if (canonicalUrl === null) return invalidUrl();

    try {
        await opener(canonicalUrl);
    } catch {
        return openFailed();
    }
    return { success: true };
}

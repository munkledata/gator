const CRLF = "\r\n";
const LOCATION_NAME = "Current Location";

export const VLOCATION_FILE_NAME = "Current-Location-CL.loc.vcf";

function normalizeCoordinate(value: number, minimum: number, maximum: number, name: string): number {
    if (!Number.isFinite(value) || value < minimum || value > maximum) {
        throw new RangeError(`${name} must be finite and between ${minimum} and ${maximum}`);
    }
    return Object.is(value, -0) ? 0 : value;
}

/** Six decimal places preserve roughly decimetre precision without scientific notation. */
export function serializeVLocationCoordinate(value: number): string {
    const normalized = Object.is(value, -0) ? 0 : value;
    const serialized = normalized.toFixed(6).replace(/0+$/u, "").replace(/\.$/u, "");
    return serialized === "-0" ? "0" : serialized;
}

/** Build the one canonical Apple location card accepted by the dedicated helper command. */
export function buildVLocation(latitude: number, longitude: number): string {
    const safeLatitude = normalizeCoordinate(latitude, -90, 90, "latitude");
    const safeLongitude = normalizeCoordinate(longitude, -180, 180, "longitude");
    const latitudeText = serializeVLocationCoordinate(safeLatitude);
    const longitudeText = serializeVLocationCoordinate(safeLongitude);
    const coordinates = `${latitudeText}\\,${longitudeText}`;

    return [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "PRODID:-//Apple Inc.//macOS 13.0//EN",
        `N:;${LOCATION_NAME};;;`,
        `FN:${LOCATION_NAME}`,
        `URL;type=pref:https://maps.apple.com/?ll=${coordinates}&q=${coordinates}`,
        "END:VCARD",
        ""
    ].join(CRLF);
}

/** Parse only byte-for-byte canonical cards produced by {@link buildVLocation}. */
export function parseCanonicalVLocation(value: string): { latitude: number; longitude: number } | null {
    const match = value.match(
        /^BEGIN:VCARD\r\nVERSION:3\.0\r\nPRODID:-\/\/Apple Inc\.\/\/macOS 13\.0\/\/EN\r\nN:;Current Location;;;\r\nFN:Current Location\r\nURL;type=pref:https:\/\/maps\.apple\.com\/\?ll=(-?(?:0|[1-9]\d*)(?:\.\d+)?)\\,(-?(?:0|[1-9]\d*)(?:\.\d+)?)&q=\1\\,\2\r\nEND:VCARD\r\n$/u
    );
    if (!match) return null;
    const latitude = Number(match[1]);
    const longitude = Number(match[2]);
    try {
        if (buildVLocation(latitude, longitude) !== value) return null;
    } catch {
        return null;
    }
    return { latitude, longitude };
}

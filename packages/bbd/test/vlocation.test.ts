import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildVLocation,
    parseCanonicalVLocation,
    serializeVLocationCoordinate,
    VLOCATION_FILE_NAME
} from "../src/messaging/vlocation";

test("buildVLocation emits one bounded canonical latitude-longitude card", () => {
    const card = buildVLocation(37.7749, -122.4194);
    assert.equal(VLOCATION_FILE_NAME, "Current-Location-CL.loc.vcf");
    assert.equal(
        card,
        [
            "BEGIN:VCARD",
            "VERSION:3.0",
            "PRODID:-//Apple Inc.//macOS 13.0//EN",
            "N:;Current Location;;;",
            "FN:Current Location",
            "URL;type=pref:https://maps.apple.com/?ll=37.7749\\,-122.4194&q=37.7749\\,-122.4194",
            "END:VCARD",
            ""
        ].join("\r\n")
    );
    assert.deepEqual(parseCanonicalVLocation(card), { latitude: 37.7749, longitude: -122.4194 });
});

test("location coordinate serialization is deterministic and never emits negative zero", () => {
    assert.equal(serializeVLocationCoordinate(-0), "0");
    assert.equal(serializeVLocationCoordinate(1.25), "1.25");
    assert.equal(serializeVLocationCoordinate(0.0000004), "0");
    assert.equal(serializeVLocationCoordinate(-0.0000004), "0");
    assert.equal(serializeVLocationCoordinate(-33.8688), "-33.8688");
    assert.deepEqual(parseCanonicalVLocation(buildVLocation(-0.0000004, -0.0000004)), {
        latitude: 0,
        longitude: 0
    });
});

test("buildVLocation rejects non-finite and out-of-range coordinates", () => {
    for (const input of [
        [Number.NaN, 0],
        [Number.POSITIVE_INFINITY, 0],
        [90.000001, 0],
        [-90.000001, 0],
        [0, 180.000001],
        [0, -180.000001]
    ] as const) {
        assert.throws(() => buildVLocation(input[0], input[1]), RangeError);
    }
});

test("canonical parsing rejects widened, mismatched, and noncanonical cards", () => {
    const card = buildVLocation(-33.8688, 151.2093);
    assert.equal(parseCanonicalVLocation(card.replace("&q=-33.8688\\,151.2093", "&q=0\\,0")), null);
    assert.equal(parseCanonicalVLocation(card.replace("FN:Current Location", "FN:Home")), null);
    assert.equal(parseCanonicalVLocation(card.replace("-33.8688", "-033.868800")), null);
    assert.equal(parseCanonicalVLocation(card.replace("END:VCARD", "NOTE:private\r\nEND:VCARD")), null);
});

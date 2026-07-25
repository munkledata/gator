import { test } from "node:test";
import assert from "node:assert/strict";
import {
    detectMacOSVersion,
    computeCapabilities,
    helperDylibDir,
    macOSVersionString
} from "../src/host-platform/capabilities";

test("maps Darwin release strings to macOS versions", () => {
    assert.equal(detectMacOSVersion("25.5.0").major, 26);
    assert.equal(detectMacOSVersion("25.5.0").name, "Tahoe");
    assert.equal(detectMacOSVersion("24.0.0").major, 15);
    assert.equal(detectMacOSVersion("24.0.0").name, "Sequoia");
    assert.equal(detectMacOSVersion("22.6.0").major, 13);
    assert.equal(detectMacOSVersion("22.6.0").name, "Ventura");
    assert.equal(detectMacOSVersion("20.0.0").major, 11);
    assert.equal(detectMacOSVersion("20.0.0").name, "Big Sur");
});

test("maps legacy 10.x Darwin releases", () => {
    const v = detectMacOSVersion("19.6.0");
    assert.equal(v.major, 10);
    assert.equal(v.minor, 15);
    assert.equal(v.name, "10.15"); // legacy releases get a "10.x" name, not a marketing name
});

test("falls back to a 'macOS <major>' name for majors beyond the name table", () => {
    // Darwin 26 → macOS 27, which has no marketing name yet.
    const v = detectMacOSVersion("26.0.0");
    assert.equal(v.major, 27);
    assert.equal(v.name, "macOS 27");
});

test("helperDylibDir selects the macos11 build on Big Sur+ and macos10 on legacy", () => {
    assert.equal(helperDylibDir(11), "macos11");
    assert.equal(helperDylibDir(26), "macos11");
    assert.equal(helperDylibDir(10), "macos10");
});

test("macOSVersionString returns a human-readable name + version number", () => {
    const s = macOSVersionString();
    assert.equal(typeof s, "string");
    assert.ok(s.length > 0);
    // Always "<name> <version>" or "macOS <version>" — must carry a numeric version.
    assert.match(s, /\d/);
});

test("derives version-gated features from the major", () => {
    const tahoe = computeCapabilities({ version: detectMacOSVersion("25.5.0") });
    assert.equal(tahoe.supportsEditMessage, true); // 13+
    assert.equal(tahoe.supportsMarkUnread, true);
    assert.equal(tahoe.supportsReplies, true);

    const bigSur = computeCapabilities({ version: detectMacOSVersion("20.0.0") });
    assert.equal(bigSur.supportsReplies, true); // 11+
    assert.equal(bigSur.supportsGroupPhoto, true); // 11+
    assert.equal(bigSur.supportsPinnedChats, true); // 11+
    assert.equal(bigSur.supportsHandwritingPreview, true); // 11+
    assert.equal(bigSur.supportsEditMessage, false); // needs 13+
    assert.equal(bigSur.supportsUnsendMessage, false); // needs 13+
    assert.equal(bigSur.supportsFocusStatus, false); // needs 12+
    assert.equal(bigSur.supportsForceNotify, false); // needs 12+
});

test("flips the 12+ focus/force-notify gates on at Monterey", () => {
    // Darwin 21 → macOS 12 (Monterey).
    const monterey = computeCapabilities({ version: detectMacOSVersion("21.0.0") });
    assert.equal(monterey.version.major, 12);
    assert.equal(monterey.supportsFocusStatus, true); // 12+
    assert.equal(monterey.supportsForceNotify, true); // 12+
    assert.equal(monterey.supportsEditMessage, false); // still needs 13+
    assert.equal(monterey.supportsUnsendMessage, false); // still needs 13+
});

test("injectionViable is a separate (SIP) input, defaulting to false", () => {
    assert.equal(computeCapabilities({ version: detectMacOSVersion("25.5.0") }).injectionViable, false);
    assert.equal(
        computeCapabilities({ version: detectMacOSVersion("25.5.0"), injectionViable: true }).injectionViable,
        true
    );
});

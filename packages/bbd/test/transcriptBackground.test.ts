import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { extractBackgroundChannelGuid } from "../src/data/imessage/transcriptBackground";

// Mint a real binary plist (flat dict — the shape of chat.properties) via plutil, so the
// positive path exercises the same bplist-parser code that runs against live chat.db data.
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbg-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("extractBackgroundChannelGuid: reads the GUID from a real binary-plist properties blob", () => {
    const guid = "A2EA440B-8005-460A-A0DC-3E5CC25F0DEB";
    const blob = binaryPlist(
        `<key>backgroundChannelGUID</key><string>${guid}</string><key>pv</key><integer>34</integer>`
    );
    assert.equal(extractBackgroundChannelGuid(blob), guid);
});

test("extractBackgroundChannelGuid: null when the chat has no background key", () => {
    const blob = binaryPlist(`<key>pv</key><integer>34</integer><key>shouldForceToSMS</key><false/>`);
    assert.equal(extractBackgroundChannelGuid(blob), null);
});

test("extractBackgroundChannelGuid: safe (null, never throws) on junk / non-buffer / non-bplist", () => {
    assert.equal(extractBackgroundChannelGuid(null), null);
    assert.equal(extractBackgroundChannelGuid(undefined), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.alloc(0)), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.from("not a plist at all")), null);
    assert.equal(extractBackgroundChannelGuid(Buffer.from("bplist00\x00\x01garbage-bytes")), null);
    assert.equal(extractBackgroundChannelGuid("bplist00" as unknown), null);
});

test("extractBackgroundChannelGuid: rejects a GUID with path-traversal / unsafe chars", () => {
    const blob = binaryPlist(`<key>backgroundChannelGUID</key><string>../../../etc/passwd</string>`);
    assert.equal(extractBackgroundChannelGuid(blob), null);
});

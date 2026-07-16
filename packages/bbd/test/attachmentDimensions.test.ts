import { test } from "node:test";
import assert from "node:assert/strict";
import { AttachmentDimensionService } from "../src/data/imessage/attachmentDimensions";
import { serializeMessage } from "../src/serialize/messageSerializer";

/** Fake file resolver + dimension reader that record their calls, so we can assert caching/gating. */
function fakes() {
    const resolveCalls: string[] = [];
    const dimCalls: string[] = [];
    const files: Record<string, { width: number; height: number } | null> = {};
    const resolver = {
        resolve(guid: string) {
            resolveCalls.push(guid);
            return guid in files ? { path: `/att/${guid}`, mimeType: "image/jpeg" } : null;
        }
    };
    const reader = {
        async dimensions(filePath: string) {
            const guid = filePath.split("/").pop()!;
            dimCalls.push(guid);
            return files[guid] ?? null;
        }
    };
    return { resolver, reader, files, resolveCalls, dimCalls };
}

test("resolves image dimensions and never touches non-image attachments", async () => {
    const f = fakes();
    f.files["a"] = { width: 100, height: 200 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const out = await svc.dimensionsFor([
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "b", mime_type: "video/mp4" }, // not an image → never resolved
        { guid: "c", mime_type: "image/png" } // image but no file → absent from result
    ]);
    assert.deepEqual(out.get("a"), { width: 100, height: 200 });
    assert.equal(out.has("b"), false);
    assert.equal(out.has("c"), false);
    assert.deepEqual(f.resolveCalls.sort(), ["a", "c"]); // only image guids resolved, never "b"
});

test("caches by guid forever — a repeated page re-reads nothing (negatives cached too)", async () => {
    const f = fakes();
    f.files["a"] = { width: 10, height: 20 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const rows = [
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "z", mime_type: "image/jpeg" } // image, but missing file → negative cache
    ];
    await svc.dimensionsFor(rows);
    await svc.dimensionsFor(rows);
    assert.deepEqual(f.resolveCalls.sort(), ["a", "z"]); // each resolved once across BOTH pages
    assert.deepEqual(f.dimCalls, ["a"]); // "z" resolved to no file, so dimensions() was never called
});

test("dedups duplicate guids within a single page", async () => {
    const f = fakes();
    f.files["a"] = { width: 5, height: 6 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const out = await svc.dimensionsFor([
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "a", mime_type: "image/jpeg" }
    ]);
    assert.deepEqual(out.get("a"), { width: 5, height: 6 });
    assert.equal(f.resolveCalls.length, 1);
});

test("serializeMessage applies per-attachment dimensions from the extra map", () => {
    const dims = new Map([["att-9", { width: 32, height: 64 }]]);
    const msg = serializeMessage(
        { guid: "m1" },
        { attachments: [{ guid: "att-9", mime_type: "image/png" }], attachmentDimensions: dims }
    );
    assert.equal(msg.attachments?.[0]?.width, 32);
    assert.equal(msg.attachments?.[0]?.height, 64);
    // An attachment absent from the map serializes with null dimensions.
    const msg2 = serializeMessage({ guid: "m2" }, { attachments: [{ guid: "other", mime_type: "image/png" }], attachmentDimensions: dims });
    assert.equal(msg2.attachments?.[0]?.width, null);
    assert.equal(msg2.attachments?.[0]?.height, null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { exactUrl } from "../src/api/operations/exactUrl";

// Zod 3's `.url()` accepted exactly what `new URL(value)` accepts and returned the value unchanged.
// Zod 4's own `.url()` trims first and returns the trimmed copy, so the URL preview and Web Push
// endpoint checks use exactUrl() to keep the Zod 3 rule.
test("exactUrl parses the value exactly as given and never rewrites it", () => {
    const schema = z.string().check(exactUrl());

    for (const value of ["https://example.com/", " https://example.com/", "https://exa\nmple.com/", "mailto:a@b.co"]) {
        const parsed = schema.safeParse(value);
        assert.equal(parsed.success, true, `${JSON.stringify(value)} is a URL as given`);
        assert.equal(parsed.data, value, `${JSON.stringify(value)} comes back unchanged`);
    }

    // The last two start with U+FEFF (byte order mark) and U+00A0 (no-break space), which
    // JavaScript's trim() removes but the URL parser does not accept.
    for (const value of ["", "x", "//example.com", "\uFEFFhttps://example.com/", "\u00A0https://example.com/"]) {
        const parsed = schema.safeParse(value);
        assert.equal(parsed.success, false, `${JSON.stringify(value)} is not a URL as given`);
        assert.deepEqual(
            parsed.error?.issues.map(issue => issue.code),
            ["invalid_format"],
            `${JSON.stringify(value)} reports one format issue`
        );
    }
});

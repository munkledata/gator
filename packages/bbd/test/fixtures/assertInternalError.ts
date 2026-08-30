import assert from "node:assert/strict";

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Assert the deliberately terse public boundary for an unclassified handler failure. */
export function assertGenericInternalError(
    result: {
        status: number;
        error?: { type?: string; message?: string; retryable?: boolean; requestId?: string };
    },
    forbiddenPublicText: readonly string[] = []
): string {
    assert.equal(result.status, 500);
    assert.equal(result.error?.type, "internal_error");
    assert.equal(result.error?.message, "an internal server error occurred");
    assert.equal(result.error?.retryable, false);
    assert.match(result.error?.requestId ?? "", REQUEST_ID_RE);
    const serialized = JSON.stringify(result);
    for (const forbidden of forbiddenPublicText) {
        assert.equal(serialized.includes(forbidden), false, `public error reflected private text: ${forbidden}`);
    }
    return result.error!.requestId!;
}

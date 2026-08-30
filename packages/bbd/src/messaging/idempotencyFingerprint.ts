import { createHash } from "node:crypto";

function canonicalize(value: unknown, seen: Set<object>): string {
    if (value === null) return "null";
    if (typeof value === "string") return `string:${JSON.stringify(value)}`;
    if (typeof value === "boolean") return value ? "boolean:true" : "boolean:false";
    if (typeof value === "number") {
        if (Number.isNaN(value)) return "number:NaN";
        if (value === Infinity) return "number:+Infinity";
        if (value === -Infinity) return "number:-Infinity";
        if (Object.is(value, -0)) return "number:-0";
        return `number:${String(value)}`;
    }
    if (typeof value === "bigint") return `bigint:${value.toString()}`;
    if (typeof value === "undefined") return "undefined";
    if (Buffer.isBuffer(value)) return `bytes:${value.toString("base64")}`;
    if (typeof value !== "object") {
        throw new TypeError(`unsupported idempotency fingerprint value: ${typeof value}`);
    }
    if (seen.has(value)) throw new TypeError("idempotency fingerprint input contains a cycle");
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return `array:${JSON.stringify(value.map(item => canonicalize(item, seen)))}`;
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            throw new TypeError("idempotency fingerprint input contains an unsupported object type");
        }
        const object = value as Record<string, unknown>;
        const entries = Object.keys(object)
            .sort()
            .map(key => [key, canonicalize(object[key], seen)] as const);
        return `object:${JSON.stringify(entries)}`;
    } finally {
        seen.delete(value);
    }
}

/**
 * Hash a canonical operation + payload without persisting recipients, content, or attachment
 * bytes. The operation name deliberately separates JSON, multipart, text, contact, scheduled,
 * and new-chat namespaces even if a client accidentally reuses one tempGuid across them.
 */
export function idempotencyFingerprint(operation: string, payload: unknown): string {
    const canonical = canonicalize(payload, new Set());
    return createHash("sha256")
        .update(operation, "utf8")
        .update("\0", "utf8")
        .update(canonical, "utf8")
        .digest("hex");
}

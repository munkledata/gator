/**
 * Small hand-written checks shared by the browser-safe parsers in this package. Zod stays out of
 * these modules so the dashboard bundle never ships it.
 */
export type RuntimeGuard<T> = (value: unknown) => value is T;

export const isString = (value: unknown): value is string => typeof value === "string";
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
export const isNumber = (value: unknown): value is number => typeof value === "number";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

export function hasExactOwnKeys(
    value: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[] = []
): boolean {
    const allowed = new Set([...required, ...optional]);
    return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => allowed.has(key));
}

export const isNonNegativeSafeInteger = (value: unknown): value is number =>
    isNumber(value) && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

export const isBoundedString = (value: unknown, maximum: number): value is string =>
    isString(value) && value.length >= 1 && value.length <= maximum;

export const PLAIN_DATA_REJECTED = Symbol("plain-data-rejected");

/** Build a detached JSON-like graph without evaluating accessors or retaining source identities. */
export function snapshotPlainDataGraph(value: unknown, seen = new WeakMap<object, object>()): unknown {
    if (value === null) return null;
    if (typeof value === "symbol" || typeof value === "function") return PLAIN_DATA_REJECTED;
    if (typeof value !== "object") return value;
    const existing = seen.get(value);
    if (existing) return existing;

    try {
        const isArray = Array.isArray(value);
        const expectedPrototype = isArray ? Array.prototype : Object.prototype;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== expectedPrototype && prototype !== null) return PLAIN_DATA_REJECTED;
        const descriptors = Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>;
        Object.setPrototypeOf(descriptors, null);

        let detached: Record<PropertyKey, unknown> | unknown[];
        if (isArray) {
            const length = descriptors.length;
            if (
                !length ||
                !Object.hasOwn(length, "value") ||
                !isNumber(length.value) ||
                !Number.isInteger(length.value) ||
                length.value < 0
            )
                return PLAIN_DATA_REJECTED;
            detached = new Array(length.value);
        } else {
            detached = Object.create(null) as Record<PropertyKey, unknown>;
        }
        seen.set(value, detached);

        for (const key of Reflect.ownKeys(descriptors)) {
            if (isArray && key === "length") continue;
            if (!isString(key)) return PLAIN_DATA_REJECTED;
            const descriptor = descriptors[key];
            if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
                return PLAIN_DATA_REJECTED;
            }
            const child = snapshotPlainDataGraph(descriptor.value, seen);
            if (child === PLAIN_DATA_REJECTED) return PLAIN_DATA_REJECTED;
            Object.defineProperty(detached, key, {
                value: child,
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return detached;
    } catch {
        return PLAIN_DATA_REJECTED;
    }
}

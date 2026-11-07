/**
 * Small hand-written checks shared by the browser-safe parsers in this package. Zod stays out of
 * these modules so the dashboard bundle never ships it.
 */
export type RuntimeGuard<T> = (value: unknown) => value is T;

export const isString = (value: unknown): value is string => typeof value === "string";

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
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

export const isBoundedString = (value: unknown, maximum: number): value is string =>
    isString(value) && value.length >= 1 && value.length <= maximum;

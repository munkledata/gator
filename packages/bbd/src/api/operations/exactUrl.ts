import { z } from "zod";

/**
 * A string check that the value parses as a URL exactly as given, and that keeps the value as sent.
 * Zod 4's own `.url()` trims the string (including a leading U+FEFF) and returns the trimmed copy,
 * so a check written after it could never see surrounding whitespace. Use as
 * `z.string().check(exactUrl())`; the API document still describes it as `format: "uri"`.
 */
export const exactUrl = () => z.stringFormat("url", value => URL.canParse(value));

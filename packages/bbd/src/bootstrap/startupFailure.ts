import { writeSafeConsoleError } from "../core/safeError";

/** Report a headless startup failure without copying arbitrary Error prose to stderr. */
export function handleBbdStartupFailure(
    error: unknown,
    exit: (code: number) => void = (code) => process.exit(code)
): void {
    writeSafeConsoleError("backend-startup-failed", error);
    exit(1);
}

/**
 * Run one best-effort Electron shell action without letting a rejected host Promise reach the
 * process-wide fatal rejection handler. Failure reporting is deliberately argument-free so a
 * hostile rejection value can never cross into logs, dialogs, or renderer-visible state.
 */
export async function settleShellAction(action: () => unknown, reportFailure: () => unknown): Promise<void> {
    try {
        await action();
    } catch {
        try {
            await reportFailure();
        } catch {
            // A broken diagnostic surface must not turn an already-contained shell failure fatal.
        }
    }
}

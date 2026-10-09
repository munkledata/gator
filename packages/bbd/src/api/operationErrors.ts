import type { OperationErrorContract } from "./Operation";

/** Shared public contract for credential access that must fail closed while the macOS Keychain is unavailable. */
export const SECRET_STORAGE_UNAVAILABLE_ERROR = {
    status: 503,
    description: "A credential cannot be read or changed safely while the macOS Keychain is unavailable.",
    type: "secret_storage_unavailable",
    retryable: true,
    exampleMessage: "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
    fallbackMessage: "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator."
} as const satisfies OperationErrorContract;

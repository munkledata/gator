/** Test-only credentials shared by the isolated daemon and Playwright's Node-side boundary. */
export const E2E_DAEMON_ORIGIN = "http://127.0.0.1:43110";
export const E2E_LOCAL_TOKEN = "e2e-local-token";
export const E2E_LOCAL_AUTH_HEADERS = { "x-bbd-local-auth": E2E_LOCAL_TOKEN } as const;
export const E2E_UI_SESSION = "e2e-renderer-session";

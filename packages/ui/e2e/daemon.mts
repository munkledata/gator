import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBbdBackend } from "../../bbd/src/backend";

/**
 * E2E daemon launcher — boots the REAL bbd composition root the way the Electron shell
 * does (env-injected paths), but against throwaway temp dirs so nothing touches the real
 * ~/Library. Run via tsx by playwright.config.ts's webServer; Playwright waits on /api/v1/ping.
 *
 * Auth mirrors the shell's preload contract: the daemon trusts E2E_LOCAL_TOKEN, and the
 * spec injects `window.bbShell = { localAuth }` before the app loads — so the browser
 * authenticates exactly like the Electron renderer, no password needed.
 */
export const E2E_PORT = 43110;
export const E2E_LOCAL_TOKEN = "e2e-local-token";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gator-e2e-"));

const running = await startBbdBackend({
    userDataPath: dir,
    messagesDir: path.join(dir, "no-messages"), // absent chat.db -> read path degrades gracefully
    port: E2E_PORT,
    localAuthToken: E2E_LOCAL_TOKEN,
    serveUiFrom: path.join(here, "..", "build")
});

console.log(`e2e daemon ready on :${running.port} (userData: ${dir})`);

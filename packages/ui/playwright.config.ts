import { defineConfig } from "@playwright/test";

/**
 * E2E config — drives the built SPA served by a real bbd daemon (see e2e/daemon.ts).
 * Files are named *.e2e.ts so Vitest's *.test.* glob never picks them up (and vice versa).
 * Run with: npm run test:e2e -w @bluebubbles/ui
 */
export default defineConfig({
    testDir: "./e2e",
    testMatch: "**/*.e2e.ts",
    timeout: 60_000,
    // One worker: the suite shares a single daemon whose config.db is stateful.
    workers: 1,
    use: {
        baseURL: "http://127.0.0.1:43110",
        trace: "retain-on-failure",
        screenshot: "only-on-failure"
    },
    webServer: {
        // Fresh UI bundle + a daemon on temp dirs; ping tells Playwright it's up.
        command: "npm run build && tsx e2e/daemon.mts",
        url: "http://127.0.0.1:43110/api/v1/ping",
        reuseExistingServer: false,
        timeout: 180_000
    }
});

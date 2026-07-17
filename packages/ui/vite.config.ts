/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

// Vite is the UI build (replacing the former CRA / react-app-rewired + config-overrides.js
// setup). Output dir stays "build" so the root "build-ui" static-copy step into the server's
// dist/ is unchanged; the daemon serves the built SPA as static files. base is "./" (matching
// the old homepage:"./") — safe here because the app uses HashRouter, so the document path
// never changes and relative asset URLs always resolve.
export default defineConfig({
    plugins: [react()],
    base: "./",
    // Mirror the tsconfig `baseUrl: ./src` so `app/...` and `lib/...` imports resolve.
    resolve: {
        alias: {
            app: fileURLToPath(new URL("./src/app", import.meta.url)),
            lib: fileURLToPath(new URL("./src/lib", import.meta.url))
        }
    },
    build: { outDir: "build" },
    server: { port: 3000 },
    // Vitest reads this same config, so the `resolve.alias` entries above keep
    // `app/...` and `lib/...` imports resolving in tests too. Explicit imports from
    // "vitest" (globals: false) match the repo's no-implicit-globals style.
    test: {
        environment: "jsdom",
        globals: false,
        setupFiles: "./src/test/setup.ts",
        // On a busy machine (e.g. the bbd suite running concurrently) async-heavy specs can be
        // *slow* without being *hung*. The default 5s per-test / 10s hook+teardown limits then
        // trip on contention rather than real deadlocks. Raise them so a timeout genuinely means
        // "stuck", not "the CPU was starved for a second". (The matching per-wait ceiling for
        // findBy*/waitFor lives in src/test/setup.ts via Testing Library's asyncUtilTimeout.)
        testTimeout: 20000,
        hookTimeout: 20000,
        teardownTimeout: 20000,
        coverage: {
            provider: "v8",
            // Count EVERY source file, not just the ones tests happen to import —
            // otherwise untested layouts/components are invisible and the number lies.
            include: ["src/**/*.{ts,tsx}"],
            exclude: [
                "src/test/**",
                "src/**/*.test.*",
                "src/vite-env.d.ts",
                // Bootstrap-only entry point (ReactDOM.render + socket wiring): no unit seam.
                "src/index.tsx"
            ],
            reporter: ["text-summary", "json-summary", "html"],
            // Reached 85% in the UI_COVERAGE_PLAN.md waves (2026-07-15). The floor is set
            // below the high-water mark so a single legitimate refactor doesn't break the
            // build, but a real coverage regression does.
            thresholds: { lines: 70, statements: 70 }
        }
    }
});

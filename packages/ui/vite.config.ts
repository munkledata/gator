/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

// Vite is the UI build (replacing the former CRA / react-app-rewired + config-overrides.js
// setup). Output dir stays "build" so the root build step can copy only browser assets into the
// server's dedicated dist/ui/ directory. The daemon never serves Electron's main/preload files.
// base is "./" (matching
// the old homepage:"./") — safe here because the app uses HashRouter, so the document path
// never changes and relative asset URLs always resolve.
export default defineConfig({
    plugins: [react()],
    base: "./",
    // Mirror the tsconfig `baseUrl: ./src` so `app/...` and `lib/...` imports resolve.
    resolve: {
        alias: {
            "@bluebubbles/admin-contract": fileURLToPath(new URL("../admin-contract/src/index.ts", import.meta.url)),
            app: fileURLToPath(new URL("./src/app", import.meta.url)),
            lib: fileURLToPath(new URL("./src/lib", import.meta.url))
        }
    },
    // The manifest identifies entry/static imports separately from lazy route chunks,
    // allowing CI to enforce both initial-load and total JavaScript budgets.
    build: {
        outDir: "build",
        manifest: true,
        // Terser preserves the fixed total-JavaScript budget while retaining the
        // reviewed Auto Start status and recovery behavior. It is a direct UI tool.
        minify: "terser",
        // A second safe compression pass removes cross-expression leftovers without
        // enabling Terser's behavior-changing `unsafe` transforms.
        terserOptions: {
            compress: { passes: 2 }
        },
        rollupOptions: {
            output: {
                // React DOM is the largest module in the initial graph by a wide margin.
                // Keep React, its renderer, and scheduler together so the app entry and
                // every lazy route share one stable runtime chunk. This changes only the
                // download boundary; the existing route-level dynamic imports stay lazy.
                manualChunks(id) {
                    if (
                        id.includes("/node_modules/react/") ||
                        id.includes("/node_modules/react-dom/") ||
                        id.includes("/node_modules/scheduler/")
                    ) {
                        return "react-runtime";
                    }
                    // Keep shared Mantine primitives together so lazy screens reuse compact
                    // exports instead of many small cross-chunk wrappers. Route imports stay lazy.
                    if (id.includes("/node_modules/@mantine/")) {
                        return "mantine-runtime";
                    }
                }
            }
        }
    },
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

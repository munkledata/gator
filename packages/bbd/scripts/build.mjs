import { build } from "esbuild";
import { readFileSync } from "node:fs";

// Stamp the reported server version from the root package.json (the maintained "gator" release
// number — the single source of truth; every workspace package.json, bbd's included, is kept in
// lockstep with it by scripts/bump-version.mjs, but the stamp reads root directly). Injected into
// backend.ts's `BBD_VERSION` via the esbuild `define` below, so GET /server/info reflects the
// actual build instead of a hardcoded literal.
const rootPkg = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
const BBD_VERSION = `${rootPkg.version}-bbd`;

/**
 * Bundles the bbd backend to CJS files the Electron shell can `utilityProcess.fork()`.
 *
 * - Pure-JS deps (fastify, socket.io, drizzle-orm, zod, @bluebubbles/*) are bundled IN,
 *   so the packaged app only has to ship the handful of native/dynamic modules below in
 *   resources/bbd/node_modules — not bbd's whole dependency tree.
 * - Native addons and modules loaded via dynamic require/createRequire stay external:
 *   bundling a `.node` file or a runtime-resolved path is impossible.
 * - Output is `.cjs` (CommonJS) even though the package is `type: module`, so Node
 *   treats the forked entry as CJS regardless of the surrounding ESM package.
 */
const NATIVE_OR_DYNAMIC = new Set([
    "better-sqlite3",
    "node-mac-contacts",
    "node-mac-permissions",
    "bufferutil",
    "utf-8-validate"
]);
const externalizeNativeOnly = {
    name: "externalize-native-only",
    setup(b) {
        b.onResolve({ filter: /^[^./]/ }, args => {
            const top = args.path.startsWith("@") ? args.path.split("/").slice(0, 2).join("/") : args.path.split("/")[0];
            return NATIVE_OR_DYNAMIC.has(top) ? { path: args.path, external: true } : undefined;
        });
    }
};

await build({
    entryPoints: ["src/daemon-entry.ts", "src/main.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    outdir: "dist",
    outExtension: { ".js": ".cjs" },
    sourcemap: true,
    logLevel: "info",
    // The ESM source uses `createRequire(import.meta.url)` to load native addons; in a
    // CJS bundle import.meta.url is invalid, so map it to the file's URL derived from
    // __filename (which CJS does provide).
    define: {
        "import.meta.url": "__bbdImportMetaUrl",
        // Replaces the `process.env.BBD_VERSION` read in backend.ts with the stamped literal.
        "process.env.BBD_VERSION": JSON.stringify(BBD_VERSION)
    },
    banner: { js: "const __bbdImportMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
    plugins: [externalizeNativeOnly]
});

console.log("bbd backend bundled -> dist/daemon-entry.cjs, dist/main.cjs");

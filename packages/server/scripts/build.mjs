#!/usr/bin/env node
// Bundles the Electron shell, main and preload, with esbuild. It replaced the webpack + Babel build
// on 2026-11-06 (round 4 of the Nov 5 architecture review) with the same two outputs, the same
// bundling rule and no source maps in production:
//
//   npm run build   = typecheck, then NODE_ENV=production node ./scripts/build.mjs
//   npm start       = NODE_ENV=development node ./scripts/build.mjs (inline source maps), then electron
//
// The bundling rule is the one the webpack config's two node-externals entries expressed: every bare
// import (a package, "electron", a Node builtin) stays a runtime require, except the two workspace
// packages @bluebubbles/admin-contract and @bluebubbles/protocol, whose TypeScript sources are
// compiled into the bundle. Their own package imports (zod) stay external like everything else, so
// the packaged app resolves them from node_modules exactly as before.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const mode = process.env.NODE_ENV === "production" ? "production" : "development";
const BUNDLED_WORKSPACE_PACKAGES = /^@bluebubbles\/(?:admin-contract|protocol)(?:\/|$)/;

/** webpack-node-externals in esbuild terms: a bare specifier is external unless it is bundled by name. */
const nodeExternals = {
    name: "node-externals",
    setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^[^./]/ }, args => {
            if (BUNDLED_WORKSPACE_PACKAGES.test(args.path)) return null;
            return { path: args.path, external: true };
        });
    }
};

const result = await build({
    absWorkingDir: packageRoot,
    entryPoints: { main: "src/main.ts", preload: "src/preload.ts" },
    outdir: "dist",
    bundle: true,
    platform: "node",
    // Electron 44 embeds Node 24; the output must not need anything newer.
    target: ["node24"],
    format: "cjs",
    tsconfig: "tsconfig.json",
    plugins: [nodeExternals],
    define: { "process.env.NODE_ENV": JSON.stringify(mode) },
    sourcemap: mode === "production" ? false : "inline",
    minify: false,
    legalComments: "none",
    logLevel: "info"
});
if (result.errors.length > 0) process.exit(1);
console.log(`[build] esbuild ${mode} bundle written: dist/main.js, dist/preload.js`);

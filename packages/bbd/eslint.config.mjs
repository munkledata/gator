// The load-bearing rule here is the **Electron import boundary**. In the legacy
// server, `import { app } from "electron"` appeared across backend files and fused
// their behavior to the desktop shell.
//
// bbd now runs as a headless child process. It contains no Electron imports; the
// shell passes host-owned paths and settings to `daemon-entry.ts`. The adapter file
// remains the only sanctioned escape hatch so that boundary cannot erode.

import { createTypeScriptBaseline, globals, prettierCompatibility } from "../../config/eslint/shared.mjs";

const lintFiles = ["src/**/*.ts", "test/**/*.{mjs,ts}"];
const typescriptFiles = ["src/**/*.ts", "test/**/*.ts"];

export default [
    ...createTypeScriptBaseline({
        files: lintFiles,
        typescriptFiles,
        environmentGlobals: globals.node
    }),
    {
        name: "gator/bbd-electron-boundary",
        files: lintFiles,
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        {
                            name: "electron",
                            message:
                                "Do not import 'electron' here. The ONLY file allowed to import Electron is " +
                                "src/host-platform/electron-adapter.ts. Depend on the HostPlatform interface instead."
                        }
                    ]
                }
            ]
        }
    },
    {
        name: "gator/bbd-electron-adapter",
        // Reserved escape hatch for a HostPlatform adapter; production bbd does not import Electron.
        files: ["src/host-platform/electron-adapter.ts"],
        rules: { "no-restricted-imports": "off" }
    },
    {
        name: "gator/bbd-test-typescript-exceptions",
        files: ["test/**/*.ts"],
        rules: {
            // Test doubles sometimes need to cross an intentionally malformed or erased boundary.
            // Production TypeScript retains the recommended no-explicit-any rule.
            "@typescript-eslint/no-explicit-any": "off",
            // These two rules are formatting preferences in stateful fixture setup. Correctness
            // rules for ownership, caught errors, and dead assignments remain enabled in tests.
            "no-useless-escape": "off",
            "prefer-const": "off"
        }
    },
    prettierCompatibility
];

import { createTypeScriptBaseline, globals, prettierCompatibility } from "../../config/eslint/shared.mjs";

// Protocol is deliberately small and framework-free. The standard TypeScript recommendations
// catch real staged-file mistakes without adding formatting rules to the frozen wire contracts.
export default [
    ...createTypeScriptBaseline({
        files: ["src/**/*.ts", "test/**/*.ts"],
        environmentGlobals: globals.node
    }),
    prettierCompatibility
];

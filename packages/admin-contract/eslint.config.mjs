import { createTypeScriptBaseline, globals, prettierCompatibility } from "../../config/eslint/shared.mjs";

export default [
    ...createTypeScriptBaseline({
        files: ["src/**/*.ts", "test/**/*.ts"],
        environmentGlobals: globals.node
    }),
    prettierCompatibility
];

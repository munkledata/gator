import { importX } from "eslint-plugin-import-x";

import { createTypeScriptBaseline, globals, prettierCompatibility } from "../../config/eslint/shared.mjs";

const lintFiles = ["src/**/*.{js,jsx,ts,tsx}", "test/**/*.mjs"];
const typescriptFiles = ["src/**/*.{ts,tsx}"];

export default [
    ...createTypeScriptBaseline({
        files: lintFiles,
        typescriptFiles,
        environmentGlobals: globals.node
    }),
    {
        ...importX.flatConfigs.recommended,
        name: "gator/server-imports",
        files: lintFiles
    },
    {
        ...importX.flatConfigs.typescript,
        name: "gator/server-typescript-imports",
        files: typescriptFiles
    },
    {
        ...importX.flatConfigs.electron,
        name: "gator/server-electron-imports",
        files: lintFiles
    },
    {
        name: "gator/server-exceptions",
        files: lintFiles,
        rules: {
            "no-restricted-syntax": "off",
            "no-await-in-loop": "off",
            "no-console": "off",
            "no-continue": "off",
            "no-unreachable": "warn",
            "import-x/prefer-default-export": "off",
            "import-x/no-useless-path-segments": "warn",
            "import-x/no-unresolved": "off",
            "import-x/no-extraneous-dependencies": "off",
            "import-x/no-named-as-default": "off",
            "import-x/newline-after-import": "warn",
            "import-x/no-named-as-default-member": "off",
            "import-x/namespace": "off",
            "import-x/extensions": "off",
            "import-x/named": "off"
        }
    },
    {
        name: "gator/server-typescript-exceptions",
        files: typescriptFiles,
        rules: {
            "@typescript-eslint/no-require-imports": "off",
            "@typescript-eslint/explicit-function-return-type": "off",
            "@typescript-eslint/no-non-null-assertion": "off",
            "@typescript-eslint/no-use-before-define": "off",
            "@typescript-eslint/no-unused-vars": "off",
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/explicit-member-accessibility": "off"
        }
    },
    prettierCompatibility
];

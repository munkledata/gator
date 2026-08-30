import js from "@eslint/js";
import prettierCompatibility from "eslint-config-prettier/flat";
import globals from "globals";
import tseslint from "typescript-eslint";

const GENERATED_PATHS = [
    "**/node_modules/**",
    "**/build/**",
    "**/coverage/**",
    "**/dist/**",
    "**/release/**",
    "**/releases/**"
];

/**
 * Build the repository's shared JavaScript/TypeScript lint baseline.
 *
 * Package configs supply only their source globs, runtime globals, and genuine domain rules. Tool
 * versions and the ordinary recommended rule set stay centralized at the repository root.
 */
export function createTypeScriptBaseline({ files, typescriptFiles = files, environmentGlobals = {} }) {
    if (!Array.isArray(files) || files.length === 0) {
        throw new TypeError("createTypeScriptBaseline requires at least one file glob");
    }
    if (!Array.isArray(typescriptFiles) || typescriptFiles.length === 0) {
        throw new TypeError("createTypeScriptBaseline requires at least one TypeScript file glob");
    }

    return [
        {
            name: "gator/generated-paths",
            ignores: GENERATED_PATHS
        },
        {
            ...js.configs.recommended,
            name: "gator/javascript-recommended",
            files
        },
        ...tseslint.configs.recommended.map((config, index) => ({
            ...config,
            name: `gator/${config.name ?? `typescript-recommended-${index}`}`,
            // Keep TypeScript's compatibility overrides on TypeScript. Applying its core-rule
            // disables to JavaScript would silently turn off checks such as no-undef there.
            files: typescriptFiles
        })),
        {
            name: "gator/typescript-intentional-placeholders",
            files: typescriptFiles,
            rules: {
                // A leading underscore is the repository's explicit marker for a callback,
                // destructuring, or iteration binding that the surrounding contract requires but
                // this implementation intentionally does not consume. Unmarked dead bindings still fail.
                "@typescript-eslint/no-unused-vars": [
                    "error",
                    {
                        argsIgnorePattern: "^_",
                        caughtErrorsIgnorePattern: "^_",
                        destructuredArrayIgnorePattern: "^_",
                        varsIgnorePattern: "^_"
                    }
                ]
            }
        },
        {
            name: "gator/language-runtime",
            files,
            languageOptions: {
                ecmaVersion: "latest",
                sourceType: "module",
                globals: environmentGlobals
            }
        }
    ];
}

export { globals, prettierCompatibility };

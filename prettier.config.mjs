/** @type {import("prettier").Config} */
const config = {
    useTabs: false,
    semi: true,
    trailingComma: "none",
    singleQuote: false,
    tabWidth: 4,
    printWidth: 120,
    quoteProps: "as-needed",
    jsxSingleQuote: false,
    bracketSpacing: true,
    bracketSameLine: false,
    arrowParens: "avoid",
    endOfLine: "lf",
    overrides: [
        {
            files: "packages/ui/src/**/*.{js,jsx,mjs,mts,ts,tsx}",
            options: { singleQuote: true }
        },
        {
            files: ["packages/ui/**/*.test.*", "packages/ui/src/test/**"],
            options: { singleQuote: false }
        }
    ]
};

export default config;

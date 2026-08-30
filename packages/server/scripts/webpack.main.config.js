const path = require("path");
const { merge } = require("webpack-merge");
const ForkTsCheckerWebpackPlugin = require("fork-ts-checker-webpack-plugin");
const nodeExternals = require("webpack-node-externals");
const baseConfig = require("./webpack.base.config");

// These workspaces publish TypeScript source, not separately compiled CommonJS artifacts. Bundle
// every runtime contract/protocol entry so packaged Electron code never tries to require `.ts`
// from node_modules. This covers root exports and reviewed subpaths such as `/shell` and `/v1`.
const bundledWorkspaceRequests = [/^@bluebubbles\/admin-contract(?:\/.*)?$/, /^@bluebubbles\/protocol(?:\/.*)?$/];

module.exports = merge(baseConfig, {
    target: "electron-main",
    externals: [
        nodeExternals({
            allowlist: bundledWorkspaceRequests
        }),
        nodeExternals({
            modulesDir: path.resolve(__dirname, "../../../node_modules"),
            allowlist: bundledWorkspaceRequests
        })
    ],
    entry: {
        main: "./src/main.ts",
        preload: "./src/preload.ts"
    },
    module: {
        rules: [
            {
                test: /\.tsx?$/,
                exclude: /node_modules/,
                loader: "babel-loader",
                options: {
                    cacheDirectory: true,
                    babelrc: false,
                    presets: [
                        [
                            "@babel/preset-env",
                            // Build output must follow the exact Electron runtime declared by the
                            // package and packager, not a time-varying set of "maintained" Node releases.
                            { targets: { electron: "42" } }
                        ],
                        "@babel/preset-typescript"
                    ],
                    plugins: [
                        ["@babel/plugin-proposal-decorators", { legacy: true }],
                        ["@babel/plugin-transform-class-properties", { loose: true }],
                        ["@babel/plugin-transform-private-methods", { loose: true }],
                        ["@babel/plugin-transform-private-property-in-object", { loose: true }]
                    ]
                }
            }
        ]
    },
    plugins: [
        new ForkTsCheckerWebpackPlugin({
            typescript: {
                configFile: path.resolve(__dirname, "../tsconfig.json")
            }
        })
    ]
});

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveWorkspaceLintFiles } from "../lint-staged.config.mjs";

// Encoding prevents lint-staged's command-string parser from splitting spaces or quotes in a
// filename. No shell interprets this payload; ESLint receives the validated files as argv values.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
    if (process.argv.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(process.argv[2])) {
        throw new Error("invalid staged-lint payload");
    }
    const payload = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
    if (
        typeof payload?.workspace !== "string" ||
        !Array.isArray(payload.files) ||
        !payload.files.every(file => typeof file === "string")
    ) {
        throw new Error("invalid staged-lint files");
    }
    const workspaceRoot = path.resolve(repositoryRoot, payload.workspace);
    const files = resolveWorkspaceLintFiles({
        repositoryRoot,
        workspace: payload.workspace,
        files: payload.files.map(file => path.resolve(workspaceRoot, file))
    });
    const result = spawnSync(
        process.execPath,
        [path.join(repositoryRoot, "node_modules/eslint/bin/eslint.js"), "--", ...files],
        { cwd: workspaceRoot, stdio: "inherit" }
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
} catch (error) {
    console.error("Staged-file lint could not run:", error.message);
    process.exitCode = 1;
}

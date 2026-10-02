import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPOSITORY_ROOT = path.dirname(fileURLToPath(import.meta.url));

export const WORKSPACE_LINT_SPECS = Object.freeze([
    {
        pattern: "packages/admin-contract/{src,test}/**/*.ts",
        workspace: "packages/admin-contract"
    },
    {
        pattern: "packages/protocol/{src,test}/**/*.ts",
        workspace: "packages/protocol"
    },
    {
        pattern: "packages/bbd/{src,test}/**/*.ts",
        workspace: "packages/bbd"
    },
    {
        pattern: "packages/ui/src/**/*.{js,jsx,ts,tsx}",
        workspace: "packages/ui"
    },
    {
        pattern: "packages/server/src/**/*.{js,jsx,ts,tsx}",
        workspace: "packages/server"
    }
]);

export function resolveWorkspaceLintFiles({ repositoryRoot, workspace, files }) {
    if (!WORKSPACE_LINT_SPECS.some(spec => spec.workspace === workspace)) {
        throw new Error(`unknown lint workspace: ${workspace}`);
    }
    const workspaceRoot = path.resolve(repositoryRoot, workspace);
    const relativeFiles = files.map(file => {
        const absoluteFile = path.resolve(repositoryRoot, file);
        const relativeFile = path.relative(workspaceRoot, absoluteFile);
        if (
            relativeFile === "" ||
            relativeFile === ".." ||
            relativeFile.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relativeFile)
        ) {
            throw new Error(`refusing to lint a file outside ${workspace}: ${file}`);
        }
        return relativeFile;
    });

    if (relativeFiles.length === 0) throw new Error(`lint-staged selected no files for ${workspace}`);

    return relativeFiles;
}

/** lint-staged does not run a shell. Pass filenames losslessly to an argv-only Node launcher. */
export function workspaceLintCommand({ repositoryRoot, workspace, files }) {
    const relativeFiles = resolveWorkspaceLintFiles({ repositoryRoot, workspace, files });
    const payload = Buffer.from(JSON.stringify({ workspace, files: relativeFiles })).toString("base64url");
    return `node scripts/lint-staged-workspace.mjs ${payload}`;
}

export function createLintStagedConfig(repositoryRoot = DEFAULT_REPOSITORY_ROOT) {
    return Object.fromEntries(
        WORKSPACE_LINT_SPECS.map(({ pattern, workspace }) => [
            pattern,
            files => workspaceLintCommand({ repositoryRoot, workspace, files })
        ])
    );
}

export default createLintStagedConfig();

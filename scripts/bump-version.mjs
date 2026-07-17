// Bump the Gator patch version so every packaged DMG gets a unique version number.
// electron-builder reads the version from packages/server/package.json, and the DMG
// filename (Gator-<version>-<arch>.dmg) follows it. Called at the start of every
// DMG-producing entry point: root `build`, root `release`, and build-x64.sh.
import { readFileSync, writeFileSync } from "node:fs";

const pkgPath = new URL("../packages/server/package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const [major, minor, patch] = pkg.version.split(".").map(Number);
pkg.version = `${major}.${minor}.${patch + 1}`;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`[bump-version] Gator ${major}.${minor}.${patch} -> ${pkg.version}`);

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = path.join(repositoryRoot, "packages/bbd/README.md");
const sourceAt = relative => fs.readFileSync(path.join(repositoryRoot, relative), "utf8");

test("bbd architecture documentation links every load-bearing boundary to existing source", () => {
    const source = fs.readFileSync(readmePath, "utf8");
    const requiredTargets = [
        "../server/src/main.ts",
        "src/daemon-entry.ts",
        "src/backend.ts",
        "src/api/registry.ts",
        "src/api/fastifyAdapter.ts",
        "src/api/socketAdapter.ts",
        "../ui/src/lib/apiClient.ts",
        "src/core/lifecycle.ts",
        "../protocol/src/v1/index.ts",
        "../protocol/src/helper/index.ts"
    ];

    for (const target of requiredTargets) {
        assert.match(source, new RegExp(`\\]\\(${target.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\)`));
    }

    const localTargets = [...source.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
        .map(match => match[1])
        .filter(target => !target.startsWith("http://") && !target.startsWith("https://") && !target.startsWith("#"));

    for (const target of localTargets) {
        const withoutAnchor = target.split("#", 1)[0];
        assert.ok(
            fs.existsSync(path.resolve(path.dirname(readmePath), withoutAnchor)),
            `bbd README link target does not exist: ${target}`
        );
    }
});

test("bbd architecture documentation stays aligned with listener, health, and transport policy", () => {
    const readme = fs.readFileSync(readmePath, "utf8");
    const rootReadme = sourceAt("README.md");
    const apiRoutes = sourceAt("packages/bbd/src/api/composeApiRoutes.ts");
    const primaryHttpListener = sourceAt("packages/bbd/src/api/composePrimaryHttpListener.ts");
    const tlsApiListener = sourceAt("packages/bbd/src/api/composeTlsApiListener.ts");
    const tunnelApiListener = sourceAt("packages/bbd/src/api/composeTunnelApiListener.ts");
    const socketAdapter = sourceAt("packages/bbd/src/api/socketAdapter.ts");
    const operationModules = fs
        .readdirSync(path.join(repositoryRoot, "packages/bbd/src/api/operations"))
        .filter(file => file.endsWith("Operations.ts"));

    assert.equal(
        operationModules.length,
        31,
        "README operation-module count must be reviewed after additions/removals"
    );
    assert.match(readme, /Fastify mounts all descriptors; Socket\.IO mounts the compatible subset/);
    assert.match(socketAdapter, /if \(op\.restOnly \|\| op\.path\?\.startsWith\(ADMIN_PATH_PREFIX\)\) continue/);

    assert.match(primaryHttpListener, /options\.routes\.mount\(app, "primary"\)/);
    assert.match(tlsApiListener, /options\.routes\.mount\(app, "api-only"\)/);
    assert.match(tunnelApiListener, /attachedRoutes\.mount\(app, "api-only"\)/);
    assert.match(readme, /Primary HTTP[\s\S]*Built-in TLS[\s\S]*zrok tunnel target/);
    assert.match(readme, /push registry routes to FCM or Web Push/);
    assert.match(readme, /If Keychain access is unavailable, existing plaintext state is preserved/);
    const normalizedRootReadme = rootReadme.replace(/\s+/g, " ");
    assert.match(normalizedRootReadme, /always preserves warnings\/errors\/fatal events/);
    assert.match(normalizedRootReadme, /explicit LAN connection mode can bind it to all interfaces independently/);

    assert.match(apiRoutes, /target\.get\("\/api\/v1\/health"/);
    const normalizedReadme = readme.replace(/\s+/g, " ");
    assert.match(
        normalizedReadme,
        /liveness only:[\s\S]*exactly `\{ ok: true \}`[\s\S]*without readiness or subsystem details/
    );

    const staleClaims =
        /Phase-?0 scaffold|production (?:implementation|daemon).*pino|ships no behavior|mounted on \*\*both\*\*/i;
    for (const relative of [
        "packages/bbd/README.md",
        "packages/bbd/package.json",
        "packages/bbd/src/host-platform/electron-adapter.ts",
        "packages/bbd/src/bootstrap/daemon.ts",
        "packages/bbd/src/core/logger.ts",
        "packages/bbd/src/events.ts",
        "packages/bbd/src/index.ts"
    ]) {
        assert.doesNotMatch(sourceAt(relative), staleClaims, `${relative} contains an obsolete architecture claim`);
    }

    const preciseStaleClaims = new Map([
        ["packages/bbd/src/core/logger.ts", /optional rotating file log|opt-in rotating file sink/i],
        ["packages/bbd/src/core/fileLogSink.ts", /opt-in on-disk log sink/i],
        [
            "packages/bbd/src/backend.ts",
            /Two Socket\.IO servers may be live|liveness\/readiness probe|loopback `app`|degrades to the plaintext DrizzleConfigStore behavior|keeps logs in an in-memory buffer and doesn't guarantee that dir|those local-only surfaces/i
        ],
        ["packages/bbd/src/main.ts", /injects the host's paths\/port/i],
        ["packages/bbd/src/api/manualOpenApi.ts", /on the local UI listener|mounted only on the UI listener/i],
        ["README.md", /in-memory ring buffer otherwise|loopback plain-HTTP listener stays local-only/i],
        ["packages/bbd/src/data/config-db/SecretStore.ts", /degrades to plaintext/i],
        ["packages/bbd/src/api/fastifyAdapter.ts", /OAuth and static UI routes are local-only/i],
        ["packages/ui/src/app/components/fields/TlsField.tsx", /loopback plain-HTTP listener stays local/i]
    ]);
    for (const [relative, pattern] of preciseStaleClaims) {
        assert.doesNotMatch(sourceAt(relative), pattern, `${relative} contains an obsolete runtime-boundary claim`);
    }
});

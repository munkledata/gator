import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

function transpileModuleSource(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

function moduleDataUrl(javaScript) {
  return `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
}

function replaceModuleSpecifier(javaScript, specifier, replacement) {
  const replaced = javaScript
    .replaceAll(`"${specifier}"`, JSON.stringify(replacement))
    .replaceAll(`'${specifier}'`, JSON.stringify(replacement));
  assert.notEqual(
    replaced,
    javaScript,
    `missing transpiled module specifier: ${specifier}`
  );
  assert.equal(
    replaced.includes(specifier),
    false,
    `unresolved transpiled module specifier: ${specifier}`
  );
  return replaced;
}

// Exercise the TypeScript policy without making Node reinterpret packages/server (a CommonJS
// Electron package) as ESM and emit MODULE_TYPELESS_PACKAGE_JSON during every root test.
const openExternalUrlSource = fs.readFileSync(
  new URL("../packages/server/src/openExternalUrl.ts", import.meta.url),
  "utf8"
);
const openExternalUrlModuleUrl = moduleDataUrl(
  transpileModuleSource(openExternalUrlSource)
);
const navigationPolicySource = fs.readFileSync(
  new URL("../packages/server/src/navigationPolicy.ts", import.meta.url),
  "utf8"
);
let navigationPolicyJavaScript = transpileModuleSource(
  navigationPolicySource
);
navigationPolicyJavaScript = replaceModuleSpecifier(
  navigationPolicyJavaScript,
  "./openExternalUrl",
  openExternalUrlModuleUrl
);
const navigationPolicyModuleUrl = moduleDataUrl(navigationPolicyJavaScript);
const {
  installRendererNavigationGuards,
  isPrivilegedRendererPath,
  rendererNavigationAction,
} = await import(navigationPolicyModuleUrl);

const origin = "http://localhost:1234";
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

test("normal same-origin SPA routes remain inside the Electron window", () => {
  for (const path of [
    "/",
    "/settings",
    "/scheduled-messages?filter=pending",
    "/guides#private-api",
  ]) {
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "top-level"),
      "allow"
    );
  }
});

test("same-origin API targets are denied, including encoded spellings", () => {
  for (const path of [
    "/api",
    "/api/",
    "/api/v1/config",
    "/API/v1/config",
    "/%61pi/v1/config",
    "/%2561pi/v1/config",
    "/api%2fv1%2fconfig",
  ]) {
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "top-level"),
      "deny",
      path
    );
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "new-window"),
      "deny",
      path
    );
  }
});

test("same-origin attachment and download routes cannot become documents", () => {
  for (const path of [
    "/api/v1/attachment/guid/download",
    "/api/v1/rcs/attachment/media/download",
    "/attachment/guid/download",
    "/attachments/guid",
    "/download/guid",
    "/files/attachment/guid/download",
  ]) {
    assert.equal(isPrivilegedRendererPath(path), true, path);
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "top-level"),
      "deny",
      path
    );
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "new-window"),
      "deny",
      path
    );
  }
});

test("similarly named SPA routes are not over-blocked", () => {
  for (const path of [
    "/guides/downloads",
    "/guides/attachments",
    "/settings?next=/api/v1/config",
  ]) {
    assert.equal(isPrivilegedRendererPath(path), false, path);
    assert.equal(
      rendererNavigationAction(`${origin}${path}`, origin, "top-level"),
      "allow",
      path
    );
  }
});

test("http(s) links outside the daemon origin still open in the system browser", () => {
  for (const target of [
    "https://docs.bluebubbles.app/private-api/",
    "http://example.test/api/v1/docs",
  ]) {
    assert.equal(
      rendererNavigationAction(target, origin, "top-level"),
      "open-external"
    );
    assert.equal(
      rendererNavigationAction(target, origin, "new-window"),
      "open-external"
    );
  }

  assert.equal(
    rendererNavigationAction(`${origin}/settings`, origin, "new-window"),
    "open-external"
  );
});

test("malformed and non-http targets are denied without external dispatch", () => {
  for (const target of [
    "not a URL",
    "file:///tmp/payload.html",
    "javascript:alert(1)",
    "data:text/html,payload",
  ]) {
    assert.equal(
      rendererNavigationAction(target, origin, "top-level"),
      "deny",
      target
    );
    assert.equal(
      rendererNavigationAction(target, origin, "new-window"),
      "deny",
      target
    );
  }

  assert.equal(
    rendererNavigationAction(
      "http://localhost.evil.test:1234/settings",
      origin,
      "top-level"
    ),
    "open-external"
  );
  assert.equal(
    rendererNavigationAction(
      `${origin}/settings`,
      "not an origin",
      "top-level"
    ),
    "deny"
  );
});

test("the lifecycle guard applies the policy to navigation, redirects, and window.open", async () => {
  const listeners = new Map();
  const opened = [];
  let windowOpenHandler;
  const webContents = {
    on(event, listener) {
      listeners.set(event, listener);
    },
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler;
    },
  };
  installRendererNavigationGuards(webContents, origin, (url) => {
    opened.push(url);
  });

  assert.deepEqual([...listeners.keys()], ["will-navigate", "will-redirect"]);
  assert.equal(typeof windowOpenHandler, "function");

  let prevented = false;
  listeners.get("will-navigate")({
    url: `${origin}/settings`,
    isMainFrame: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(
    prevented,
    false,
    "normal SPA navigation remains in the renderer"
  );

  listeners.get("will-redirect")({
    url: `${origin}/api/v1/attachment/guid/download`,
    isMainFrame: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(
    prevented,
    true,
    "a redirect cannot bypass the API navigation policy"
  );
  assert.deepEqual(
    opened,
    [],
    "local privileged responses are not sent to another browser"
  );

  prevented = false;
  listeners.get("will-navigate")({
    url: "https://docs.bluebubbles.app/",
    isMainFrame: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  await Promise.resolve();
  assert.equal(prevented, true);
  assert.deepEqual(opened, ["https://docs.bluebubbles.app/"]);

  assert.deepEqual(windowOpenHandler({ url: `${origin}/api/v1/config` }), {
    action: "deny",
  });
  assert.deepEqual(opened, ["https://docs.bluebubbles.app/"]);
  assert.deepEqual(windowOpenHandler({ url: "https://example.test/help" }), {
    action: "deny",
  });
  await Promise.resolve();
  assert.deepEqual(opened, [
    "https://docs.bluebubbles.app/",
    "https://example.test/help",
  ]);
});

const electronExecutable = path.join(
  repoRoot,
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
);
const browserWindowSkipReason =
  process.platform !== "darwin"
    ? "the production Electron shell is macOS-only"
    : !fs.existsSync(electronExecutable)
    ? "the Electron binary has not been downloaded (run node node_modules/electron/install.js)"
    : process.env.GATOR_RUN_ELECTRON_BROWSERWINDOW_TEST !== "1"
    ? "set GATOR_RUN_ELECTRON_BROWSERWINDOW_TEST=1 on a graphical macOS runner"
    : false;

test(
  "a real sandboxed BrowserWindow denies renderer-driven API and attachment navigation",
  { skip: browserWindowSkipReason, timeout: 20_000 },
  async () => {
    const fixture = path.join(
      repoRoot,
      "packages/server/test/fixtures/navigation-browserwindow-main.mjs"
    );
    const env = { ...process.env };
    // Codex/test hosts may set this to make the Electron executable behave like plain Node.
    // The integration proof needs Chromium and a genuine BrowserWindow, so never inherit it.
    delete env.ELECTRON_RUN_AS_NODE;
    // The fixture imports the production TypeScript policy directly. Electron's native ESM loader
    // does not resolve its extensionless TypeScript dependency, while the reviewed project loader
    // does; install that resolver before Electron evaluates the fixture.
    const inheritedNodeOptions = env.NODE_OPTIONS?.trim();
    env.NODE_OPTIONS = inheritedNodeOptions ? `${inheritedNodeOptions} --import=tsx` : "--import=tsx";

    const result = await new Promise((resolve, reject) => {
      const child = spawn(electronExecutable, [fixture], {
        cwd: repoRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `Electron BrowserWindow fixture timed out. stderr:\n${stderr}`
          )
        );
      }, 15_000);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });

    assert.equal(
      result.code,
      0,
      `Electron BrowserWindow fixture failed (signal ${
        result.signal ?? "none"
      }):\n${result.stderr}`
    );
    const line = result.stdout
      .split(/\r?\n/)
      .find((candidate) =>
        candidate.startsWith("BROWSERWINDOW_SECURITY_RESULT ")
      );
    assert.ok(
      line,
      `Electron fixture emitted no result. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
    const report = JSON.parse(
      line.slice("BROWSERWINDOW_SECURITY_RESULT ".length)
    );

    const pinnedElectron = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "packages/server/package.json"), "utf8")
    ).devDependencies.electron;
    assert.equal(
      report.electron,
      pinnedElectron,
      "the proof ran under the pinned Electron runtime"
    );
    assert.equal(
      report.initialDocumentHits,
      1,
      "the harmless SPA document loaded exactly once"
    );
    assert.deepEqual(
      report.externalDispatches,
      [],
      "denied local paths were not sent to the system browser"
    );
    assert.equal(report.attempts.length, 3);
    for (const attempt of report.attempts) {
      assert.equal(attempt.event.url, `${report.origin}${attempt.pathname}`);
      assert.equal(attempt.event.isMainFrame, true);
      assert.equal(attempt.event.defaultPrevented, true, attempt.pathname);
      assert.equal(attempt.finalUrl, `${report.origin}/`, attempt.pathname);
      assert.equal(attempt.targetRequestHits, 0, attempt.pathname);
      assert.equal(attempt.privilegedDocumentExecuted, false, attempt.pathname);
    }
  }
);

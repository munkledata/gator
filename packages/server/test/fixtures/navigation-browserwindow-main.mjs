import http from "node:http";
import { app, BrowserWindow } from "electron";
import { installRendererNavigationGuards } from "../../src/navigationPolicy.ts";

app.commandLine.appendSwitch("disable-gpu");

const hits = new Map();
const externalDispatches = [];
let window = null;
let server = null;

function stage(name) {
    process.stderr.write(`browserwindow-fixture:${name}\n`);
}

function incrementHit(pathname) {
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
}

function listen() {
    return new Promise((resolve, reject) => {
        server = http.createServer((request, response) => {
            const url = new URL(request.url ?? "/", "http://fixture.invalid");
            incrementHit(url.pathname);
            if (url.pathname === "/") {
                response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                response.end("<!doctype html><title>Navigation fixture</title><h1>Navigation fixture</h1>");
                return;
            }
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            response.end("<!doctype html><script>globalThis.PRIVILEGED_DOCUMENT_EXECUTED = true</script>");
        });
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("navigation fixture did not receive a TCP port"));
                return;
            }
            resolve(address.port);
        });
    });
}

function withTimeout(promise, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5_000);
        })
    ]).finally(() => clearTimeout(timer));
}

async function attemptRendererNavigation(origin, pathname) {
    const target = `${origin}${pathname}`;
    const observed = new Promise(resolve => {
        window.webContents.once("will-navigate", details => {
            resolve({
                url: details.url,
                isMainFrame: details.isMainFrame,
                defaultPrevented: details.defaultPrevented
            });
        });
    });

    await window.webContents.executeJavaScript(`location.assign(${JSON.stringify(target)})`);
    const event = await withTimeout(observed, `will-navigate for ${pathname}`);
    await new Promise(resolve => setImmediate(resolve));

    return {
        pathname,
        event,
        finalUrl: window.webContents.getURL(),
        targetRequestHits: hits.get(pathname) ?? 0,
        privilegedDocumentExecuted: await window.webContents.executeJavaScript(
            "Boolean(globalThis.PRIVILEGED_DOCUMENT_EXECUTED)"
        )
    };
}

async function main() {
    stage("listen-start");
    const port = await listen();
    stage("listen-ready");
    const origin = `http://127.0.0.1:${port}`;
    await app.whenReady();
    stage("app-ready");

    window = new BrowserWindow({
        show: false,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    installRendererNavigationGuards(window.webContents, origin, url => {
        externalDispatches.push(url);
    });
    await window.loadURL(origin);
    stage("window-loaded");

    const api = await attemptRendererNavigation(origin, "/api/v1/ping");
    stage("api-denied");
    const attachment = await attemptRendererNavigation(origin, "/attachment/security-guid/download");
    stage("attachment-denied");
    const routedAttachment = await attemptRendererNavigation(origin, "/api/v1/rcs/attachment/security-media/download");
    stage("routed-attachment-denied");

    process.stdout.write(
        `BROWSERWINDOW_SECURITY_RESULT ${JSON.stringify({
            electron: process.versions.electron,
            origin,
            initialDocumentHits: hits.get("/") ?? 0,
            externalDispatches,
            attempts: [api, attachment, routedAttachment]
        })}\n`
    );
    stage("reported");
}

async function run() {
    try {
        await main();
    } catch (error) {
        console.error(error instanceof Error ? error.stack : String(error));
        process.exitCode = 1;
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        if (server) await new Promise(resolve => server.close(() => resolve()));
        app.quit();
    }
}

// Electron cannot finish startup while its ESM main module is top-level-awaiting app.whenReady().
// Start the async lifecycle without blocking module evaluation so the ready event can be delivered.
void run().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
    app.quit();
});

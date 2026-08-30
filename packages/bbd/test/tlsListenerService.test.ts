import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger, LogLevel } from "../src/core/logger";
import {
    closeTlsListenerResources,
    TlsListenerService,
    type TlsCertificateSummary,
    type TlsListenerHandle,
    type TlsListenerSettings
} from "../src/networking/TlsListenerService";
import type { TlsMaterial } from "../src/networking/CertificateService";

const INITIAL_MATERIAL = { key: "key-initial", cert: "cert-initial" };
const RENEWED_MATERIAL = { key: "key-renewed", cert: "cert-renewed" };
const FALLBACK_MATERIAL = { key: "key-fallback", cert: "cert-fallback" };

function deferred<T>(): {
    promise: Promise<T>;
    resolve(value: T | PromiseLike<T>): void;
    reject(reason?: unknown): void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) return;
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    throw new Error(message);
}

interface LogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

function capturingLogger(): { logger: Logger; entries: LogEntry[] } {
    const entries: LogEntry[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
        };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child: () => logger
    };
    return { logger, entries };
}

function settings(overrides: Partial<TlsListenerSettings> = {}): TlsListenerSettings {
    return {
        enabled: true,
        port: 9443,
        mode: "self-signed",
        certPath: "",
        keyPath: "",
        domain: "configured.example.test",
        ...overrides
    };
}

function summaryFor(cert: string): TlsCertificateSummary {
    return {
        domain: `${cert}.example.test`,
        certExpiry: "2035-01-02T03:04:05.000Z",
        issuer: `issuer-${cert}`,
        subjectAltName: `DNS:${cert}.example.test`
    };
}

function privateError(code: string): Error {
    return Object.assign(
        new Error("PRIVATE_TLS_RUNTIME_CANARY /Users/alice/tls.key https://user:pass@example.test/?token=secret"),
        { code }
    );
}

function createHarness(initial: TlsListenerSettings = settings()) {
    let current = { ...initial };
    const capture = capturingLogger();
    const calls = {
        custom: [] as Array<{ certPath: string; keyPath: string }>,
        selfSigned: [] as Array<{ commonName: string; sans: string[] }>,
        acmeEnsure: 0,
        renewalStart: 0,
        acmeStop: 0,
        listenerMaterials: [] as TlsMaterial[],
        listen: [] as Array<{ port: number; host: string }>,
        reload: [] as TlsMaterial[],
        close: 0,
        closeCompleted: 0,
        summarized: [] as string[],
        shutdownOrder: [] as string[]
    };
    let customMaterial = INITIAL_MATERIAL;
    let selfSignedMaterial = INITIAL_MATERIAL;
    let acmeMaterial = INITIAL_MATERIAL;
    let customError: unknown;
    let selfSignedError: unknown;
    let acmeError: unknown;
    const factoryErrors: unknown[] = [];
    let listenError: unknown;
    let reloadError: unknown;
    let closeError: unknown;
    let renewalError: unknown;
    let acmeStopError: unknown;
    let selfSignedWork: Promise<TlsMaterial> | undefined;
    let listenWork: Promise<number | void> | undefined;
    const closeWorks: Promise<void>[] = [];
    let acmeStopWork: Promise<void> | undefined;
    let boundPort = initial.port;
    let listenerResourceLive = false;

    const handle: TlsListenerHandle = {
        async listen(options) {
            calls.listen.push(options);
            if (listenError !== undefined) throw listenError;
            const returnedPort = listenWork ? await listenWork : boundPort;
            listenerResourceLive = true;
            return returnedPort;
        },
        setSecureContext(material) {
            calls.reload.push(material);
            if (reloadError !== undefined) throw reloadError;
        },
        async close() {
            calls.close += 1;
            calls.shutdownOrder.push("listener-close");
            listenerResourceLive = false;
            if (closeError !== undefined) throw closeError;
            const closeWork = closeWorks.shift();
            if (closeWork) await closeWork;
            calls.closeCompleted += 1;
        }
    };

    const service = new TlsListenerService({
        settings: () => current,
        certificates: {
            loadFrom(certPath, keyPath) {
                calls.custom.push({ certPath, keyPath });
                if (customError !== undefined) throw customError;
                return customMaterial;
            },
            async ensureSelfSigned(commonName, sans) {
                calls.selfSigned.push({ commonName, sans });
                if (selfSignedError !== undefined) throw selfSignedError;
                if (selfSignedWork) return selfSignedWork;
                return selfSignedMaterial;
            }
        },
        acme: {
            async ensure() {
                calls.acmeEnsure += 1;
                if (acmeError !== undefined) throw acmeError;
                return acmeMaterial;
            },
            startRenewal() {
                calls.renewalStart += 1;
                if (renewalError !== undefined) throw renewalError;
            },
            async stop() {
                calls.acmeStop += 1;
                calls.shutdownOrder.push("acme-stop");
                if (acmeStopError !== undefined) throw acmeStopError;
                if (acmeStopWork) await acmeStopWork;
            }
        },
        createListener(material) {
            calls.listenerMaterials.push(material);
            if (factoryErrors.length > 0) throw factoryErrors.shift();
            return handle;
        },
        summarizeCertificate(cert) {
            calls.summarized.push(cert);
            return summaryFor(cert);
        },
        logger: capture.logger
    });

    return {
        service,
        calls,
        capture,
        handle,
        setSettings(next: Partial<TlsListenerSettings>) {
            current = { ...current, ...next };
        },
        setBoundPort(port: number) {
            boundPort = port;
        },
        setCustomMaterial(material: TlsMaterial) {
            customMaterial = material;
        },
        setSelfSignedMaterial(material: TlsMaterial) {
            selfSignedMaterial = material;
        },
        setAcmeMaterial(material: TlsMaterial) {
            acmeMaterial = material;
        },
        failCustom(error: unknown) {
            customError = error;
        },
        failSelfSigned(error: unknown) {
            selfSignedError = error;
        },
        failAcme(error: unknown) {
            acmeError = error;
        },
        failFactory(error: unknown) {
            factoryErrors.push(error);
        },
        failListen(error: unknown) {
            listenError = error;
        },
        failReload(error: unknown) {
            reloadError = error;
        },
        failClose(error: unknown) {
            closeError = error;
        },
        failRenewal(error: unknown) {
            renewalError = error;
        },
        failAcmeStop(error: unknown) {
            acmeStopError = error;
        },
        deferSelfSigned(work: Promise<TlsMaterial>) {
            selfSignedWork = work;
        },
        deferListen(work: Promise<number | void>) {
            listenWork = work;
        },
        deferClose(work: Promise<void>) {
            closeWorks.push(work);
        },
        deferAcmeStop(work: Promise<void>) {
            acmeStopWork = work;
        },
        isListenerResourceLive() {
            return listenerResourceLive;
        }
    };
}

test("custom paths retain legacy precedence and status snapshots the exact served material", async () => {
    const harness = createHarness(
        settings({
            mode: "self-signed",
            certPath: "/configured/custom-cert.pem",
            keyPath: "/configured/custom-key.pem"
        })
    );
    harness.setCustomMaterial(INITIAL_MATERIAL);
    harness.setBoundPort(10443);

    await harness.service.start();

    assert.deepEqual(harness.calls.custom, [
        { certPath: "/configured/custom-cert.pem", keyPath: "/configured/custom-key.pem" }
    ]);
    assert.deepEqual(harness.calls.selfSigned, []);
    assert.equal(harness.calls.listenerMaterials[0], INITIAL_MATERIAL);
    assert.deepEqual(harness.calls.listen, [{ port: 9443, host: "0.0.0.0" }]);
    assert.deepEqual(harness.calls.summarized, ["cert-initial"]);

    const active = harness.service.status();
    assert.equal(active.configuredMode, "self-signed");
    assert.equal(active.effectiveCertificateSource, "custom");
    assert.equal(active.serving, true);
    assert.equal(active.boundPort, 10443);
    assert.equal(active.fallback, false);
    assert.equal(active.degraded, false);
    assert.equal(active.restartRequired, false);
    assert.deepEqual(active.certificate, summaryFor("cert-initial"));
    harness.setSettings({
        certPath: "/different/cert.pem",
        keyPath: "/different/key.pem",
        domain: "different.example.test"
    });
    const changed = harness.service.status();
    assert.equal(changed.restartRequired, true);
    assert.deepEqual(changed.certificate, summaryFor("cert-initial"));
    assert.deepEqual(harness.calls.summarized, ["cert-initial"], "status never rereads desired certificate paths");
});

test("configured TLS domain is the self-signed identity for primary and fallback material", async () => {
    const primary = createHarness();
    await primary.service.start();
    assert.deepEqual(primary.calls.selfSigned, [
        { commonName: "configured.example.test", sans: ["configured.example.test"] }
    ]);

    const fallback = createHarness(settings({ mode: "letsencrypt" }));
    fallback.failAcme(new Error("configured ACME unavailable"));
    await fallback.service.start();
    assert.deepEqual(fallback.calls.selfSigned, [
        { commonName: "configured.example.test", sans: ["configured.example.test"] }
    ]);
});

test("configured and effective enablement stay separate until a restart", async () => {
    const enabled = createHarness();
    await enabled.service.start();
    enabled.setSettings({ enabled: false });

    assert.equal(enabled.service.status().configuredEnabled, false);
    assert.equal(enabled.service.status().serving, true);
    assert.equal(enabled.service.status().restartRequired, true);

    const disabled = createHarness(settings({ enabled: false }));
    await disabled.service.start();
    assert.equal(disabled.service.status().restartRequired, false);
    disabled.setSettings({ enabled: true });
    assert.equal(disabled.service.status().serving, false);
    assert.equal(disabled.service.status().restartRequired, true);
});

test("certificate-source failure falls back, starts configured ACME renewal, and never leaks the error", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    harness.failAcme(privateError("EACCES"));
    harness.setSelfSignedMaterial(FALLBACK_MATERIAL);

    await harness.service.start();

    assert.equal(harness.calls.acmeEnsure, 1);
    assert.equal(harness.calls.renewalStart, 1);
    assert.equal(harness.calls.listenerMaterials[0], FALLBACK_MATERIAL);
    const status = harness.service.status();
    assert.equal(status.serving, true);
    assert.equal(status.configuredMode, "letsencrypt");
    assert.equal(status.effectiveCertificateSource, "self-signed");
    assert.equal(status.fallback, true);
    assert.equal(status.degraded, true);
    assert.equal(status.restartRequired, true);

    const log = JSON.stringify(harness.capture.entries);
    assert.match(log, /tls setup failed; outcome=self-signed-fallback/);
    assert.match(log, /code=EACCES/);
    assert.doesNotMatch(log, /PRIVATE_TLS_RUNTIME_CANARY|alice|user:pass|token=secret/);
});

test("a failed fallback or listener construction/listen is contained and recorded as not serving", async t => {
    await t.test("fallback failure", async () => {
        const harness = createHarness(settings({ mode: "custom", certPath: "missing", keyPath: "missing" }));
        harness.failCustom(privateError("ENOENT"));
        harness.failSelfSigned(privateError("EIO"));

        await harness.service.start();

        assert.equal(harness.calls.listenerMaterials.length, 0);
        assert.equal(harness.service.status().serving, false);
        assert.equal(harness.service.status().degraded, true);
        assert.equal(harness.service.status().restartRequired, true);
        assert.match(JSON.stringify(harness.capture.entries), /tls fallback failed; outcome=listener-disabled/);
    });

    await t.test("configured material validation failure retries with self-signed material", async () => {
        const harness = createHarness(settings({ mode: "letsencrypt" }));
        harness.setAcmeMaterial(INITIAL_MATERIAL);
        harness.setSelfSignedMaterial(FALLBACK_MATERIAL);
        harness.failFactory(privateError("ERR_OSSL_X509_KEY_VALUES_MISMATCH"));

        await harness.service.start();

        assert.equal(harness.service.status().serving, true);
        assert.equal(harness.service.status().effectiveCertificateSource, "self-signed");
        assert.equal(harness.service.status().fallback, true);
        assert.equal(harness.calls.renewalStart, 1);
        assert.deepEqual(harness.calls.listenerMaterials, [INITIAL_MATERIAL, FALLBACK_MATERIAL]);
        assert.equal(harness.calls.close, 0);
        assert.match(
            JSON.stringify(harness.capture.entries),
            /tls listener setup failed; outcome=self-signed-fallback/
        );
    });

    await t.test("configured and fallback material validation failures disable the listener", async () => {
        const harness = createHarness(settings({ mode: "letsencrypt" }));
        harness.failFactory(privateError("ERR_OSSL_X509_KEY_VALUES_MISMATCH"));
        harness.failFactory(privateError("ERR_OSSL_X509_KEY_VALUES_MISMATCH"));

        await harness.service.start();

        assert.equal(harness.service.status().serving, false);
        assert.deepEqual(harness.calls.listenerMaterials, [INITIAL_MATERIAL, INITIAL_MATERIAL]);
        assert.match(JSON.stringify(harness.capture.entries), /tls listener failed; outcome=listener-disabled/);
    });

    await t.test("listen failure closes its partial handle", async () => {
        const harness = createHarness();
        harness.failListen(privateError("EADDRINUSE"));

        await harness.service.start();

        assert.equal(harness.service.status().serving, false);
        assert.equal(harness.calls.close, 1);
        assert.match(JSON.stringify(harness.capture.entries), /code=EADDRINUSE/);
    });
});

test("reload applies only to a live unchanged listener and failed reload retains prior truth", async () => {
    const harness = createHarness();
    await harness.service.start();

    const applied = harness.service.reload(RENEWED_MATERIAL, "self-signed");
    assert.deepEqual(applied, { applied: true, restartRequired: false, reason: null });
    assert.equal(harness.calls.reload[0], RENEWED_MATERIAL);
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-renewed"));

    harness.setSettings({ port: 9555 });
    const settingsChanged = harness.service.reload(FALLBACK_MATERIAL, "self-signed");
    assert.deepEqual(settingsChanged, { applied: false, restartRequired: true, reason: "settings-changed" });
    assert.equal(harness.calls.reload.length, 1, "restart-only changes never touch the live secure context");
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-renewed"));

    harness.setSettings({ port: 9443 });
    harness.failReload(privateError("ERR_TLS_CONTEXT"));
    const failed = harness.service.reload(FALLBACK_MATERIAL, "self-signed");
    assert.deepEqual(failed, { applied: false, restartRequired: true, reason: "apply-failed" });
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-renewed"));
    assert.equal(harness.service.status().degraded, true);
    assert.equal(harness.service.status().restartRequired, true);
    assert.doesNotMatch(JSON.stringify(harness.capture.entries), /PRIVATE_TLS_RUNTIME_CANARY/);
});

test("reload without a live listener is restart-required", async () => {
    const harness = createHarness(settings({ enabled: false }));
    await harness.service.start();
    harness.setSettings({ enabled: true });

    assert.deepEqual(harness.service.reload(RENEWED_MATERIAL, "letsencrypt"), {
        applied: false,
        restartRequired: true,
        reason: "no-listener"
    });
    assert.deepEqual(harness.calls.reload, []);
});

test("ACME renewal starts only after a Let's Encrypt listener is live and stop owns both resources", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    harness.setAcmeMaterial(INITIAL_MATERIAL);

    await harness.service.start();

    assert.equal(harness.calls.renewalStart, 1);
    assert.equal(harness.service.status().effectiveCertificateSource, "letsencrypt");
    await Promise.all([harness.service.stop(), harness.service.stop()]);
    assert.equal(harness.calls.acmeStop, 1);
    assert.equal(harness.calls.close, 1);
    assert.deepEqual(harness.calls.shutdownOrder, ["listener-close", "acme-stop"]);
    assert.equal(harness.service.status().serving, false);
    assert.equal(harness.service.status().restartRequired, true);

    const failed = createHarness(settings({ mode: "letsencrypt" }));
    failed.failListen(privateError("EADDRINUSE"));
    await failed.service.start();
    assert.equal(failed.calls.renewalStart, 0, "a listener that never bound must not own a renewal timer");
    await failed.service.stop();
    assert.equal(failed.calls.acmeStop, 1);
});

test("stop fences a start awaiting certificate material and the retained stop remains sufficient", async () => {
    const harness = createHarness();
    const material = deferred<TlsMaterial>();
    harness.deferSelfSigned(material.promise);

    const starting = harness.service.start();
    await waitFor(() => harness.calls.selfSigned.length === 1, "certificate acquisition did not start");
    let stopSettled = false;
    const stopping = harness.service.stop().then(() => {
        stopSettled = true;
    });
    assert.equal(harness.service.status().serving, false, "stop admission clears runtime truth immediately");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stopSettled, false, "the retained stop owns the pending start boundary");

    material.resolve(INITIAL_MATERIAL);
    await Promise.all([starting, stopping]);

    assert.deepEqual(harness.calls.listenerMaterials, [], "late material cannot construct a listener after stop");
    assert.deepEqual(harness.calls.listen, []);
    assert.equal(harness.calls.close, 0, "there is no late handle to close when material was still pending");
    assert.equal(harness.service.status().serving, false);
    assert.equal(harness.service.status().restartRequired, true);
});

test("stop re-closes a resource that becomes live after an earlier close and waits for cleanup", async () => {
    const harness = createHarness();
    const listening = deferred<number>();
    harness.deferListen(listening.promise);

    const starting = harness.service.start();
    await waitFor(() => harness.calls.listen.length === 1, "listener bind did not start");
    let stopSettled = false;
    const stopping = harness.service.stop().then(() => {
        stopSettled = true;
    });

    assert.equal(harness.service.status().serving, false);
    assert.equal(harness.calls.close, 1, "stop begins closing the pending listener immediately");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(harness.calls.closeCompleted, 1, "the early physical close finishes while bind is still pending");
    assert.equal(harness.isListenerResourceLive(), false);
    assert.equal(stopSettled, false, "the retained stop waits for the pending bind to be fenced");

    const lateCleanup = deferred<void>();
    harness.deferClose(lateCleanup.promise);
    listening.resolve(9443);
    await waitFor(() => harness.calls.close === 2, "late live resource cleanup did not start");

    assert.equal(harness.isListenerResourceLive(), false, "the late resource is closed as soon as it becomes live");
    assert.equal(harness.calls.closeCompleted, 1, "late cleanup remains in progress");
    assert.equal(stopSettled, false, "the retained stop waits for the fresh physical cleanup");
    lateCleanup.resolve(undefined);
    await Promise.all([starting, stopping]);

    assert.equal(harness.calls.close, 2, "the stale-generation fence performs a fresh physical close");
    assert.equal(harness.calls.closeCompleted, 2);
    assert.equal(harness.isListenerResourceLive(), false, "no late listener resource survives stop");
    assert.equal(harness.service.status().serving, false, "late bind success cannot resurrect runtime status");
});

test("a fallback listener starts one Let's Encrypt renewal owner and later reloads reuse it", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    harness.failAcme(privateError("EACCES"));
    harness.setSelfSignedMaterial(FALLBACK_MATERIAL);
    await harness.service.start();
    harness.failAcme(undefined);
    assert.equal(harness.calls.renewalStart, 1, "configured renewal starts as soon as fallback is serving");

    assert.deepEqual(harness.service.reload(RENEWED_MATERIAL, "letsencrypt"), {
        applied: true,
        restartRequired: false,
        reason: null
    });
    assert.equal(harness.calls.renewalStart, 1);
    assert.equal(harness.service.status().effectiveCertificateSource, "letsencrypt");
    assert.equal(harness.service.status().fallback, false);
    assert.equal(harness.service.status().degraded, false);
    assert.equal(harness.service.status().restartRequired, false);

    const nextMaterial = { key: "key-next", cert: "cert-next" };
    assert.equal(harness.service.reload(nextMaterial, "letsencrypt").applied, true);
    assert.equal(harness.calls.renewalStart, 1, "later renewals reuse the existing timer owner");
});

test("a fallback renewal-owner failure preserves serving truth and a later reload retries ownership", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    harness.failAcme(privateError("EACCES"));
    harness.failRenewal(privateError("EIO"));
    harness.setSelfSignedMaterial(FALLBACK_MATERIAL);
    await harness.service.start();

    assert.equal(harness.calls.renewalStart, 1, "fallback bind attempts configured renewal without a manual reload");
    assert.equal(harness.service.status().serving, true);
    assert.equal(harness.service.status().effectiveCertificateSource, "self-signed");
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-fallback"));
    assert.equal(harness.service.status().fallback, true);
    assert.equal(harness.service.status().degraded, true);
    assert.equal(harness.service.status().restartRequired, true);

    harness.failAcme(undefined);

    assert.deepEqual(harness.service.reload(RENEWED_MATERIAL, "letsencrypt"), {
        applied: true,
        restartRequired: true,
        reason: "renewal-setup-failed"
    });
    assert.equal(harness.calls.reload[0], RENEWED_MATERIAL, "the live secure context was applied first");
    assert.equal(harness.calls.renewalStart, 2, "an unowned renewal timer is retried after a successful apply");
    assert.equal(harness.service.status().effectiveCertificateSource, "letsencrypt");
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-renewed"));
    assert.equal(harness.service.status().fallback, false);
    assert.equal(harness.service.status().degraded, true);
    assert.equal(harness.service.status().restartRequired, true);

    harness.failRenewal(undefined);
    const nextMaterial = { key: "key-next", cert: "cert-next" };
    assert.deepEqual(harness.service.reload(nextMaterial, "letsencrypt"), {
        applied: true,
        restartRequired: false,
        reason: null
    });
    assert.equal(harness.calls.renewalStart, 3, "a later successful retry acquires renewal ownership");
    assert.deepEqual(harness.service.status().certificate, summaryFor("cert-next"));
    assert.equal(harness.service.status().degraded, false);
    assert.equal(harness.service.status().restartRequired, false);

    const latestMaterial = { key: "key-latest", cert: "cert-latest" };
    assert.equal(harness.service.reload(latestMaterial, "letsencrypt").applied, true);
    assert.equal(harness.calls.renewalStart, 3, "the recovered owner is not duplicated");
    const logs = JSON.stringify(harness.capture.entries);
    assert.match(logs, /tls renewal setup failed; outcome=restart-required/);
    assert.doesNotMatch(logs, /PRIVATE_TLS_RUNTIME_CANARY|alice|user:pass|token=secret/);
});

test("stop clears status and begins listener and renewal shutdown concurrently", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    await harness.service.start();
    const close = deferred<void>();
    const acmeStop = deferred<void>();
    harness.deferClose(close.promise);
    harness.deferAcmeStop(acmeStop.promise);

    let settled = false;
    const stopping = harness.service.stop().then(() => {
        settled = true;
    });

    assert.equal(harness.service.status().serving, false, "status clears synchronously at stop admission");
    assert.equal(harness.calls.close, 1, "listener close begins without awaiting renewal shutdown");
    assert.equal(harness.calls.acmeStop, 1, "renewal shutdown begins in the same stop admission");
    assert.equal(settled, false);

    close.resolve(undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "stop still awaits the independent renewal shutdown");
    acmeStop.resolve(undefined);
    await stopping;
    assert.equal(settled, true);
});

test("stop isolates listener and renewal shutdown failures, awaits both once, and reports incomplete shutdown", async () => {
    const harness = createHarness(settings({ mode: "letsencrypt" }));
    await harness.service.start();
    harness.failClose(privateError("EPIPE"));
    harness.failAcmeStop(privateError("ETIMEDOUT"));

    const stopping = harness.service.stop();
    assert.equal(harness.service.stop(), stopping, "concurrent callers share the exact stop result");
    await assert.rejects(stopping, { message: "TLS shutdown did not complete" });

    assert.equal(harness.calls.close, 1);
    assert.equal(harness.calls.acmeStop, 1);
    assert.equal(harness.service.status().serving, false);
    const logs = JSON.stringify(harness.capture.entries);
    assert.match(logs, /tls listener shutdown failed; outcome=incomplete/);
    assert.match(logs, /tls renewal shutdown failed; outcome=incomplete/);
    assert.match(logs, /code=EPIPE/);
    assert.match(logs, /code=ETIMEDOUT/);
    assert.doesNotMatch(logs, /PRIVATE_TLS_RUNTIME_CANARY|alice|user:pass|token=secret/);
});

test("production TLS cleanup owns both async boundaries and returns failures to service containment", async t => {
    const cases = [
        {
            name: "Socket.IO rejects while Fastify is delayed",
            failedBoundary: "socket.io" as const,
            expectedCode: "TLS_SOCKET_IO_CLOSE_FAILED"
        },
        {
            name: "Fastify rejects while Socket.IO is delayed",
            failedBoundary: "fastify" as const,
            expectedCode: "TLS_FASTIFY_CLOSE_FAILED"
        }
    ];

    for (const scenario of cases) {
        await t.test(scenario.name, async () => {
            const harness = createHarness();
            const socketClose = deferred<void>();
            const fastifyClose = deferred<void>();
            const starts: string[] = [];
            const unhandled: unknown[] = [];
            let surfacedError: unknown;
            const onUnhandled = (reason: unknown): void => {
                unhandled.push(reason);
            };
            harness.handle.close = () =>
                closeTlsListenerResources(
                    {
                        close() {
                            starts.push("socket.io");
                            return socketClose.promise;
                        }
                    },
                    {
                        close() {
                            starts.push("fastify");
                            return fastifyClose.promise;
                        }
                    }
                ).catch(error => {
                    surfacedError = error;
                    throw error;
                });

            await harness.service.start();
            process.on("unhandledRejection", onUnhandled);
            let stopSettled = false;
            const stopping = harness.service.stop();
            const observedStop = stopping.then(
                () => {
                    stopSettled = true;
                },
                () => {
                    stopSettled = true;
                }
            );

            try {
                assert.deepEqual(starts, ["socket.io", "fastify"], "both cleanup boundaries begin promptly");
                assert.equal(harness.service.status().serving, false, "identity is withdrawn before async cleanup");

                if (scenario.failedBoundary === "socket.io") {
                    socketClose.reject(privateError("EIO"));
                } else {
                    fastifyClose.reject(privateError("EIO"));
                }
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.equal(stopSettled, false, "one settled boundary cannot release stop while the other is pending");

                if (scenario.failedBoundary === "socket.io") {
                    fastifyClose.resolve(undefined);
                } else {
                    socketClose.resolve(undefined);
                }
                await assert.rejects(stopping, { message: "TLS shutdown did not complete" });
                await observedStop;
                await new Promise<void>(resolve => setImmediate(resolve));

                assert.equal(stopSettled, true);
                assert.deepEqual(unhandled, [], "the async rejection stays owned by TlsListenerService");
                assert.ok(surfacedError instanceof Error);
                assert.equal(surfacedError.message, "TLS listener resource shutdown failed");
                assert.equal(
                    (surfacedError as Error & { code?: string }).code,
                    scenario.expectedCode,
                    "the helper returns a fixed boundary classification before service containment"
                );
                const logs = JSON.stringify(harness.capture.entries);
                assert.match(logs, /tls listener shutdown failed.*details=omitted/);
                assert.doesNotMatch(logs, /PRIVATE_TLS_RUNTIME_CANARY|alice|user:pass|token=secret/);
            } finally {
                socketClose.resolve(undefined);
                fastifyClose.resolve(undefined);
                await stopping.catch(() => undefined);
                process.off("unhandledRejection", onUnhandled);
            }
        });
    }
});

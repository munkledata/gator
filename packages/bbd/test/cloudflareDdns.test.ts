import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { EventBus } from "../src/core/bus";
import type { Logger, LogLevel } from "../src/core/logger";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import {
    CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
    normalizeCloudflareDdnsIntervalSeconds
} from "../src/config/cloudflareDdnsPolicy";
import { parseConfig } from "../src/config/configSchema";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { CloudflareDdns, type CloudflareDdnsSettings, type DdnsFetch } from "../src/networking/CloudflareDdns";

interface CapturedLogCall {
    level: LogLevel;
    message: string;
    args: unknown[];
}

class CapturingLogger implements Logger {
    readonly calls: CapturedLogCall[] = [];
    readonly #onCall?: (call: CapturedLogCall) => void;

    constructor(onCall?: (call: CapturedLogCall) => void) {
        this.#onCall = onCall;
    }

    #write(level: LogLevel, message: string, args: unknown[]): void {
        const call = { level, message, args };
        this.calls.push(call);
        this.#onCall?.(call);
    }

    trace(message: string, ...args: unknown[]): void {
        this.#write("trace", message, args);
    }
    debug(message: string, ...args: unknown[]): void {
        this.#write("debug", message, args);
    }
    info(message: string, ...args: unknown[]): void {
        this.#write("info", message, args);
    }
    warn(message: string, ...args: unknown[]): void {
        this.#write("warn", message, args);
    }
    error(message: string, ...args: unknown[]): void {
        this.#write("error", message, args);
    }
    fatal(message: string, ...args: unknown[]): void {
        this.#write("fatal", message, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

const settings = (over: Partial<CloudflareDdnsSettings> = {}): CloudflareDdnsSettings => ({
    enabled: true,
    apiToken: "tok",
    record: "bb.example.com",
    zone: "",
    proxied: false,
    intervalSeconds: 300,
    ...over
});

const OUTBOUND_BODY_CANARY =
    "PRIVATE_DDNS_BODY_PROSE /Users/private/token.pem https://user:password@example.test/?token=secret";

function rejectWhenAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
        const fail = (): void => {
            reject(Object.assign(new Error(OUTBOUND_BODY_CANARY), { name: "AbortError" }));
        };
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
    });
}

function stalledBody(signal: AbortSignal) {
    return {
        cancel: async (): Promise<void> => undefined,
        getReader: () => ({
            read: () => rejectWhenAborted(signal),
            cancel: async (): Promise<void> => undefined
        })
    };
}

function oneChunkBody(bytes: Uint8Array, onCancel: () => void) {
    let delivered = false;
    return {
        cancel: async (): Promise<void> => onCancel(),
        getReader: () => ({
            read: async () => {
                if (delivered) return { done: true };
                delivered = true;
                return { done: false, value: bytes };
            },
            cancel: async (): Promise<void> => onCancel()
        })
    };
}

function ipifyResponse(ip = "8.8.8.8") {
    const body = JSON.stringify({ ip });
    return {
        ok: true,
        status: 200,
        json: async () => ({ ip }),
        text: async () => body
    };
}

function traceResponse(ip = "8.8.8.8") {
    const body = `fl=1\nip=${ip}\nts=1\n`;
    return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => body
    };
}

const DDNS_PRIVATE_CANARIES = {
    domain: "token-password-private.ddns.example.test",
    zone: "PRIVATE_DDNS_ZONE.example.test",
    ip: "8.26.56.26",
    previousIp: "9.9.9.9",
    recordId: "PRIVATE_DDNS_RECORD_ID",
    zoneId: "PRIVATE_DDNS_ZONE_ID",
    token: "PRIVATE_DDNS_API_TOKEN_PASSWORD_CANARY",
    path: "/Users/private/cloudflare/PRIVATE_DDNS_PATH_CANARY.json",
    url: "https://private-user:private-password@ddns.test/private?token=PRIVATE_DDNS_QUERY",
    message: "PRIVATE_DDNS_ERROR_PROSE_amber_wolf"
} as const;

function privateSettings(): CloudflareDdnsSettings {
    return settings({
        apiToken: DDNS_PRIVATE_CANARIES.token,
        record: DDNS_PRIVATE_CANARIES.domain,
        zone: DDNS_PRIVATE_CANARIES.zone,
        intervalSeconds: 60
    });
}

function assertDdnsLogsSafe(logger: CapturingLogger): string {
    assert.ok(logger.calls.length > 0, "the fixture must exercise a retained CloudflareDdns log");
    for (const call of logger.calls) {
        assert.deepEqual(call.args, [], "every CloudflareDdns Logger call must receive exactly one reviewed string");
    }
    const reachedLogger = JSON.stringify(logger.calls);
    for (const canary of Object.values(DDNS_PRIVATE_CANARIES)) {
        assert.ok(!reachedLogger.includes(canary), `CloudflareDdns log leaked private canary: ${canary}`);
    }
    return logger.calls.map(call => `${call.level}:${call.message}`).join("\n");
}

async function waitForLog(logged: Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            logged,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(new Error("timed out waiting for CloudflareDdns log")), 1000);
            })
        ]);
    } finally {
        if (timeout) clearTimeout(timeout);
    }
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body)
    };
}

/** A fake Cloudflare API, trace, and ipify endpoint. `recordContent: null` => the record doesn't exist yet. */
function fakeCf(opts: {
    publicIp: string;
    recordContent: string | null;
    recordProxied?: unknown;
    omitRecordProxied?: boolean;
}) {
    const calls: { method: string; url: string; body?: any }[] = [];
    const res = (status: number, json: any) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => json,
        text: async () => (typeof json === "string" ? json : JSON.stringify(json))
    });
    const fetch: DdnsFetch = async (url, init = { redirect: "manual" }) => {
        const method = init.method ?? "GET";
        calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined });
        if (url.includes("cdn-cgi/trace")) return res(200, `fl=1\nip=${opts.publicIp}\nts=1\n`);
        if (url.includes("ipify")) return res(200, { ip: opts.publicIp });
        if (url.includes("/zones?name="))
            return res(200, { success: true, result: [{ id: "zone1", name: "example.com" }] });
        if (url.includes("/dns_records?")) {
            const result =
                opts.recordContent == null
                    ? []
                    : [
                          {
                              id: "rec1",
                              type: "A",
                              name: "bb.example.com",
                              content: opts.recordContent,
                              ...(opts.omitRecordProxied
                                  ? {}
                                  : { proxied: opts.recordProxied === undefined ? false : opts.recordProxied })
                          }
                      ];
            return res(200, { success: true, result });
        }
        if (url.match(/\/dns_records(\/rec1)?$/)) {
            const body = init.body ? JSON.parse(init.body) : {};
            return res(200, { success: true, result: { id: "rec1", ...body } });
        }
        return res(404, { success: false, errors: [{ message: "not found" }] });
    };
    return { fetch, calls };
}

test("syncOnce updates the A record once two consecutive syncs agree on the new IP", async () => {
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: "9.9.9.9" });
    const ddns = new CloudflareDdns(settings, { fetch });
    const first = await ddns.syncOnce();
    assert.deepEqual(first, {
        ok: true,
        changed: false,
        pending: true,
        ip: "8.8.8.8",
        record: "bb.example.com",
        message: "bb.example.com will point at 8.8.8.8 once the next sync confirms the address"
    });
    assert.equal(
        calls.some(c => c.method === "PUT" || c.method === "POST"),
        false,
        "the first sighting of a new address writes nothing"
    );
    const r = await ddns.syncOnce();
    assert.equal(r.ok, true);
    assert.equal(r.changed, true);
    assert.equal(r.pending, undefined);
    assert.equal(r.ip, "8.8.8.8");
    assert.equal(r.previous, "9.9.9.9");
    const put = calls.find(c => c.method === "PUT");
    assert.ok(put, "expected a PUT to update the record");
    assert.equal(put!.body.content, "8.8.8.8");
    assert.equal(put!.body.type, "A");
    assert.equal(put!.body.proxied, false);
});

test("syncOnce does not mutate when the existing IP and proxy mode both match", async () => {
    const { fetch, calls } = fakeCf({
        publicIp: "8.8.8.8",
        recordContent: "8.8.8.8",
        recordProxied: false
    });
    const ddns = new CloudflareDdns(() => settings({ proxied: false }), { fetch });
    const expected = {
        ok: true,
        changed: false,
        ip: "8.8.8.8",
        record: "bb.example.com",
        message: "bb.example.com already points at 8.8.8.8"
    };
    assert.deepEqual(await ddns.syncOnce(), expected, "the first sync after start-up is not a pending sighting");
    assert.deepEqual(await ddns.syncOnce(), expected, "a confirmed address that already matches changes nothing");
    assert.equal(
        calls.some(c => c.method === "PUT" || c.method === "POST"),
        false
    );
});

test("syncOnce reconciles a same-IP proxy-mode mismatch in both directions", async () => {
    for (const [recordProxied, desiredProxied] of [
        [false, true],
        [true, false]
    ] as const) {
        const { fetch, calls } = fakeCf({
            publicIp: "8.8.8.8",
            recordContent: "8.8.8.8",
            recordProxied
        });
        const r = await new CloudflareDdns(() => settings({ proxied: desiredProxied }), { fetch }).syncOnce();
        assert.deepEqual(r, {
            ok: true,
            changed: true,
            ip: "8.8.8.8",
            record: "bb.example.com",
            message: "bb.example.com already points at 8.8.8.8; Cloudflare proxy mode updated"
        });
        const mutations = calls.filter(c => c.method === "PUT" || c.method === "POST");
        assert.equal(mutations.length, 1);
        assert.equal(mutations[0]?.method, "PUT");
        assert.match(mutations[0]?.url ?? "", /\/dns_records\/rec1$/);
        assert.deepEqual(mutations[0]?.body, {
            type: "A",
            name: "bb.example.com",
            content: "8.8.8.8",
            proxied: desiredProxied,
            ttl: 1
        });
    }
});

test("syncOnce rejects missing or malformed provider proxy mode before mutation", async () => {
    for (const providerShape of [
        { label: "missing", omitRecordProxied: true },
        { label: "malformed", recordProxied: "false" }
    ]) {
        const { fetch, calls } = fakeCf({
            publicIp: "8.8.8.8",
            recordContent: "8.8.8.8",
            ...providerShape
        });
        const r = await new CloudflareDdns(settings, { fetch }).syncOnce();
        assert.deepEqual(
            r,
            {
                ok: false,
                changed: false,
                message: "Cloudflare DDNS request failed; operation=record_lookup; code=INVALID_RESPONSE"
            },
            providerShape.label
        );
        assert.equal(
            calls.some(c => c.method === "PUT" || c.method === "POST"),
            false,
            providerShape.label
        );
    }
});

test("syncOnce creates the record when it doesn't exist yet", async () => {
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: null });
    const ddns = new CloudflareDdns(settings, { fetch });
    assert.equal((await ddns.syncOnce()).pending, true, "a missing record also waits for the address to repeat");
    const r = await ddns.syncOnce();
    assert.equal(r.changed, true);
    const post = calls.find(c => c.method === "POST");
    assert.ok(post, "expected a POST to create the record");
    assert.equal(post!.body.content, "8.8.8.8");
    assert.equal(post!.body.name, "bb.example.com");
});

test("legacy enabled alias stays dashboard-only and the next manual sync rereads canonical state", async () => {
    let configInput: Record<string, unknown> = { cloudflare_ddns_enabled: true };
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: null });
    const service = new CloudflareDdns(
        () => {
            const config = parseConfig(configInput);
            return settings({ enabled: config.cloudflareDdnsEnabled });
        },
        { fetch }
    );

    const first = await service.syncOnce();
    assert.equal(first.changed, false);
    assert.equal(calls.length, 0, "alias-only input cannot cross the fake IP or DNS boundary");

    configInput = { cloudflareDdnsEnabled: true, cloudflare_ddns_enabled: undefined };

    const second = await service.syncOnce();
    assert.equal(second.pending, true, "the next admitted sync rereads canonical enablement and sees the address");
    const third = await service.syncOnce();
    assert.equal(third.changed, true);
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, 1, "the confirming sync writes exactly once");
    assert.equal(posts[0]?.body.name, "bb.example.com");
});

test("legacy record alias stays dashboard-only and the next manual sync rereads canonical state", async () => {
    const legacyRecord = "legacy-only.example.com";
    const canonicalRecord = "canonical-record.example.com";
    let configInput: Record<string, unknown> = { cloudflare_ddns_record: legacyRecord };
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: null });
    const service = new CloudflareDdns(
        () => {
            const config = parseConfig(configInput);
            return settings({ record: config.cloudflareDdnsRecord });
        },
        { fetch }
    );

    const aliasOnly = parseConfig(configInput) as Record<string, unknown>;
    assert.equal(aliasOnly.cloudflareDdnsRecord, "", "alias-only input keeps the canonical record empty");
    assert.equal(aliasOnly.cloudflare_ddns_record, legacyRecord, "the dashboard alias remains independently visible");

    const first = await service.syncOnce();
    assert.equal(first.changed, false);
    assert.equal(calls.length, 0, "alias-only input cannot cross the fake IP or DNS boundary");

    configInput = {
        cloudflareDdnsRecord: canonicalRecord,
        cloudflare_ddns_record: undefined
    };
    const canonical = parseConfig(configInput) as Record<string, unknown>;
    assert.equal(canonical.cloudflareDdnsRecord, canonicalRecord);
    assert.equal(Object.hasOwn(canonical, "cloudflare_ddns_record"), false, "the alias tombstone becomes absence");

    const second = await service.syncOnce();
    assert.equal(second.pending, true, "the next admitted sync sees the address but waits for it to repeat");
    const third = await service.syncOnce();
    assert.equal(third.changed, true);
    const mutations = calls.filter(call => call.method === "PUT" || call.method === "POST");
    assert.equal(mutations.length, 1, "the confirming sync performs exactly one fake DNS mutation");
    assert.equal(mutations[0]?.method, "POST");
    assert.equal(mutations[0]?.body.name, canonicalRecord, "the mutation uses only the canonical record");
});

test("legacy zone alias stays dashboard-only and an explicit next sync rereads canonical zone", async () => {
    const legacyZone = "legacy-only.example.test";
    const canonicalZone = "  Canonical-Zone.Example.TEST.  ";
    const store = new InMemoryConfigStore({
        cloudflare_ddns_zone: legacyZone,
        cloudflareDdnsIntervalSeconds: 60
    });
    const bus = new EventBus<ConfigEvents>();
    const publishedKeys: string[] = [];
    bus.on("config-changed", changes => publishedKeys.push(...changes.map(change => change.key)));
    const configService = new ConfigService(store, bus, new CapturingLogger());
    let syncEnabled = true;
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: null });
    const service = new CloudflareDdns(
        () => {
            const config = configService.get();
            return settings({
                enabled: syncEnabled,
                zone: config.cloudflareDdnsZone,
                intervalSeconds: config.cloudflareDdnsIntervalSeconds
            });
        },
        { fetch }
    );

    const aliasOnly = configService.get() as Record<string, unknown>;
    assert.equal(aliasOnly.cloudflareDdnsZone, "", "alias-only input keeps the canonical zone empty");
    assert.equal(aliasOnly.cloudflare_ddns_zone, legacyZone, "the dashboard alias remains independently visible");

    const sighting = await service.syncOnce();
    assert.equal(sighting.pending, true, "the first explicit sync only records the address");
    const first = await service.syncOnce();
    assert.equal(first.changed, true);
    let zoneLookups = calls.filter(call => call.url.includes("/zones?name="));
    assert.equal(zoneLookups.length, 2, "both explicit syncs reach only the injected fake boundary");
    assert.ok(
        zoneLookups.every(lookup => lookup.url.includes("/zones?name=example.com")),
        "runtime derives the canonical empty zone"
    );
    assert.equal(
        zoneLookups.some(lookup => lookup.url.includes(legacyZone)),
        false,
        "the persisted alias never becomes authoritative"
    );

    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<{
        callback: () => void;
        delay: number;
        handle: ReturnType<typeof setTimeout>;
    }> = [];
    const cleared: Array<Parameters<typeof clearTimeout>[0]> = [];

    try {
        globalThis.setTimeout = ((callback: () => void, delay?: number) => {
            const handle = { sequence: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
            scheduled.push({ callback, delay: delay ?? 0, handle });
            return handle;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (handle => {
            if (handle !== undefined) cleared.push(handle);
        }) as typeof clearTimeout;

        syncEnabled = false;
        service.start();
        await Promise.resolve();
        assert.equal(scheduled.length, 1, "the started service owns one normal follow-up timer");
        assert.equal(scheduled[0]?.delay, 60_000, "the active timer keeps its admitted cadence");
        const activeTimer = scheduled[0]?.handle;
        const callsBeforeSave = calls.length;

        const canonical = await configService.update({
            cloudflareDdnsZone: canonicalZone,
            cloudflare_ddns_zone: undefined
        });

        assert.equal(canonical.cloudflareDdnsZone, canonicalZone, "the real save preserves the exact canonical string");
        assert.equal(Object.hasOwn(canonical, "cloudflare_ddns_zone"), false, "the alias tombstone becomes absence");
        assert.ok(publishedKeys.includes("cloudflareDdnsZone"), "the canonical change reaches the config bus");
        assert.ok(publishedKeys.includes("cloudflare_ddns_zone"), "the alias deletion reaches the config bus");
        assert.equal(scheduled.length, 1, "the save creates no immediate DDNS tick or replacement timer");
        assert.equal(scheduled[0]?.handle, activeTimer, "the active timer remains owned unchanged");
        assert.deepEqual(cleared, [], "the save does not clear the active timer");
        assert.equal(calls.length, callsBeforeSave, "the save performs no IP or Cloudflare request");

        syncEnabled = true;
        const second = await service.syncOnce();
        assert.equal(second.changed, true);
        zoneLookups = calls.filter(call => call.url.includes("/zones?name="));
        assert.equal(zoneLookups.length, 3, "only the next explicit sync samples the new canonical zone");
        assert.ok(
            zoneLookups[2]?.url.includes("/zones?name=canonical-zone.example.test"),
            "runtime applies its established trim, trailing-dot, and case normalization on use"
        );
        assert.equal(
            JSON.stringify({ sighting, first, second, calls }).includes(legacyZone),
            false,
            "the alias never reaches output"
        );
    } finally {
        await service.stop();
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("legacy proxied alias stays dashboard-only and the next manual sync rereads canonical mode", async () => {
    let configInput: Record<string, unknown> = { cloudflare_ddns_proxied: true };
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: null });
    const service = new CloudflareDdns(
        () => {
            const config = parseConfig(configInput);
            return settings({ proxied: config.cloudflareDdnsProxied });
        },
        { fetch }
    );

    assert.equal((await service.syncOnce()).pending, true, "the first sync only records the address");
    const first = await service.syncOnce();
    assert.equal(first.changed, true);
    const firstPost = calls.find(call => call.method === "POST");
    assert.ok(firstPost, "alias-only input reaches only the fake DNS boundary");
    assert.equal(firstPost.body.proxied, false, "runtime keeps the canonical DNS-only default");

    configInput = { cloudflareDdnsProxied: true, cloudflare_ddns_proxied: undefined };

    const second = await service.syncOnce();
    assert.equal(second.changed, true);
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[1]?.body.proxied, true, "the next admitted sync rereads canonical proxy mode");
});

test("syncOnce derives the zone from the record name", async () => {
    const { fetch, calls } = fakeCf({ publicIp: "8.8.8.8", recordContent: "1.1.1.1" });
    await new CloudflareDdns(() => settings({ zone: "" }), { fetch }).syncOnce();
    assert.ok(
        calls.some(c => c.url.includes("/zones?name=example.com")),
        "should look up zone example.com"
    );
});

test("syncOnce skips cleanly when disabled or unconfigured", async () => {
    const { fetch } = fakeCf({ publicIp: "8.8.8.8", recordContent: "1.1.1.1" });
    assert.equal((await new CloudflareDdns(() => settings({ enabled: false }), { fetch }).syncOnce()).changed, false);
    const noTok = await new CloudflareDdns(() => settings({ apiToken: "" }), { fetch }).syncOnce();
    assert.equal(noTok.ok, false);
    assert.match(noTok.message, /token/i);
});

test("syncOnce safely classifies a Cloudflare API error without throwing", async () => {
    const fetch: DdnsFetch = async () => ({
        ok: false,
        status: 403,
        json: async () => ({ success: false, errors: [{ message: "Invalid API token" }] }),
        text: async () => ""
    });
    // getPublicIp needs to succeed first; route the trace lookup ok, zones 403.
    const f: DdnsFetch = async (url, init) => (url.includes("cdn-cgi/trace") ? traceResponse() : fetch(url, init));
    const r = await new CloudflareDdns(settings, { fetch: f }).syncOnce();
    assert.equal(r.ok, false);
    assert.equal(r.message, "Cloudflare DDNS request failed; operation=zone_lookup; status=403; code=HTTP_ERROR");
    assert.ok(!r.message.includes("Invalid API token"));
});

test("getPublicIp prefers the Cloudflare trace endpoint when both sources answer", async () => {
    const requested: string[] = [];
    const fetch: DdnsFetch = async url => {
        requested.push(url);
        if (url.includes("cdn-cgi/trace")) return traceResponse("1.0.0.1");
        return ipifyResponse("8.8.4.4");
    };
    const ip = await new CloudflareDdns(settings, { fetch }).getPublicIp();
    assert.equal(ip, "1.0.0.1", "the trace answer wins");
    assert.deepEqual(requested, ["https://1.1.1.1/cdn-cgi/trace"], "ipify is not consulted when the trace answers");
});

test("getPublicIp falls back to ipify when the trace endpoint fails", async () => {
    const traceFailures: Array<{ label: string; respond: () => Promise<Awaited<ReturnType<DdnsFetch>>> }> = [
        {
            label: "HTTP error",
            respond: async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "" })
        },
        {
            label: "transport error",
            respond: async () => {
                throw new Error(OUTBOUND_BODY_CANARY);
            }
        },
        {
            label: "body without an ip line",
            respond: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "fl=1\nts=1\n" })
        },
        { label: "private address", respond: async () => traceResponse("192.168.1.50") }
    ];
    for (const failure of traceFailures) {
        const requested: string[] = [];
        const fetch: DdnsFetch = async url => {
            requested.push(url);
            if (url.includes("cdn-cgi/trace")) return await failure.respond();
            return ipifyResponse("8.8.4.4");
        };
        assert.equal(await new CloudflareDdns(settings, { fetch }).getPublicIp(), "8.8.4.4", failure.label);
        assert.deepEqual(
            requested,
            ["https://1.1.1.1/cdn-cgi/trace", "https://api.ipify.org?format=json"],
            failure.label
        );
    }
});

test("getPublicIp rejects non-public and non-IPv4 addresses", async () => {
    const rejected = [
        "0.0.0.1",
        "10.1.2.3",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.10.20",
        "172.16.0.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.1.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "255.255.255.255",
        "2001:4860:4860::8888"
    ];

    for (const ip of rejected) {
        let cloudflareApiCalled = false;
        const fetch: DdnsFetch = async url => {
            if (url.includes("ipify")) return ipifyResponse(ip);
            if (url.includes("cdn-cgi/trace")) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({}),
                    text: async () => `fl=1\nip=${ip}\nts=1\n`
                };
            }
            cloudflareApiCalled = true;
            throw new Error("Cloudflare mutation must not run for a non-public address");
        };
        const result = await new CloudflareDdns(settings, { fetch }).syncOnce();
        assert.equal(result.ok, false, ip);
        assert.match(result.message, /operation=public_ip_lookup; code=INVALID_RESPONSE/, ip);
        assert.equal(cloudflareApiCalled, false, ip);
    }
});

test("getPublicIp throws when neither the trace endpoint nor the ipify fallback yields an IP", async () => {
    // trace body with no `ip=` line
    const traceWithoutIp = {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "fl=1\nts=1\nvisit_scheme=https\n"
    };
    const noUsableAnswer: DdnsFetch = async url => (url.includes("ipify") ? jsonResponse({}) : traceWithoutIp);
    await assert.rejects(
        new CloudflareDdns(settings, { fetch: noUsableAnswer }).getPublicIp(),
        /operation=public_ip_lookup; code=INVALID_RESPONSE/
    );

    const fallbackHttpError: DdnsFetch = async url =>
        url.includes("ipify") ? { ok: false, status: 500, json: async () => ({}), text: async () => "" } : traceWithoutIp;
    await assert.rejects(
        new CloudflareDdns(settings, { fetch: fallbackHttpError }).getPublicIp(),
        /operation=ipify_lookup; status=500; code=HTTP_ERROR/
    );
});

test("syncOnce surfaces ok:false when getPublicIp cannot determine the IP", async () => {
    const fetch: DdnsFetch = async url => {
        if (url.includes("ipify")) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
        return { ok: true, status: 200, json: async () => ({}), text: async () => "no ip here\n" };
    };
    const r = await new CloudflareDdns(settings, { fetch }).syncOnce();
    assert.equal(r.ok, false);
    assert.equal(r.changed, false);
    assert.equal(r.pending, undefined, "a failed lookup is not a pending sighting");
    assert.match(r.message, /operation=ipify_lookup; status=500; code=HTTP_ERROR/);
});

test("syncOnce surfaces ok:false when the zone is not found for this token", async () => {
    const fetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        // zone lookup succeeds at the HTTP level but returns no matching zone
        if (url.includes("/zones?name=")) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ success: true, result: [] }),
                text: async () => JSON.stringify({ success: true, result: [] })
            };
        }
        return {
            ok: false,
            status: 404,
            json: async () => ({ success: false, errors: [{ message: "not found" }] }),
            text: async () => ""
        };
    };
    const r = await new CloudflareDdns(settings, { fetch }).syncOnce();
    assert.equal(r.ok, false);
    assert.match(r.message, /operation=zone_lookup; code=ZONE_NOT_FOUND/);
});

test("syncOnce classifies Cloudflare JSON before DNS mutation authority", async () => {
    const privateCanary = "PRIVATE_DDNS_CLASSIFICATION_CANARY_d4a7";
    const validZone = { success: true, result: [{ id: "zone1", additive: true }], additive: true };
    const validLookup = { success: true, result: [], additive: true };
    const validMutation = {
        success: true,
        result: {
            id: "rec1",
            type: "A",
            name: "bb.example.com",
            content: "8.8.8.8",
            proxied: false,
            additive: true
        },
        additive: true
    };
    const scenarios = [
        {
            label: "missing success marker",
            zone: { result: [{ id: "zone1" }] },
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=zone_lookup; status=200; " + "code=INVALID_RESPONSE"
        },
        {
            label: "array envelope",
            zone: [{ success: true, result: [{ id: "zone1" }] }],
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=zone_lookup; status=200; " + "code=INVALID_RESPONSE"
        },
        {
            label: "string success marker",
            zone: { success: "true", result: [{ id: "zone1" }] },
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=zone_lookup; status=200; " + "code=INVALID_RESPONSE"
        },
        {
            label: "provider rejection retains only a safe code",
            zone: {
                success: false,
                errors: [{ code: 9109, message: privateCanary }],
                result: [{ id: "zone1" }]
            },
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected:
                "Cloudflare DDNS request failed; operation=zone_lookup; status=200; " +
                "code=API_REJECTED; provider_code=9109"
        },
        {
            label: "provider rejection ignores an unsafe code",
            zone: { success: false, errors: [{ code: Number.MAX_SAFE_INTEGER + 1, message: privateCanary }] },
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=zone_lookup; status=200; code=API_REJECTED"
        },
        {
            label: "zone result has a malformed id",
            zone: { success: true, result: [{ id: 7 }] },
            lookup: validLookup,
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=zone_lookup; code=INVALID_RESPONSE"
        },
        {
            label: "non-array record result",
            zone: validZone,
            lookup: { success: true, result: {} },
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=record_lookup; code=INVALID_RESPONSE"
        },
        {
            label: "record result has a mismatched name",
            zone: validZone,
            lookup: {
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: "other.example.com",
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            },
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=record_lookup; code=INVALID_RESPONSE"
        },
        {
            label: "record result has a malformed proxy flag",
            zone: validZone,
            lookup: {
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: "bb.example.com",
                        content: "10.0.0.1",
                        proxied: "false"
                    }
                ]
            },
            mutation: validMutation,
            expectedMutations: 0,
            expected: "Cloudflare DDNS request failed; operation=record_lookup; code=INVALID_RESPONSE"
        },
        {
            label: "mutation result missing applied fields",
            zone: validZone,
            lookup: validLookup,
            mutation: { success: true, result: { id: "rec1" } },
            expectedMutations: 1,
            expected: "Cloudflare DDNS write outcome is unknown because confirmation was not received"
        },
        {
            label: "mutation result reports a different address",
            zone: validZone,
            lookup: validLookup,
            mutation: {
                success: true,
                result: { ...validMutation.result, content: "1.1.1.1" }
            },
            expectedMutations: 1,
            expected: "Cloudflare DDNS write outcome is unknown because confirmation was not received"
        },
        {
            label: "update result reports a different record id",
            zone: validZone,
            lookup: {
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: "bb.example.com",
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            },
            mutation: {
                success: true,
                result: { ...validMutation.result, id: "other-record" }
            },
            expectedMutations: 1,
            expected: "Cloudflare DDNS write outcome is unknown because confirmation was not received"
        }
    ];

    for (const scenario of scenarios) {
        const response = (body: unknown) => ({
            ok: true,
            status: 200,
            json: async () => body,
            text: async () => JSON.stringify(body)
        });
        let mutationCalls = 0;
        const fetch: DdnsFetch = async url => {
            if (url.includes("cdn-cgi/trace")) return traceResponse();
            if (url.includes("/zones?name=")) return response(scenario.zone);
            if (url.includes("/dns_records?")) return response(scenario.lookup);
            mutationCalls++;
            return response(scenario.mutation);
        };
        const ddns = new CloudflareDdns(settings, { fetch });
        await ddns.syncOnce(); // the first sighting of the address; only the confirming sync may write
        const result = await ddns.syncOnce();
        assert.equal(result.ok, false, scenario.label);
        assert.equal(result.changed, false, scenario.label);
        assert.equal(result.message, scenario.expected, scenario.label);
        assert.equal(mutationCalls, scenario.expectedMutations, scenario.label);
        assert.equal(JSON.stringify(result).includes(privateCanary), false, scenario.label);
    }

    for (const ipifyBody of [[], { ip: 7 }, { ip: "192.168.1.20" }]) {
        const fetch: DdnsFetch = async url => {
            if (url.includes("ipify")) return jsonResponse(ipifyBody);
            return {
                ok: true,
                status: 200,
                text: async () => "fl=1\nts=1\n"
            };
        };
        await assert.rejects(
            new CloudflareDdns(settings, { fetch }).getPublicIp(),
            /operation=public_ip_lookup; code=INVALID_RESPONSE/,
            `ipify fallback body ${JSON.stringify(ipifyBody)} must not gain address authority`
        );
    }

    let happyMutationCalls = 0;
    const happyFetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) return jsonResponse(validZone);
        if (url.includes("/dns_records?")) {
            return jsonResponse({
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: "bb.example.com",
                        content: "10.0.0.1",
                        proxied: false,
                        additive: true
                    }
                ],
                additive: true
            });
        }
        happyMutationCalls++;
        return jsonResponse(validMutation);
    };
    const happyDdns = new CloudflareDdns(settings, { fetch: happyFetch });
    assert.equal((await happyDdns.syncOnce()).pending, true);
    const happy = await happyDdns.syncOnce();
    assert.equal(happy.ok, true);
    assert.equal(happy.changed, true);
    assert.equal(happyMutationCalls, 1);
});

/** Like `fakeCf`, but the address and the record can change between syncs, and writes update the record. */
function fakeCfLive(initial: { publicIp: string; recordContent: string | null }) {
    const state = { ...initial, lookupFails: false };
    const writes: string[] = [];
    const fetch: DdnsFetch = async (url, init = { redirect: "manual" }) => {
        if (url.includes("cdn-cgi/trace") || url.includes("ipify")) {
            if (state.lookupFails) return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
            return url.includes("ipify") ? ipifyResponse(state.publicIp) : traceResponse(state.publicIp);
        }
        if (url.includes("/zones?name=")) return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        if (url.includes("/dns_records?")) {
            const result =
                state.recordContent === null
                    ? []
                    : [{ id: "rec1", type: "A", name: "bb.example.com", content: state.recordContent, proxied: false }];
            return jsonResponse({ success: true, result });
        }
        const body = init.body ? (JSON.parse(init.body) as { content: string }) : { content: "" };
        writes.push(body.content);
        state.recordContent = body.content;
        return jsonResponse({ success: true, result: { id: "rec1", ...body } });
    };
    return { fetch, state, writes };
}

test("syncOnce applies a new address only when two consecutive syncs agree on it", async () => {
    const { fetch, state, writes } = fakeCfLive({ publicIp: "8.8.8.8", recordContent: "9.9.9.9" });
    const ddns = new CloudflareDdns(settings, { fetch });

    assert.equal(await ddns.getPublicIp(), "8.8.8.8");
    assert.equal(await ddns.getPublicIp(), "8.8.8.8");
    const first = await ddns.syncOnce();
    assert.equal(first.pending, true, "dashboard public-IP reads do not count as sightings");
    assert.deepEqual(writes, []);

    const second = await ddns.syncOnce();
    assert.equal(second.ok, true);
    assert.equal(second.changed, true);
    assert.equal(second.pending, undefined);
    assert.deepEqual(writes, ["8.8.8.8"]);
    assert.equal(state.recordContent, "8.8.8.8");

    assert.deepEqual(await ddns.syncOnce(), {
        ok: true,
        changed: false,
        ip: "8.8.8.8",
        record: "bb.example.com",
        message: "bb.example.com already points at 8.8.8.8"
    });
    assert.deepEqual(writes, ["8.8.8.8"]);
});

test("syncOnce never applies a flapping address", async () => {
    const { fetch, state, writes } = fakeCfLive({ publicIp: "8.8.8.8", recordContent: "8.8.8.8" });
    const ddns = new CloudflareDdns(settings, { fetch });

    for (const publicIp of ["1.0.0.1", "8.8.8.8", "1.0.0.1", "8.8.4.4", "1.0.0.1", "8.8.4.4"]) {
        state.publicIp = publicIp;
        const result = await ddns.syncOnce();
        assert.equal(result.ok, true, publicIp);
        assert.equal(result.changed, false, publicIp);
        assert.equal(result.pending === true, publicIp !== "8.8.8.8", publicIp);
    }
    assert.deepEqual(writes, [], "no single sighting changes the record");
    assert.equal(state.recordContent, "8.8.8.8");

    const settled = await ddns.syncOnce();
    assert.equal(settled.changed, true, "the address repeating on consecutive syncs applies it");
    assert.deepEqual(writes, ["8.8.4.4"]);
});

test("a failed lookup resets the pending address so the next sighting starts over", async () => {
    const { fetch, state, writes } = fakeCfLive({ publicIp: "8.8.8.8", recordContent: "9.9.9.9" });
    const ddns = new CloudflareDdns(settings, { fetch });

    assert.equal((await ddns.syncOnce()).pending, true);
    state.lookupFails = true;
    const failed = await ddns.syncOnce();
    assert.equal(failed.ok, false);
    assert.equal(failed.pending, undefined);
    assert.match(failed.message, /operation=ipify_lookup; status=503; code=HTTP_ERROR/);
    state.lookupFails = false;
    assert.equal((await ddns.syncOnce()).pending, true, "the sighting after a failure is a first sighting again");
    assert.deepEqual(writes, []);
    assert.equal((await ddns.syncOnce()).changed, true);
    assert.deepEqual(writes, ["8.8.8.8"]);
});

test("a pending tick reports a healthy unchanged outcome and logs only a fixed line", async () => {
    const { fetch } = fakeCf({ publicIp: DDNS_PRIVATE_CANARIES.ip, recordContent: DDNS_PRIVATE_CANARIES.previousIp });
    let resolveLogged!: () => void;
    const logged = new Promise<void>(resolve => (resolveLogged = resolve));
    const logger = new CapturingLogger(call => {
        if (call.level === "info") resolveLogged();
    });
    const ddns = new CloudflareDdns(settings, { fetch, logger });

    try {
        ddns.start();
        await waitForLog(logged);
        assert.deepEqual(ddns.health(), {
            ok: true,
            detail: "Cloudflare DDNS is confirming a new public address",
            classification: { state: "healthy", requirement: "required" }
        });
    } finally {
        await ddns.stop();
    }

    assert.equal(assertDdnsLogsSafe(logger), "info:cloudflare ddns sync completed; outcome=pending-confirmation");
});

test("runtime interval normalization stays finite and inside Node's timer boundary", () => {
    assert.equal(normalizeCloudflareDdnsIntervalSeconds(Number.NaN), CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS);
    assert.equal(
        normalizeCloudflareDdnsIntervalSeconds(Number.POSITIVE_INFINITY),
        CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
    );
    assert.equal(normalizeCloudflareDdnsIntervalSeconds(-1), CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS);
    assert.equal(normalizeCloudflareDdnsIntervalSeconds(60.9), CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS);
    assert.equal(normalizeCloudflareDdnsIntervalSeconds(Number.MAX_VALUE), CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS);
    assert.ok(CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS * 1000 <= 2_147_483_647);
});

test("start clamps a huge runtime interval before passing it to setTimeout", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduledDelays: number[] = [];
    const fakeTimer = {} as ReturnType<typeof setTimeout>;

    try {
        globalThis.setTimeout = ((_callback: () => void, delay?: number) => {
            if (delay !== undefined) scheduledDelays.push(delay);
            return fakeTimer;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (() => undefined) as typeof clearTimeout;

        const ddns = new CloudflareDdns(() => settings({ enabled: false, intervalSeconds: Number.MAX_VALUE }), {
            fetch: async () => {
                throw new Error("disabled DDNS must not fetch");
            }
        });
        ddns.start();
        await ddns.stop();

        assert.ok(
            scheduledDelays.includes(CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS * 1000),
            "the scheduling timer receives the clamped interval even though stop also owns a drain timer"
        );
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("a persisted enabled save leaves the running DDNS timer and fetch boundary untouched", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<{
        callback: () => void;
        delay: number;
        handle: ReturnType<typeof setTimeout>;
    }> = [];
    const cleared: Array<Parameters<typeof clearTimeout>[0]> = [];
    const publishedKeys: string[] = [];
    let fetchCalls = 0;

    try {
        globalThis.setTimeout = ((callback: () => void, delay?: number) => {
            const handle = { sequence: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
            scheduled.push({ callback, delay: delay ?? 0, handle });
            return handle;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (handle => {
            if (handle !== undefined) cleared.push(handle);
        }) as typeof clearTimeout;

        const store = new InMemoryConfigStore({
            cloudflareDdnsEnabled: false,
            cloudflare_ddns_enabled: true,
            cloudflareDdnsIntervalSeconds: 60
        });
        const bus = new EventBus<ConfigEvents>();
        bus.on("config-changed", changes => publishedKeys.push(...changes.map(change => change.key)));
        const configService = new ConfigService(store, bus, new CapturingLogger());
        const ddns = new CloudflareDdns(
            () => {
                const config = configService.get();
                return settings({
                    enabled: config.cloudflareDdnsEnabled,
                    intervalSeconds: config.cloudflareDdnsIntervalSeconds
                });
            },
            {
                fetch: async () => {
                    fetchCalls += 1;
                    throw new Error("disabled DDNS enabled-save test must not fetch");
                }
            }
        );
        ddns.start();
        await Promise.resolve();

        assert.equal(scheduled.length, 1, "start owns exactly one normal follow-up timer");
        assert.equal(scheduled[0]?.delay, 60_000, "the running timer retains its admitted cadence");
        const activeTimer = scheduled[0]?.handle;

        const committed = await configService.update({
            cloudflareDdnsEnabled: true,
            cloudflare_ddns_enabled: undefined
        });

        assert.equal(committed.cloudflareDdnsEnabled, true, "the real config save commits canonical enablement");
        assert.equal(Object.hasOwn(committed, "cloudflare_ddns_enabled"), false, "the save retires the alias");
        assert.ok(publishedKeys.includes("cloudflareDdnsEnabled"), "the canonical change reaches the config bus");
        assert.ok(publishedKeys.includes("cloudflare_ddns_enabled"), "the alias deletion reaches the config bus");
        assert.equal(scheduled.length, 1, "the save creates no immediate DDNS tick or replacement timer");
        assert.equal(scheduled[0]?.handle, activeTimer, "the active timer remains owned unchanged");
        assert.deepEqual(cleared, [], "the save does not clear the active timer");
        assert.equal(fetchCalls, 0, "the save performs no IP or Cloudflare request");

        await ddns.stop();
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("a persisted record save leaves the running DDNS timer and fetch boundary untouched", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<{
        callback: () => void;
        delay: number;
        handle: ReturnType<typeof setTimeout>;
    }> = [];
    const cleared: Array<Parameters<typeof clearTimeout>[0]> = [];
    const publishedKeys: string[] = [];
    let fetchCalls = 0;

    try {
        globalThis.setTimeout = ((callback: () => void, delay?: number) => {
            const handle = { sequence: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
            scheduled.push({ callback, delay: delay ?? 0, handle });
            return handle;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (handle => {
            if (handle !== undefined) cleared.push(handle);
        }) as typeof clearTimeout;

        const store = new InMemoryConfigStore({
            cloudflareDdnsEnabled: false,
            cloudflareDdnsRecord: "old-runtime.example.com",
            cloudflare_ddns_record: "old-dashboard.example.com",
            cloudflareDdnsIntervalSeconds: 60
        });
        const bus = new EventBus<ConfigEvents>();
        bus.on("config-changed", changes => publishedKeys.push(...changes.map(change => change.key)));
        const configService = new ConfigService(store, bus, new CapturingLogger());
        const ddns = new CloudflareDdns(
            () => {
                const config = configService.get();
                return settings({
                    enabled: config.cloudflareDdnsEnabled,
                    record: config.cloudflareDdnsRecord,
                    intervalSeconds: config.cloudflareDdnsIntervalSeconds
                });
            },
            {
                fetch: async () => {
                    fetchCalls += 1;
                    throw new Error("disabled DDNS record-save test must not fetch");
                }
            }
        );
        ddns.start();
        await Promise.resolve();

        assert.equal(scheduled.length, 1, "start owns exactly one normal follow-up timer");
        assert.equal(scheduled[0]?.delay, 60_000, "the running timer retains its admitted cadence");
        const activeTimer = scheduled[0]?.handle;

        const record = "new-runtime.example.com";
        const committed = await configService.update({
            cloudflareDdnsRecord: record,
            cloudflare_ddns_record: undefined
        });

        assert.equal(committed.cloudflareDdnsRecord, record, "the real config save commits the canonical record");
        assert.equal(Object.hasOwn(committed, "cloudflare_ddns_record"), false, "the save retires the alias");
        assert.ok(publishedKeys.includes("cloudflareDdnsRecord"), "the canonical change reaches the config bus");
        assert.ok(publishedKeys.includes("cloudflare_ddns_record"), "the alias deletion reaches the config bus");
        assert.equal(scheduled.length, 1, "the save creates no immediate DDNS tick or replacement timer");
        assert.equal(scheduled[0]?.handle, activeTimer, "the active timer remains owned unchanged");
        assert.deepEqual(cleared, [], "the save does not clear the active timer");
        assert.equal(fetchCalls, 0, "the save performs no IP or Cloudflare request");

        await ddns.stop();
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("a persisted proxied save leaves the running DDNS timer and fetch boundary untouched", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<{
        callback: () => void;
        delay: number;
        handle: ReturnType<typeof setTimeout>;
    }> = [];
    const cleared: Array<Parameters<typeof clearTimeout>[0]> = [];
    const publishedKeys: string[] = [];
    let fetchCalls = 0;

    try {
        globalThis.setTimeout = ((callback: () => void, delay?: number) => {
            const handle = { sequence: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
            scheduled.push({ callback, delay: delay ?? 0, handle });
            return handle;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (handle => {
            if (handle !== undefined) cleared.push(handle);
        }) as typeof clearTimeout;

        const store = new InMemoryConfigStore({
            cloudflareDdnsEnabled: false,
            cloudflareDdnsIntervalSeconds: 60,
            cloudflare_ddns_proxied: true
        });
        const bus = new EventBus<ConfigEvents>();
        bus.on("config-changed", changes => publishedKeys.push(...changes.map(change => change.key)));
        const configService = new ConfigService(store, bus, new CapturingLogger());
        const ddns = new CloudflareDdns(
            () => {
                const config = configService.get();
                return settings({
                    enabled: config.cloudflareDdnsEnabled,
                    proxied: config.cloudflareDdnsProxied,
                    intervalSeconds: config.cloudflareDdnsIntervalSeconds
                });
            },
            {
                fetch: async () => {
                    fetchCalls += 1;
                    throw new Error("disabled DDNS proxied-save test must not fetch");
                }
            }
        );
        ddns.start();
        await Promise.resolve();

        assert.equal(scheduled.length, 1, "start owns exactly one normal follow-up timer");
        assert.equal(scheduled[0]?.delay, 60_000, "the running timer retains its admitted cadence");
        const activeTimer = scheduled[0]?.handle;

        const committed = await configService.update({
            cloudflareDdnsProxied: true,
            cloudflare_ddns_proxied: undefined
        });

        assert.equal(committed.cloudflareDdnsProxied, true, "the real config save commits canonical proxy mode");
        assert.equal(Object.hasOwn(committed, "cloudflare_ddns_proxied"), false, "the save retires the alias");
        assert.ok(publishedKeys.includes("cloudflareDdnsProxied"), "the canonical change reaches the config bus");
        assert.ok(publishedKeys.includes("cloudflare_ddns_proxied"), "the alias deletion reaches the config bus");
        assert.equal(scheduled.length, 1, "the save creates no immediate DDNS tick or replacement timer");
        assert.equal(scheduled[0]?.handle, activeTimer, "the active timer remains owned unchanged");
        assert.deepEqual(cleared, [], "the save does not clear the active timer");
        assert.equal(fetchCalls, 0, "the save performs no IP or Cloudflare request");

        await ddns.stop();
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("a cadence change leaves the active timer alone and the next tick rereads settings without fetching", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<{
        callback: () => void;
        delay: number;
        handle: ReturnType<typeof setTimeout>;
    }> = [];
    const cleared: Array<Parameters<typeof clearTimeout>[0]> = [];
    let intervalSeconds = 60;
    let fetchCalls = 0;

    try {
        globalThis.setTimeout = ((callback: () => void, delay?: number) => {
            const handle = { sequence: scheduled.length } as unknown as ReturnType<typeof setTimeout>;
            scheduled.push({ callback, delay: delay ?? 0, handle });
            return handle;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (handle => {
            if (handle !== undefined) cleared.push(handle);
        }) as typeof clearTimeout;

        const ddns = new CloudflareDdns(() => settings({ enabled: false, intervalSeconds }), {
            fetch: async () => {
                fetchCalls += 1;
                throw new Error("disabled DDNS cadence test must not fetch");
            }
        });
        ddns.start();

        assert.equal(scheduled.length, 1, "start owns exactly one normal follow-up timer");
        assert.equal(scheduled[0]?.delay, 60_000, "the active timer captures its admitted cadence");
        const activeTimer = scheduled[0]!;

        intervalSeconds = 120;
        assert.equal(scheduled.length, 1, "changing settings does not create an immediate tick");
        assert.deepEqual(cleared, [], "changing settings does not reset the active timer");
        assert.equal(fetchCalls, 0, "disabled DDNS performs no network work");

        activeTimer.callback();
        await Promise.resolve();
        assert.equal(scheduled.length, 2, "the admitted timer launches exactly one next tick");
        assert.equal(scheduled[1]?.delay, 120_000, "the next tick rereads the current canonical cadence");
        assert.equal(fetchCalls, 0, "the fake-only cadence transition still performs no fetch");

        await ddns.stop();
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    }
});

test("CloudflareDdns stop aborts a lifecycle fetch and restart uses a fresh signal", async () => {
    const success = fakeCf({ publicIp: "8.8.8.8", recordContent: "9.9.9.9" });
    const requestSignals: AbortSignal[] = [];
    let stallFirstRun = true;
    let resolveFirstFetch!: () => void;
    const firstFetch = new Promise<void>(resolve => (resolveFirstFetch = resolve));
    let resolveCompleted!: () => void;
    const completed = new Promise<void>(resolve => (resolveCompleted = resolve));
    const logger = new CapturingLogger(call => {
        if (call.level === "info") resolveCompleted();
    });
    const fetch: DdnsFetch = async (url, init) => {
        assert.ok(init?.signal);
        requestSignals.push(init.signal);
        if (stallFirstRun) {
            resolveFirstFetch();
            return rejectWhenAborted(init.signal);
        }
        return success.fetch(url, init);
    };
    const ddns = new CloudflareDdns(settings, { fetch, logger, shutdownTimeoutMs: 100 });

    ddns.start();
    await completesWithin(firstFetch, 1_000, "initial DDNS fetch did not start");
    const firstSignal = requestSignals[0]!;
    const firstStop = ddns.stop();
    assert.equal(ddns.stop(), firstStop, "concurrent stop calls share the same drain");
    await completesWithin(firstStop, 250, "DDNS fetch shutdown did not drain");
    assert.equal(firstSignal.aborted, true);
    assert.equal(success.calls.length, 0, "the cancelled lifecycle run reaches no later provider step");

    stallFirstRun = false;
    ddns.start();
    await completesWithin(completed, 1_000, "restarted DDNS run did not complete");
    const restartSignals = requestSignals.filter(signal => signal !== firstSignal);
    assert.ok(restartSignals.length > 0);
    assert.ok(
        restartSignals.every(signal => !signal.aborted),
        "restart owns a fresh controller"
    );
    await ddns.stop();

    const callsAfterStop = success.calls.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(success.calls.length, callsAfterStop, "stop leaves no scheduled follow-up tick");
});

test("CloudflareDdns stop cancels a stalled response body", async () => {
    let requestSignal: AbortSignal | undefined;
    let fetchCalls = 0;
    let resolveBodyRead!: () => void;
    const bodyRead = new Promise<void>(resolve => (resolveBodyRead = resolve));
    const fetch: DdnsFetch = async (_url, init) => {
        fetchCalls += 1;
        requestSignal = init?.signal;
        assert.ok(requestSignal);
        return {
            ok: true,
            status: 200,
            body: {
                cancel: async () => undefined,
                getReader: () => ({
                    read: () => {
                        resolveBodyRead();
                        return rejectWhenAborted(requestSignal!);
                    },
                    cancel: async () => undefined
                })
            },
            json: async () => {
                throw new Error("unbounded json() must not be used");
            },
            text: async () => {
                throw new Error("unbounded text() must not be used while a body exists");
            }
        };
    };
    const ddns = new CloudflareDdns(settings, { fetch, shutdownTimeoutMs: 100 });

    ddns.start();
    await completesWithin(bodyRead, 1_000, "DDNS body read did not start");
    await completesWithin(ddns.stop(), 250, "DDNS body shutdown did not drain");

    assert.equal(requestSignal?.aborted, true);
    assert.equal(fetchCalls, 1, "the aborted trace body cannot fall through to the ipify fallback");
});

test("CloudflareDdns stop has a finite budget when an injected fetch ignores AbortSignal", async () => {
    let requestSignal: AbortSignal | undefined;
    let resolveStarted!: () => void;
    const started = new Promise<void>(resolve => (resolveStarted = resolve));
    const logger = new CapturingLogger();
    const fetch: DdnsFetch = async (_url, init) => {
        requestSignal = init?.signal;
        resolveStarted();
        return await new Promise<never>(() => undefined);
    };
    const ddns = new CloudflareDdns(privateSettings, {
        fetch,
        logger,
        shutdownTimeoutMs: 20
    });

    ddns.start();
    await completesWithin(started, 1_000, "DDNS ignored-abort fetch did not start");
    const firstStop = ddns.stop();
    assert.equal(ddns.stop(), firstStop);
    await assert.rejects(
        completesWithin(firstStop, 250, "DDNS stop exceeded its explicit shutdown budget"),
        error => error instanceof Error && error.message === "Cloudflare DDNS shutdown did not complete"
    );

    assert.equal(requestSignal?.aborted, true);
    const lines = assertDdnsLogsSafe(logger);
    assert.match(lines, /cloudflare ddns shutdown drain incomplete; outcome=timed-out; timeoutMs=20/);
});

test("CloudflareDdns stop during record lookup starts no post-stop DNS mutation", async () => {
    const calls: { method: string; url: string }[] = [];
    let resolveLookup!: () => void;
    const lookupStarted = new Promise<void>(resolve => (resolveLookup = resolve));
    let lookupSignal: AbortSignal | undefined;
    const response = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body)
    });
    const fetch: DdnsFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url });
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) {
            return response({ success: true, result: [{ id: "zone1" }] });
        }
        if (url.includes("/dns_records?")) {
            lookupSignal = init?.signal;
            assert.ok(lookupSignal);
            resolveLookup();
            return rejectWhenAborted(lookupSignal);
        }
        return response({
            success: true,
            result: {
                id: "rec1",
                type: "A",
                name: "bb.example.com",
                content: "8.8.8.8",
                proxied: false
            }
        });
    };
    const ddns = new CloudflareDdns(settings, { fetch, shutdownTimeoutMs: 100 });

    ddns.start();
    await completesWithin(lookupStarted, 1_000, "DDNS record lookup did not start");
    await completesWithin(ddns.stop(), 250, "DDNS record lookup shutdown did not drain");

    assert.equal(lookupSignal?.aborted, true);
    assert.equal(
        calls.some(call => call.method === "PUT" || call.method === "POST"),
        false,
        "a cancelled lookup cannot proceed to a DNS write"
    );
});

test("CloudflareDdns stop owns public lookups, denies post-stop I/O, and restart opens a fresh generation", async () => {
    let requestSignal: AbortSignal | undefined;
    let releaseFirstFetch!: () => void;
    const firstFetchStarted = deferred<void>();
    let stallFirstFetch = true;
    let fetchCalls = 0;
    const fetch: DdnsFetch = async (url, init) => {
        fetchCalls += 1;
        assert.ok(init?.signal);
        if (stallFirstFetch) {
            stallFirstFetch = false;
            requestSignal = init.signal;
            firstFetchStarted.resolve(undefined);
            return await new Promise((_, reject) => {
                releaseFirstFetch = () =>
                    reject(
                        Object.assign(new Error(OUTBOUND_BODY_CANARY), {
                            name: "AbortError"
                        })
                    );
            });
        }
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("api.ipify.org")) return ipifyResponse();
        throw new Error("a public-IP lookup must not call the Cloudflare API");
    };
    const ddns = new CloudflareDdns(() => settings({ enabled: false }), {
        fetch,
        shutdownTimeoutMs: 100
    });

    const lookup = ddns.getPublicIp();
    await completesWithin(firstFetchStarted.promise, 1_000, "manual public-IP lookup did not start");
    const stopping = ddns.stop();
    assert.equal(ddns.stop(), stopping, "concurrent stops share the admitted-work drain");
    await new Promise(resolve => setImmediate(resolve));
    const wasAborted = requestSignal?.aborted;
    releaseFirstFetch();
    await Promise.allSettled([lookup]);
    await completesWithin(stopping, 250, "manual public-IP lookup did not drain on stop");

    assert.equal(wasAborted, true, "stop aborts an admitted public getPublicIp call");
    const callsAfterStop = fetchCalls;
    await assert.rejects(
        ddns.getPublicIp(),
        error =>
            error instanceof Error &&
            error.message === "Cloudflare DDNS request failed; operation=public_ip_lookup; code=UNAVAILABLE"
    );
    assert.deepEqual(await ddns.syncOnce(), {
        ok: false,
        changed: false,
        message: "Cloudflare DDNS is unavailable while the service is stopped"
    });
    assert.equal(fetchCalls, callsAfterStop, "closed admission performs zero outbound fetches");

    ddns.start();
    assert.equal(await ddns.getPublicIp(), "8.8.8.8", "restart admits work on a fresh generation");
    await ddns.stop();
});

test("CloudflareDdns restart is isolated from a timed-out old generation and its late cleanup", async () => {
    const oldFetchStarted = deferred<void>();
    const oldReply = deferred<ReturnType<typeof traceResponse>>();
    const requestSignals: AbortSignal[] = [];
    let fetchCalls = 0;
    const fetch: DdnsFetch = async (url, init) => {
        fetchCalls += 1;
        assert.ok(url.includes("cdn-cgi/trace"), "the trace endpoint is the primary lookup");
        assert.ok(init?.signal);
        requestSignals.push(init.signal);
        if (fetchCalls === 1) {
            oldFetchStarted.resolve(undefined);
            return await oldReply.promise;
        }
        return traceResponse("8.8.4.4");
    };
    const ddns = new CloudflareDdns(() => settings({ enabled: false }), {
        fetch,
        shutdownTimeoutMs: 5
    });

    const oldLookup = ddns.getPublicIp();
    await completesWithin(oldFetchStarted.promise, 1_000, "old-generation lookup did not start");
    await assert.rejects(
        completesWithin(ddns.stop(), 250, "old-generation stop did not keep its finite budget"),
        error => error instanceof Error && error.message === "Cloudflare DDNS shutdown did not complete"
    );
    assert.equal(requestSignals[0]?.aborted, true);

    ddns.start();
    assert.equal(await ddns.getPublicIp(), "8.8.4.4");
    assert.equal(requestSignals[1]?.aborted, false, "restart owns a non-aborted request signal");

    oldReply.resolve(traceResponse());
    await assert.rejects(oldLookup, /operation=public_ip_lookup; code=CANCELLED/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(
        await ddns.getPublicIp(),
        "8.8.4.4",
        "late cleanup from the old generation leaves fresh admission open"
    );
    await ddns.stop();
});

test("CloudflareDdns stop aborts an active manual sync and cancels its queued successor", async () => {
    const firstFetchStarted = deferred<void>();
    let releaseFirstFetch!: () => void;
    let firstSignal: AbortSignal | undefined;
    let firstTrace = true;
    const requests: { method: string; url: string }[] = [];
    const fetch: DdnsFetch = async (url, init) => {
        requests.push({ method: init?.method ?? "GET", url });
        if (url.includes("cdn-cgi/trace") && firstTrace) {
            firstTrace = false;
            firstSignal = init?.signal;
            assert.ok(firstSignal);
            firstFetchStarted.resolve(undefined);
            return await new Promise((_, reject) => {
                releaseFirstFetch = () =>
                    reject(
                        Object.assign(new Error(OUTBOUND_BODY_CANARY), {
                            name: "AbortError"
                        })
                    );
            });
        }
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("api.ipify.org")) return ipifyResponse();
        if (url.includes("/zones?name=")) {
            return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        }
        if (url.includes("/dns_records?")) {
            return jsonResponse({
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: "bb.example.com",
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            });
        }
        const body = init?.body ? JSON.parse(init.body) : {};
        return jsonResponse({ success: true, result: { id: "rec1", ...body } });
    };
    const ddns = new CloudflareDdns(settings, { fetch, shutdownTimeoutMs: 100 });

    const first = ddns.syncOnce();
    await completesWithin(firstFetchStarted.promise, 1_000, "first manual sync did not start");
    const second = ddns.syncOnce();
    await new Promise(resolve => setImmediate(resolve));
    const serializedBeforeStop = requests.length === 1;
    const stopping = ddns.stop();
    await new Promise(resolve => setImmediate(resolve));
    const wasAborted = firstSignal?.aborted;
    const secondResult = await completesWithin(
        second,
        100,
        "queued sync remained blocked behind an abort-ignoring predecessor"
    );
    releaseFirstFetch();
    const firstResult = await first;
    await completesWithin(stopping, 250, "manual sync queue did not drain on stop");

    assert.equal(serializedBeforeStop, true, "mutating syncs enter one FIFO");
    assert.equal(wasAborted, true, "stop aborts the active manual sync");
    assert.equal(firstResult.ok, false);
    assert.equal(secondResult.ok, false);
    assert.equal(
        requests.some(request => request.method === "PUT" || request.method === "POST"),
        false,
        "neither the active nor queued sync mutates after admission closes"
    );
});

test("CloudflareDdns serializes old and new settings so the final saved intent wins", async () => {
    const oldSettings = settings({ apiToken: "old-token", zone: "example.com" });
    const newSettings = settings({
        apiToken: "new-token",
        record: "new.example.com",
        zone: "example.com",
        proxied: true
    });
    let current = oldSettings;
    const oldLookupStarted = deferred<void>();
    const releaseOldLookup = deferred<void>();
    const requests: Array<{
        method: string;
        url: string;
        authorization?: string;
        body?: Record<string, unknown>;
    }> = [];
    const fetch: DdnsFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        const authorization = init?.headers?.Authorization;
        const body = init?.body ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, authorization, body });
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) {
            return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        }
        if (url.includes("/dns_records?")) {
            const name = new URL(url).searchParams.get("name") ?? "";
            if (name === oldSettings.record) {
                oldLookupStarted.resolve(undefined);
                await releaseOldLookup.promise;
            }
            return jsonResponse({
                success: true,
                result: [
                    {
                        id: name === oldSettings.record ? "rec-old" : "rec-new",
                        type: "A",
                        name,
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            });
        }
        const recordId = url.split("/").at(-1) ?? "";
        return jsonResponse({ success: true, result: { id: recordId, ...body } });
    };
    const ddns = new CloudflareDdns(() => current, { fetch });

    const oldSync = ddns.syncOnce();
    await completesWithin(oldLookupStarted.promise, 1_000, "old-settings lookup did not start");
    current = newSettings;
    const newSync = ddns.syncOnce();
    await new Promise(resolve => setImmediate(resolve));
    const newStartedEarly = requests.some(request => request.authorization === "Bearer new-token");
    releaseOldLookup.resolve(undefined);
    const [oldResult, newResult] = await Promise.all([oldSync, newSync]);

    assert.equal(newStartedEarly, false, "the newer sync waits for the older admitted sync");
    assert.deepEqual(oldResult, {
        ok: false,
        changed: false,
        message: "Cloudflare DDNS settings changed during sync; retry with the current settings"
    });
    assert.equal(newResult.ok, true);
    assert.equal(newResult.changed, true);
    const mutations = requests.filter(request => request.method === "PUT" || request.method === "POST");
    assert.equal(mutations.length, 1, "only the current saved intent reaches a write");
    assert.equal(mutations[0]?.authorization, "Bearer new-token");
    assert.deepEqual(mutations[0]?.body, {
        type: "A",
        name: "new.example.com",
        content: "8.8.8.8",
        proxied: true,
        ttl: 1
    });
});

test("CloudflareDdns fences every material setting change but ignores interval-only and canonical spelling changes", async () => {
    const base = settings({ apiToken: "old-token", zone: "example.com", intervalSeconds: 300 });
    const materialCases: Array<{ label: string; next: CloudflareDdnsSettings; canary?: string }> = [
        { label: "enabled", next: { ...base, enabled: false } },
        {
            label: "api token",
            next: { ...base, apiToken: "NEW_TOKEN_PRIVATE_CANARY" },
            canary: "NEW_TOKEN_PRIVATE_CANARY"
        },
        { label: "record", next: { ...base, record: "private-new.example.com" }, canary: "private-new.example.com" },
        {
            label: "effective zone",
            next: { ...base, zone: "private-zone.example.com" },
            canary: "private-zone.example.com"
        },
        { label: "proxied", next: { ...base, proxied: true } }
    ];

    for (const scenario of materialCases) {
        let current = base;
        let mutationCount = 0;
        const fetch: DdnsFetch = async (url, init) => {
            if (url.includes("cdn-cgi/trace")) return traceResponse();
            if (url.includes("/zones?name=")) {
                return jsonResponse({ success: true, result: [{ id: "zone1" }] });
            }
            if (url.includes("/dns_records?")) {
                current = scenario.next;
                return jsonResponse({
                    success: true,
                    result: [
                        {
                            id: "rec1",
                            type: "A",
                            name: base.record,
                            content: "9.9.9.9",
                            proxied: false
                        }
                    ]
                });
            }
            mutationCount += 1;
            const body = init?.body ? JSON.parse(init.body) : {};
            return jsonResponse({ success: true, result: { id: "rec1", ...body } });
        };
        const result = await new CloudflareDdns(() => current, { fetch }).syncOnce();
        assert.deepEqual(
            result,
            {
                ok: false,
                changed: false,
                message: "Cloudflare DDNS settings changed during sync; retry with the current settings"
            },
            scenario.label
        );
        assert.equal(mutationCount, 0, scenario.label);
        if (scenario.canary) assert.equal(JSON.stringify(result).includes(scenario.canary), false, scenario.label);
    }

    const nonMaterialCases: Array<{ label: string; next: CloudflareDdnsSettings }> = [
        { label: "interval only", next: { ...base, intervalSeconds: 301 } },
        {
            label: "canonical DNS spelling and equivalent derived zone",
            next: { ...base, record: " BB.EXAMPLE.COM. ", zone: "" }
        }
    ];
    for (const scenario of nonMaterialCases) {
        let current = base;
        let mutationCount = 0;
        const fetch: DdnsFetch = async (url, init) => {
            if (url.includes("cdn-cgi/trace")) return traceResponse();
            if (url.includes("/zones?name=")) {
                return jsonResponse({ success: true, result: [{ id: "zone1" }] });
            }
            if (url.includes("/dns_records?")) {
                current = scenario.next;
                return jsonResponse({
                    success: true,
                    result: [
                        {
                            id: "rec1",
                            type: "A",
                            name: base.record,
                            content: "9.9.9.9",
                            proxied: false
                        }
                    ]
                });
            }
            mutationCount += 1;
            const body = init?.body ? JSON.parse(init.body) : {};
            return jsonResponse({ success: true, result: { id: "rec1", ...body } });
        };
        const ddns = new CloudflareDdns(() => current, { fetch });
        assert.equal((await ddns.syncOnce()).pending, true, `${scenario.label}: the first sighting writes nothing`);
        const result = await ddns.syncOnce();
        assert.equal(result.ok, true, scenario.label);
        assert.equal(result.changed, true, scenario.label);
        assert.equal(mutationCount, 1, scenario.label);
    }

    let noChangeCurrent = base;
    const noChangeFetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) {
            return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        }
        noChangeCurrent = { ...base, apiToken: "NO_CHANGE_NEW_TOKEN_CANARY" };
        return jsonResponse({
            success: true,
            result: [
                {
                    id: "rec1",
                    type: "A",
                    name: base.record,
                    content: "8.8.8.8",
                    proxied: false
                }
            ]
        });
    };
    const noChangeResult = await new CloudflareDdns(() => noChangeCurrent, {
        fetch: noChangeFetch
    }).syncOnce();
    assert.deepEqual(noChangeResult, {
        ok: false,
        changed: false,
        message: "Cloudflare DDNS settings changed during sync; retry with the current settings"
    });
    assert.equal(JSON.stringify(noChangeResult).includes("NO_CHANGE_NEW_TOKEN_CANARY"), false);
});

test("CloudflareDdns serializes a held old write before the current-settings write and classifies both truthfully", async () => {
    const oldToken = "POST_WRITE_OLD_TOKEN_CANARY";
    const oldRecord = "old-private.example.com";
    const newToken = "POST_WRITE_NEW_TOKEN_CANARY";
    const newRecord = "new-private.example.com";
    let current = settings({ apiToken: oldToken, record: oldRecord, zone: "example.com" });
    const mutationStarted = deferred<void>();
    const mutationReply = deferred<unknown>();
    const requests: Array<{
        authorization?: string;
        body?: Record<string, unknown>;
    }> = [];
    const mutations: Array<{
        authorization?: string;
        body: Record<string, unknown>;
    }> = [];
    let activeMutations = 0;
    let maxActiveMutations = 0;
    const fetch: DdnsFetch = async (url, init) => {
        const authorization = init?.headers?.Authorization;
        const body = init?.body ? JSON.parse(init.body) : undefined;
        requests.push({ authorization, body });
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) {
            return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        }
        if (url.includes("/dns_records?")) {
            const name = new URL(url).searchParams.get("name") ?? "";
            return jsonResponse({
                success: true,
                result: [
                    {
                        id: name === oldRecord ? "rec-old" : "rec-new",
                        type: "A",
                        name,
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            });
        }
        assert.ok(body);
        mutations.push({ authorization, body });
        activeMutations += 1;
        maxActiveMutations = Math.max(maxActiveMutations, activeMutations);
        if (mutations.length === 1) {
            mutationStarted.resolve(undefined);
            await mutationReply.promise;
        }
        activeMutations -= 1;
        const recordId = url.split("/").at(-1) ?? "";
        return jsonResponse({ success: true, result: { id: recordId, ...body } });
    };
    const ddns = new CloudflareDdns(() => current, { fetch });

    assert.equal((await ddns.syncOnce()).pending, true, "the first sighting of the address writes nothing");
    const oldSync = ddns.syncOnce();
    await completesWithin(mutationStarted.promise, 1_000, "old-settings mutation did not start");
    current = settings({
        apiToken: newToken,
        record: newRecord,
        zone: "example.com",
        proxied: true
    });
    const newSync = ddns.syncOnce();
    await new Promise(resolve => setImmediate(resolve));
    const newStartedEarly = requests.some(request => request.authorization === `Bearer ${newToken}`);
    assert.equal(mutations.length, 1, "the queued current-settings write does not overlap the held write");
    mutationReply.resolve(undefined);
    const [oldResult, newResult] = await Promise.all([oldSync, newSync]);

    assert.equal(newStartedEarly, false);
    assert.deepEqual(oldResult, {
        ok: false,
        changed: true,
        message: "Cloudflare DDNS updated the previous settings; sync again to apply the current settings"
    });
    assert.equal(newResult.ok, true);
    assert.equal(newResult.changed, true);
    assert.equal(maxActiveMutations, 1, "Cloudflare writes are physically serial");
    assert.deepEqual(
        mutations.map(mutation => mutation.body.name),
        [oldRecord, newRecord]
    );
    assert.deepEqual(
        mutations.map(mutation => mutation.authorization),
        [`Bearer ${oldToken}`, `Bearer ${newToken}`]
    );
    assert.equal(mutations[1]?.body.proxied, true, "the final provider write carries current intent");
    const retained = JSON.stringify(oldResult);
    for (const canary of [oldToken, oldRecord, newToken, newRecord]) {
        assert.equal(retained.includes(canary), false, `superseded result leaked ${canary}`);
    }
});

test("CloudflareDdns reports an outcome-neutral result when shutdown follows write dispatch", async () => {
    const token = "SHUTDOWN_WRITE_TOKEN_CANARY";
    const record = "shutdown-write-private.example.com";
    const mutationStarted = deferred<void>();
    const mutationReply = deferred<unknown>();
    let mutationSignal: AbortSignal | undefined;
    const fetch: DdnsFetch = async (url, init) => {
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        if (url.includes("/zones?name=")) {
            return jsonResponse({ success: true, result: [{ id: "zone1" }] });
        }
        if (url.includes("/dns_records?")) {
            return jsonResponse({
                success: true,
                result: [
                    {
                        id: "rec1",
                        type: "A",
                        name: record,
                        content: "9.9.9.9",
                        proxied: false
                    }
                ]
            });
        }
        mutationSignal = init?.signal;
        assert.ok(mutationSignal);
        const body = init?.body ? JSON.parse(init.body) : {};
        mutationStarted.resolve(undefined);
        await mutationReply.promise;
        return jsonResponse({ success: true, result: { id: "rec1", ...body } });
    };
    const ddns = new CloudflareDdns(() => settings({ apiToken: token, record, zone: "example.com" }), {
        fetch,
        shutdownTimeoutMs: 5
    });

    assert.equal((await ddns.syncOnce()).pending, true, "the first sighting of the address writes nothing");
    const syncing = ddns.syncOnce();
    await completesWithin(mutationStarted.promise, 1_000, "mutation did not reach dispatch");
    await assert.rejects(
        completesWithin(ddns.stop(), 250, "shutdown did not keep its finite budget"),
        error => error instanceof Error && error.message === "Cloudflare DDNS shutdown did not complete"
    );
    assert.equal(mutationSignal?.aborted, true);
    mutationReply.resolve(undefined);
    const result = await syncing;

    assert.deepEqual(result, {
        ok: false,
        changed: false,
        message: "Cloudflare DDNS write outcome is unknown because confirmation was not received"
    });
    const retained = JSON.stringify(result);
    assert.equal(retained.includes(token), false);
    assert.equal(retained.includes(record), false);
});

test("CloudflareDdns reports an outcome-neutral result for any unconfirmed dispatched write", async () => {
    for (const settingsChange of [false, true]) {
        const oldToken = "UNCONFIRMED_WRITE_OLD_TOKEN_CANARY";
        const oldRecord = "unconfirmed-old-private.example.com";
        const newToken = "UNCONFIRMED_WRITE_NEW_TOKEN_CANARY";
        const newRecord = "unconfirmed-new-private.example.com";
        let current = settings({ apiToken: oldToken, record: oldRecord, zone: "example.com" });
        const mutationStarted = deferred<void>();
        const rejectMutation = deferred<void>();
        const fetch: DdnsFetch = async (url, init) => {
            if (url.includes("cdn-cgi/trace")) return traceResponse();
            if (url.includes("/zones?name=")) {
                return jsonResponse({ success: true, result: [{ id: "zone1" }] });
            }
            if (url.includes("/dns_records?")) {
                return jsonResponse({
                    success: true,
                    result: [
                        {
                            id: "rec1",
                            type: "A",
                            name: oldRecord,
                            content: "9.9.9.9",
                            proxied: false
                        }
                    ]
                });
            }
            assert.ok(init?.body, "the failing request is the dispatched mutation");
            mutationStarted.resolve(undefined);
            await rejectMutation.promise;
            throw new Error(OUTBOUND_BODY_CANARY);
        };
        const ddns = new CloudflareDdns(() => current, { fetch });

        assert.equal((await ddns.syncOnce()).pending, true, "the first sighting of the address writes nothing");
        const syncing = ddns.syncOnce();
        await completesWithin(mutationStarted.promise, 1_000, "mutation was not dispatched");
        if (settingsChange) {
            current = settings({
                apiToken: newToken,
                record: newRecord,
                zone: "example.com",
                proxied: true
            });
        }
        rejectMutation.resolve(undefined);
        const result = await syncing;

        assert.deepEqual(
            result,
            {
                ok: false,
                changed: false,
                message: "Cloudflare DDNS write outcome is unknown because confirmation was not received"
            },
            settingsChange ? "settings changed after dispatch" : "settings stayed current"
        );
        const retained = JSON.stringify(result);
        for (const canary of [oldToken, oldRecord, newToken, newRecord, OUTBOUND_BODY_CANARY]) {
            assert.equal(retained.includes(canary), false, `unconfirmed result leaked ${canary}`);
        }
    }
});

test("CloudflareDdns aborts a hung API fetch with a fixed timeout result", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: DdnsFetch = async (url, init) => {
        assert.ok(init?.signal, "every DDNS fetch receives a cancellation signal");
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        requestSignal = init.signal;
        return rejectWhenAborted(requestSignal);
    };
    const result = await new CloudflareDdns(privateSettings, {
        fetch,
        requestTimeoutMs: 10
    }).syncOnce();

    assert.equal(result.ok, false);
    assert.equal(result.message, "Cloudflare DDNS request failed; operation=zone_lookup; code=TIMEOUT");
    for (const canary of [...Object.values(DDNS_PRIVATE_CANARIES), OUTBOUND_BODY_CANARY]) {
        assert.ok(!result.message.includes(canary));
    }
    assert.equal(requestSignal?.aborted, true);
});

test("CloudflareDdns keeps the deadline active while an API body stalls", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: DdnsFetch = async (url, init) => {
        assert.ok(init?.signal);
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        requestSignal = init.signal;
        return {
            ok: true,
            status: 200,
            body: stalledBody(requestSignal),
            json: async () => {
                throw new Error("unbounded json() must not be used");
            },
            text: async () => {
                throw new Error("unbounded text() must not be used when a stream exists");
            }
        };
    };
    const result = await new CloudflareDdns(settings, {
        fetch,
        requestTimeoutMs: 10
    }).syncOnce();

    assert.equal(result.ok, false);
    assert.equal(result.message, "Cloudflare DDNS request failed; operation=zone_lookup; code=TIMEOUT");
    assert.equal(requestSignal?.aborted, true);
});

test("CloudflareDdns cancels an oversized API body at the configured cap", async () => {
    let cancelled = false;
    const fetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse();
        return {
            ok: true,
            status: 200,
            body: oneChunkBody(Buffer.from(OUTBOUND_BODY_CANARY), () => (cancelled = true)),
            json: async () => {
                throw new Error("unbounded json() must not be used");
            },
            text: async () => {
                throw new Error("unbounded text() must not be used when a stream exists");
            }
        };
    };
    const result = await new CloudflareDdns(privateSettings, {
        fetch,
        maxResponseBytes: 32
    }).syncOnce();

    assert.equal(result.ok, false);
    assert.equal(result.message, "Cloudflare DDNS request failed; operation=zone_lookup; code=RESPONSE_TOO_LARGE");
    assert.ok(!result.message.includes(OUTBOUND_BODY_CANARY));
    assert.equal(cancelled, true);
});

test("CloudflareDdns cancels HTTP error bodies without reading hostile prose", async () => {
    let cancelled = false;
    const fetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse(DDNS_PRIVATE_CANARIES.ip);
        return {
            ok: false,
            status: 401,
            body: {
                cancel: async () => {
                    cancelled = true;
                },
                getReader: () => {
                    throw new Error("non-success Cloudflare bodies must not be read");
                }
            },
            json: async () => {
                throw new Error(OUTBOUND_BODY_CANARY);
            },
            text: async () => OUTBOUND_BODY_CANARY
        };
    };
    const result = await new CloudflareDdns(privateSettings, { fetch }).syncOnce();

    assert.equal(result.ok, false);
    assert.equal(result.message, "Cloudflare DDNS request failed; operation=zone_lookup; status=401; code=HTTP_ERROR");
    for (const canary of [...Object.values(DDNS_PRIVATE_CANARIES), OUTBOUND_BODY_CANARY]) {
        assert.ok(!result.message.includes(canary));
    }
    assert.equal(cancelled, true);
});

test("CloudflareDdns keeps changed result details for callers but logs only a fixed outcome", async () => {
    const requests: { url: string; authorization?: string; body?: string }[] = [];
    const response = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body)
    });
    const fetch: DdnsFetch = async (url, init) => {
        requests.push({
            url,
            authorization: init?.headers?.Authorization,
            body: init?.body
        });
        if (url.includes("cdn-cgi/trace")) return traceResponse(DDNS_PRIVATE_CANARIES.ip);
        if (url.includes("/zones?name=")) {
            return response({ success: true, result: [{ id: DDNS_PRIVATE_CANARIES.zoneId }] });
        }
        if (url.includes("/dns_records?")) {
            return response({
                success: true,
                result: [
                    {
                        id: DDNS_PRIVATE_CANARIES.recordId,
                        type: "A",
                        name: DDNS_PRIVATE_CANARIES.domain,
                        content: DDNS_PRIVATE_CANARIES.previousIp,
                        proxied: false
                    }
                ]
            });
        }
        const body = init?.body ? JSON.parse(init.body) : {};
        return response({
            success: true,
            result: { id: DDNS_PRIVATE_CANARIES.recordId, ...body }
        });
    };
    let resolveLogged!: () => void;
    const logged = new Promise<void>(resolve => (resolveLogged = resolve));
    const logger = new CapturingLogger(call => {
        if (call.level === "info") resolveLogged();
    });
    const ddns = new CloudflareDdns(privateSettings, { fetch, logger });

    assert.equal((await ddns.syncOnce()).pending, true, "the first sighting of the address writes nothing");
    const result = await ddns.syncOnce();
    assert.deepEqual(result, {
        ok: true,
        changed: true,
        ip: DDNS_PRIVATE_CANARIES.ip,
        previous: DDNS_PRIVATE_CANARIES.previousIp,
        record: DDNS_PRIVATE_CANARIES.domain,
        message:
            `${DDNS_PRIVATE_CANARIES.domain} -> ${DDNS_PRIVATE_CANARIES.ip}` +
            ` (was ${DDNS_PRIVATE_CANARIES.previousIp})`
    });

    try {
        ddns.start();
        await waitForLog(logged);
        assert.equal(ddns.health().detail, "Cloudflare DDNS is synchronized", "a confirmed write settles health");
    } finally {
        await ddns.stop();
    }

    assert.ok(
        requests.some(request => request.url.includes(DDNS_PRIVATE_CANARIES.recordId)),
        "the private record id still reaches the update request"
    );
    assert.ok(
        requests.some(request => request.body?.includes(DDNS_PRIVATE_CANARIES.domain)),
        "the private record name still reaches the update body"
    );
    assert.ok(
        requests.some(request => request.body?.includes(DDNS_PRIVATE_CANARIES.ip)),
        "the private IP still reaches the update body"
    );
    assert.ok(
        requests.some(request => request.authorization === `Bearer ${DDNS_PRIVATE_CANARIES.token}`),
        "the private token still reaches the authorization header"
    );
    assert.equal(assertDdnsLogsSafe(logger), "info:cloudflare ddns sync completed; outcome=changed");
});

test("CloudflareDdns omits hostile failure prose from callers and logs", async () => {
    const hostileFailure =
        `${DDNS_PRIVATE_CANARIES.message} ${DDNS_PRIVATE_CANARIES.path} ` +
        `${DDNS_PRIVATE_CANARIES.url} ${DDNS_PRIVATE_CANARIES.token}`;
    const fetch: DdnsFetch = async url => {
        if (url.includes("cdn-cgi/trace")) return traceResponse(DDNS_PRIVATE_CANARIES.ip);
        const body = {
            success: false,
            errors: [{ code: 9109, message: hostileFailure }]
        };
        return {
            ok: true,
            status: 200,
            json: async () => body,
            text: async () => JSON.stringify(body)
        };
    };
    let resolveLogged!: () => void;
    const logged = new Promise<void>(resolve => (resolveLogged = resolve));
    const logger = new CapturingLogger(call => {
        if (call.level === "warn") resolveLogged();
    });
    const ddns = new CloudflareDdns(privateSettings, { fetch, logger });

    const result = await ddns.syncOnce();
    assert.equal(result.ok, false);
    assert.equal(result.changed, false);
    assert.equal(
        result.message,
        "Cloudflare DDNS request failed; operation=zone_lookup; status=200; " + "code=API_REJECTED; provider_code=9109"
    );
    for (const canary of Object.values(DDNS_PRIVATE_CANARIES)) {
        assert.ok(!result.message.includes(canary));
    }

    try {
        ddns.start();
        await waitForLog(logged);
    } finally {
        await ddns.stop();
    }

    assert.equal(assertDdnsLogsSafe(logger), "warn:cloudflare ddns sync failed; details=omitted");
});

test("Cloudflare DNS Logger calls have a one-string-argument AST contract", () => {
    const sources = [
        { path: new URL("../src/networking/CloudflareDns01.ts", import.meta.url), expectedCalls: 2 },
        { path: new URL("../src/networking/CloudflareDdns.ts", import.meta.url), expectedCalls: 5 }
    ];
    const methods = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);

    for (const entry of sources) {
        const source = fs.readFileSync(entry.path, "utf8");
        const sourceFile = ts.createSourceFile(
            entry.path.pathname,
            source,
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TS
        );
        const calls: ts.CallExpression[] = [];
        const visit = (node: ts.Node): void => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                node.expression.expression.getText(sourceFile) === "this.#logger" &&
                methods.has(node.expression.name.text)
            ) {
                calls.push(node);
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);

        assert.equal(calls.length, entry.expectedCalls, `audit every Logger call in ${entry.path.pathname}`);
        for (const call of calls) {
            assert.equal(call.arguments.length, 1, `${call.getText(sourceFile)} must receive exactly one argument`);
            assert.doesNotMatch(
                call.arguments[0]!.getText(sourceFile),
                /\.message|\.stack|\br\.message\b|\brecordId\b|\bname\b|\bip\b|\btoken\b|\bpath\b|\burl\b/,
                "Logger argument must not read private DNS fields or raw error prose"
            );
        }
    }
});

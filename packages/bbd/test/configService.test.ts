import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { type Config } from "../src/config/configSchema";
import { normalizeCredentialFreeSmbUrl, sanitizeConfig } from "../src/config/sanitize";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("test", { level: "fatal" });

function recordingLogger(): { logger: Logger; calls: Array<{ message: string; args: unknown[] }> } {
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, calls };
}

const UNSUPPORTED_CONFIG_PATCH_MESSAGE = "Unsupported fields cannot be updated through configuration";

function isFixedUnsupportedConfigPatchError(error: unknown, forbidden: readonly string[] = []): boolean {
    assert.ok(error instanceof z.ZodError);
    assert.deepEqual(error.issues, [{
        code: z.ZodIssueCode.custom,
        path: [],
        message: UNSUPPORTED_CONFIG_PATCH_MESSAGE
    }]);
    const rendered = `${String(error)} ${JSON.stringify(error)}`;
    for (const canary of forbidden) assert.equal(rendered.includes(canary), false);
    return true;
}

test("update broadcasts only the changed keys on the bus", async () => {
    const bus = new EventBus<ConfigEvents>();
    const seen: Array<Array<{ key: string }>> = [];
    bus.on("config-changed", changes => seen.push(changes));

    const svc = new ConfigService(new InMemoryConfigStore({
        cloudflareDdnsZone: "canonical-before.example.test",
        // The reconcile gate starts off (its default has been on since Nov 2026), so the later save
        // of `true` is a real change.
        rcsReconcileEnabled: false
    }), bus, silent);
    await svc.update({ socketPort: 5555 });
    assert.deepEqual(seen, [[{ key: "socketPort" }]], "the existing single-key event stays unchanged");

    const before = structuredClone(svc.get());
    const committed = await svc.update({ cloudflareDdnsZone: "  Current.Example.TEST.  " });

    assert.equal(committed.cloudflareDdnsZone, "  Current.Example.TEST.  ", "the value stays exact");
    assert.equal(committed.socketPort, 5555, "the earlier unrelated setting stays committed");
    assert.equal(committed.cloudflareDdnsRecord, before.cloudflareDdnsRecord, "the DNS record is untouched");
    assert.equal(committed.cloudflareDdnsApiToken, before.cloudflareDdnsApiToken, "the API token is untouched");
    assert.equal(
        committed.cloudflareDdnsIntervalSeconds,
        before.cloudflareDdnsIntervalSeconds,
        "the timer interval is untouched"
    );

    await svc.update({ rcsDiscoveryMinutes: Number.MAX_VALUE });
    await svc.update({ rcsReconcileEnabled: true });
    await svc.update({ encryptComs: true });
    const autoStartCommitted = await svc.update({ autoStart: true });
    assert.equal(autoStartCommitted.autoStartMethod, "unset", "the existing host method remains authoritative");
    const methodCommitted = await svc.update({ autoStartMethod: "login-item" });

    assert.equal(methodCommitted.rcsDiscoveryMinutes, Number.MAX_VALUE, "the cadence commits exactly");
    assert.equal(methodCommitted.rcsReconcileEnabled, true);
    assert.equal(methodCommitted.encryptComs, true);
    assert.equal(methodCommitted.autoStart, true);
    assert.equal(methodCommitted.autoStartMethod, "login-item");
    assert.deepEqual(
        seen.map(changes => changes.map(change => change.key)),
        [
            ["socketPort"],
            ["cloudflareDdnsZone"],
            ["rcsDiscoveryMinutes"],
            ["rcsReconcileEnabled"],
            ["encryptComs"],
            ["autoStart"],
            ["autoStartMethod"]
        ],
        "each save announces only its own setting"
    );
});

test("direct updates accept each setting's valid values and reject malformed ones atomically", async () => {
    const cases: ReadonlyArray<readonly [keyof Config, unknown, readonly unknown[]]> = [
        ["enablePrivateApi", true, ["true", 1, null, { enabled: true }]],
        ["enableFtPrivateApi", true, ["true", 1, null, { enabled: true }]],
        ["tlsEnabled", true, ["true", 1, null, { enabled: true }]],
        ["tlsPort", 10443, [0, 65536, 9443.5, "9443", null, { port: 9443 }]],
        // A new local port must be 1024 or higher; the HTTPS port above may still be lower (443).
        ["socketPort", 1024, [80, 1023, 0, 65536, 4321.5, "4321", null, { port: 4321 }]],
        ["tlsMode", "letsencrypt", ["unsupported", "", true, 1, null, { mode: "custom" }]],
        ["tlsCertPath", "  ./current/Certificate File.pem  ", [false, 1, null, { path: "/cert.pem" }]],
        ["tlsKeyPath", "./current/Private Key.pem\n", [true, 2, null, ["/key.pem"]]],
        ["tlsDomain", "  Canonical.Example.TEST\n", [{ domain: "malformed.example.test" }, 1, null]],
        ["tunnelProvider", "zrok", ["ngrok", "", true, 1, null, { provider: "zrok" }]],
        ["rcsEnabled", true, ["true", 1, null]],
        ["rcsPingMinutes", 30, [0, 240, 1.5, "30", null]]
    ];
    for (const [key, valid, malformed] of cases) {
        const bus = new EventBus<ConfigEvents>();
        const events: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", changes => events.push(changes));
        const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);

        const before = structuredClone(svc.get());
        for (const value of malformed) {
            await assert.rejects(
                () => svc.update({ [key]: value } as never),
                error => error instanceof z.ZodError
            );
            assert.deepEqual(svc.get(), before, `${key}:${String(value)}: rejection is atomic`);
        }
        assert.deepEqual(events, [], `${key}: rejections publish no event`);

        const committed = await svc.update({ [key]: valid } as never);
        assert.deepEqual(committed[key], valid, `${key}: the valid value commits exactly`);
        assert.deepEqual(events, [[{ key }]], `${key}: only the changed setting is announced`);
    }

    const overflow = new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent);
    const beforeOverflow = structuredClone(overflow.get());
    await assert.rejects(
        () => overflow.update({ rcsPingMinutes: 240, autoCaffeinate: true }),
        error => error instanceof z.ZodError
    );
    assert.deepEqual(overflow.get(), beforeOverflow, "a mixed write with one malformed value is atomic");
});

test("direct updates repair the removed values older builds stored", async () => {
    for (const [key, stored, repaired] of [
        ["tunnelProvider", "cloudflare", "none"],
        ["autoStartMethod", "launch-agent", "login-item"],
        ["autoStartMethod", "none", "unset"]
    ] as const) {
        const bus = new EventBus<ConfigEvents>();
        const events: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", changes => events.push(changes));
        const initial = key === "tunnelProvider" ? { tunnelProvider: "lan" } : { autoStartMethod: "login-item" };
        const svc = new ConfigService(new InMemoryConfigStore(initial), bus, silent);

        const committed = await svc.update({ [key]: stored } as never);
        assert.equal(committed[key], repaired, `${key}:${stored} keeps its historical safe coercion`);
        assert.deepEqual(
            events,
            committed[key] === initial[key as keyof typeof initial] ? [] : [[{ key }]],
            `${key}:${stored}: only a real change is announced`
        );
    }
});

test("server-address policy keeps historical strings loadable and protects new direct writes", async () => {
    class CountingConfigStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const historicalCanonical = "http://public-legacy.example.test:1234";
    const store = new CountingConfigStore({ serverAddress: historicalCanonical });
    const bus = new EventBus<ConfigEvents>();
    const events: Array<Array<{ key: string }>> = [];
    bus.on("config-changed", changes => events.push(changes));
    const svc = new ConfigService(store, bus, silent);

    assert.equal(svc.get().serverAddress, historicalCanonical, "the historical canonical string remains exact");

    let postCommitCalls = 0;
    const rejectedPatches = [
        { serverAddress: "http://new-public.example.test:1234" },
        { serverAddress: "https://admin:new-password@new-public.example.test:4321" }
    ];
    for (const patch of rejectedPatches) {
        await assert.rejects(
            () => svc.update(patch, () => {
                postCommitCalls += 1;
            }),
            error => error instanceof z.ZodError
        );
    }

    assert.equal(store.writes, 0, "unsafe direct writes stop before storage");
    assert.equal(events.length, 0, "unsafe direct writes emit no config event");
    assert.equal(postCommitCalls, 0, "rejected writes invoke no supplied post-commit callback");
    assert.equal(svc.get().serverAddress, historicalCanonical, "rejections keep the history intact");

    const safeCanonical = "HTTPS://public.example.test:8443";
    const committed = await svc.update({ serverAddress: safeCanonical });

    assert.equal(store.writes, 1, "the safe replacement commits exactly once");
    assert.equal(committed.serverAddress, safeCanonical, "the safe canonical address commits exactly");
    assert.deepEqual(
        events.map(changes => changes.map(change => change.key)),
        [["serverAddress"]],
        "only the replacement is announced"
    );
    assert.equal(postCommitCalls, 0, "the safe write adds no post-commit effect when none is supplied");
});

test("a no-op update emits nothing", async () => {
    const bus = new EventBus<ConfigEvents>();
    let emitted = 0;
    bus.on("config-changed", () => emitted++);

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    await svc.update({ socketPort: 1234 }); // already the default
    assert.equal(emitted, 0);
});

test("retired identity and Zrok writes reject before storage or publication and do not poison later updates", async () => {
    class CountingStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const existingPassword = "existing-password";
    const replacementPassword = "RETIRED_CONFIG_MIXED_PASSWORD_CANARY";
    const retiredValue = "RETIRED_CONFIG_VALUE_CANARY";
    const store = new CountingStore({ password: existingPassword });
    const bus = new EventBus<ConfigEvents>();
    const events: string[][] = [];
    bus.on("config-changed", changes => events.push(changes.map(change => change.key)));
    const captured = recordingLogger();
    const service = new ConfigService(store, bus, captured.logger);
    let postCommitCalls = 0;

    for (const key of [
        "computerId",
        "computer_id",
        "detectedImessage",
        "detected_imessage",
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const) {
        const validHistoricalValue = key === "zrokReserveTunnel" || key === "zrok_reserve_tunnel"
            ? true
            : retiredValue;
        for (const value of [validHistoricalValue, undefined]) {
            await assert.rejects(
                service.update(
                    { password: replacementPassword, [key]: value } as unknown as Partial<Config>,
                    () => {
                        postCommitCalls += 1;
                    }
                ),
                error => {
                    return isFixedUnsupportedConfigPatchError(error, [
                        key,
                        retiredValue,
                        replacementPassword
                    ]);
                }
            );
        }
    }

    assert.equal(store.writes, 0, "retired config patches never reach the store");
    assert.equal(store.getConfig().password, existingPassword, "a mixed password replacement is atomic");
    assert.deepEqual(events, [], "rejected patches publish no config event");
    assert.equal(postCommitCalls, 0, "rejected patches run no post-commit callback");
    assert.deepEqual(captured.calls, [], "rejected patches write no config log");

    const committed = await service.update({ socketPort: 4322 });
    assert.equal(committed.socketPort, 4322, "a later valid update still commits");
    assert.equal(store.writes, 1, "only the later valid update reaches storage");
    assert.deepEqual(events, [["socketPort"]], "only the later valid update publishes");
});

test("changing a nested notifications field is detected", async () => {
    const bus = new EventBus<ConfigEvents>();
    const seen: string[][] = [];
    bus.on("config-changed", changes => seen.push(changes.map(c => c.key)));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    const current = svc.get();
    await svc.update({ notifications: { ...current.notifications, defaultProvider: "webpush" } });
    assert.deepEqual(seen, [["notifications"]]);
});

test("a partial notifications patch changes only the fields it names", async () => {
    // Fake values built at run time. No real credential is used.
    const notifications = {
        defaultProvider: "webpush",
        fcm: {
            enabled: true,
            serviceAccount: {
                project_id: `fake-project-${randomUUID()}`,
                client_email: `fake-${randomUUID()}@example.test`,
                private_key: `fake-private-key-${randomUUID()}`
            },
            oauthClientId: `fake-client-${randomUUID()}`,
            oauthClientSecret: `fake-oauth-secret-${randomUUID()}`
        },
        webpush: {
            enabled: true,
            vapidPublicKey: `fake-vapid-public-${randomUUID()}`,
            vapidPrivateKey: `fake-vapid-${randomUUID()}`,
            vapidSubject: "mailto:owner@example.test"
        }
    };
    const svc = new ConfigService(new InMemoryConfigStore({ notifications }), new EventBus<ConfigEvents>(), silent);

    await svc.update({ notifications: { webpush: { enabled: false } } } as unknown as Partial<Config>);

    assert.deepEqual(
        svc.get().notifications,
        { ...notifications, webpush: { ...notifications.webpush, enabled: false } },
        "only webpush.enabled changes; every other public field and secret is kept"
    );
});

test("fixed and current-derived updates share one FIFO and derive from the latest commit", async () => {
    let enterFirstWrite!: () => void;
    let releaseFirstWrite!: () => void;
    const firstWriteEntered = new Promise<void>(resolve => {
        enterFirstWrite = resolve;
    });
    const firstWriteGate = new Promise<void>(resolve => {
        releaseFirstWrite = resolve;
    });
    class GatedStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            if (this.writes === 1) {
                enterFirstWrite();
                await firstWriteGate;
            }
            return super.setConfig(patch);
        }
    }

    const store = new GatedStore();
    const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const first = svc.update({ socketPort: 4321 });
    await firstWriteEntered;
    const unknownKey = "UNKNOWN_OCCUPIED_QUEUE_KEY_CANARY";
    await assert.rejects(
        svc.update({ [unknownKey]: undefined } as unknown as Partial<Config>),
        error => isFixedUnsupportedConfigPatchError(error, [unknownKey]),
        "a fixed unknown patch is rejected before it can enter the occupied queue"
    );
    assert.equal(store.writes, 1, "the rejected fixed patch never reaches persistence");
    let builderCalls = 0;
    let second!: Promise<Config>;
    try {
        second = svc.updateFromCurrent(current => {
            builderCalls += 1;
            return {
                notifications: {
                    ...current.notifications,
                    defaultProvider: "webpush"
                }
            };
        });
        await Promise.resolve();
        assert.equal(builderCalls, 0, "the builder waits until its FIFO turn");
        assert.equal(store.writes, 1, "the second persistence attempt waits for the first");
    } finally {
        releaseFirstWrite();
    }

    await Promise.all([first, second]);
    assert.equal(builderCalls, 1);
    assert.equal(store.getConfig().socketPort, 4321);
    assert.equal(store.getConfig().notifications.defaultProvider, "webpush");
});

test("a fixed update owns its validated top-level and nested values while waiting", async () => {
    let enterFirstWrite!: () => void;
    let releaseFirstWrite!: () => void;
    const firstWriteEntered = new Promise<void>(resolve => {
        enterFirstWrite = resolve;
    });
    const firstWriteGate = new Promise<void>(resolve => {
        releaseFirstWrite = resolve;
    });
    class GatedStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            if (this.writes === 1) {
                enterFirstWrite();
                await firstWriteGate;
            }
            return super.setConfig(patch);
        }
    }

    const store = new GatedStore();
    const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const first = svc.update({ socketPort: 4321 });
    await firstWriteEntered;
    const patch: Partial<Config> = {
        serverAddress: "https://safe.example.test",
        notifications: {
            ...structuredClone(svc.get().notifications),
            defaultProvider: "webpush"
        }
    };
    const second = svc.update(patch);
    patch.serverAddress = "http://public.example.test";
    patch.notifications!.defaultProvider = "fcm";
    patch.notifications!.webpush.enabled = true;
    releaseFirstWrite();

    await Promise.all([first, second]);
    assert.equal(store.getConfig().serverAddress, "https://safe.example.test");
    assert.equal(store.getConfig().notifications.defaultProvider, "webpush");
    assert.equal(store.getConfig().notifications.webpush.enabled, false);
});

test("a current-derived update owns its builder result before a retained microtask mutates it", async () => {
    let enterWrite!: () => void;
    let releaseWrite!: () => void;
    const writeEntered = new Promise<void>(resolve => {
        enterWrite = resolve;
    });
    const writeGate = new Promise<void>(resolve => {
        releaseWrite = resolve;
    });
    class GatedStore extends InMemoryConfigStore {
        override async setConfig(patch: Partial<Config>): Promise<Config> {
            enterWrite();
            await writeGate;
            return super.setConfig(patch);
        }
    }

    const store = new GatedStore();
    const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    let retained!: Partial<Config>;
    const update = svc.updateFromCurrent(current => {
        retained = {
            serverAddress: "https://safe.example.test",
            notifications: {
                ...current.notifications,
                defaultProvider: "webpush"
            }
        };
        queueMicrotask(() => {
            retained.serverAddress = "http://public.example.test";
            retained.notifications!.defaultProvider = "fcm";
            retained.notifications!.webpush.enabled = true;
        });
        return retained;
    });
    await writeEntered;
    releaseWrite();

    await update;
    assert.equal(store.getConfig().serverAddress, "https://safe.example.test");
    assert.equal(store.getConfig().notifications.defaultProvider, "webpush");
    assert.equal(store.getConfig().notifications.webpush.enabled, false);
});

test("current-derived updates receive a deep detached snapshot", async () => {
    const store = new InMemoryConfigStore();
    const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);

    await svc.updateFromCurrent(current => {
        current.socketPort = 65000;
        current.notifications.webpush.enabled = true;
        return { autoStartMethod: "login-item" };
    });

    assert.equal(store.getConfig().socketPort, 1234, "mutating the snapshot cannot mutate live top-level state");
    assert.equal(
        store.getConfig().notifications.webpush.enabled,
        false,
        "mutating a nested snapshot cannot mutate live configuration"
    );
    assert.equal(store.getConfig().autoStartMethod, "login-item");
});

test("a rejected builder, write, or post-commit callback does not poison later updates", async () => {
    class FailOnceStore extends InMemoryConfigStore {
        attempts = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.attempts += 1;
            if (this.attempts === 1) throw new Error("synthetic persistence failure");
            return super.setConfig(patch);
        }
    }

    const store = new FailOnceStore();
    const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const failedBuilder = svc.updateFromCurrent(() => {
        throw new Error("synthetic builder failure");
    });
    const failedWrite = svc.updateFromCurrent(current => ({
        notifications: { ...current.notifications, defaultProvider: "webpush" }
    }));
    const failedPublication = svc.updateFromCurrent(
        current => ({
            notifications: { ...current.notifications, defaultProvider: "webpush" }
        }),
        () => {
            throw new Error("synthetic publication failure");
        }
    );
    const recovered = svc.updateFromCurrent(current => ({
        notifications: { ...current.notifications, defaultProvider: "fcm" }
    }));

    await assert.rejects(failedBuilder, /synthetic builder failure/);
    await assert.rejects(failedWrite, /synthetic persistence failure/);
    await assert.rejects(failedPublication, /synthetic publication failure/);
    await recovered;
    assert.equal(store.attempts, 3);
    assert.equal(store.getConfig().notifications.defaultProvider, "fcm");
});

test("config-changed never carries a secret value in the payload (audit F18 review)", async () => {
    const bus = new EventBus<ConfigEvents>();
    let payload: Array<{ key: string }> = [];
    bus.on("config-changed", changes => (payload = changes));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // Set a top-level secret AND a nested notification secret.
    const current = svc.get();
    await svc.update({
        cloudflareDdnsApiToken: "SECRET-CF-TOKEN",
        notifications: { ...current.notifications, fcm: { ...current.notifications.fcm, oauthClientSecret: "SECRET-OAUTH" } }
    });

    const blob = JSON.stringify(payload);
    assert.ok(!blob.includes("SECRET-CF-TOKEN"), "top-level secret value not broadcast");
    assert.ok(!blob.includes("SECRET-OAUTH"), "nested secret value not broadcast");
    // The key names are still reported so subscribers know what changed.
    assert.deepEqual(payload.map(c => c.key).sort(), ["cloudflareDdnsApiToken", "notifications"]);
});

test("config-changed carries neither previous nor next secret when overwriting an existing one", async () => {
    const bus = new EventBus<ConfigEvents>();
    let payload: Array<{ key: string }> = [];
    bus.on("config-changed", changes => (payload = changes));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // Seed a non-empty secret first, then overwrite it to exercise both old and new secret handling.
    await svc.update({ cloudflareDdnsApiToken: "OLD-SECRET" });
    await svc.update({ cloudflareDdnsApiToken: "NEW-SECRET" });

    const blob = JSON.stringify(payload);
    assert.ok(!blob.includes("OLD-SECRET"), "old secret value not broadcast");
    assert.ok(!blob.includes("NEW-SECRET"), "new secret value not broadcast");
    assert.deepEqual(payload, [{ key: "cloudflareDdnsApiToken" }]);
});

test("the in-memory store cannot rehydrate an unknown predecessor into active config", () => {
    const key = "UNKNOWN_PERSISTED_KEY_CANARY";
    const oldCanary = "UNKNOWN_OLD_SECRET_CANARY";
    assert.throws(
        () => new InMemoryConfigStore({ [key]: oldCanary }),
        error => {
            assert.ok(error instanceof z.ZodError);
            assert.deepEqual(error.issues, [
                {
                    code: z.ZodIssueCode.custom,
                    path: [],
                    message: "Unknown configuration fields are not allowed"
                }
            ]);
            const rendered = `${String(error)} ${JSON.stringify(error)}`;
            assert.equal(rendered.includes(key), false);
            assert.equal(rendered.includes(oldCanary), false);
            return true;
        },
        "only the Drizzle persisted-load seam may quarantine historical unknowns"
    );
});

test("unknown own keys reject before storage, logs, events, post-commit, or mixed secret effects", async () => {
    class CountingStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const existingPassword = "existing-password";
    const replacementPassword = "MIXED_PASSWORD_VALUE_CANARY";
    const symbolKey = Symbol("UNKNOWN_SYMBOL_KEY_CANARY");
    const protoPatch: Record<PropertyKey, unknown> = {};
    Object.defineProperty(protoPatch, "__proto__", {
        value: "UNKNOWN_PROTO_VALUE_CANARY",
        enumerable: true
    });
    const nonenumerablePatch: Record<PropertyKey, unknown> = {};
    Object.defineProperty(nonenumerablePatch, "UNKNOWN_NONENUMERABLE_KEY_CANARY", {
        value: "UNKNOWN_NONENUMERABLE_VALUE_CANARY",
        enumerable: false
    });
    const cases: Array<{
        label: string;
        patch: Record<PropertyKey, unknown>;
        forbidden: string[];
    }> = [
        {
            label: "own undefined",
            patch: { UNKNOWN_UNDEFINED_KEY_CANARY: undefined },
            forbidden: ["UNKNOWN_UNDEFINED_KEY_CANARY"]
        },
        {
            label: "mixed password",
            patch: {
                password: replacementPassword,
                UNKNOWN_MIXED_KEY_CANARY: "UNKNOWN_MIXED_VALUE_CANARY"
            },
            forbidden: [replacementPassword, "UNKNOWN_MIXED_KEY_CANARY", "UNKNOWN_MIXED_VALUE_CANARY"]
        },
        {
            label: "own __proto__",
            patch: protoPatch,
            forbidden: ["UNKNOWN_PROTO_VALUE_CANARY"]
        },
        {
            label: "own constructor",
            patch: { constructor: "UNKNOWN_CONSTRUCTOR_VALUE_CANARY" },
            forbidden: ["UNKNOWN_CONSTRUCTOR_VALUE_CANARY"]
        },
        {
            label: "own prototype",
            patch: { prototype: "UNKNOWN_PROTOTYPE_VALUE_CANARY" },
            forbidden: ["UNKNOWN_PROTOTYPE_VALUE_CANARY"]
        },
        {
            label: "non-enumerable",
            patch: nonenumerablePatch,
            forbidden: ["UNKNOWN_NONENUMERABLE_KEY_CANARY", "UNKNOWN_NONENUMERABLE_VALUE_CANARY"]
        },
        {
            label: "symbol",
            patch: { [symbolKey]: "UNKNOWN_SYMBOL_VALUE_CANARY" },
            forbidden: ["UNKNOWN_SYMBOL_KEY_CANARY", "UNKNOWN_SYMBOL_VALUE_CANARY"]
        }
    ];
    const store = new CountingStore({ password: existingPassword });
    const bus = new EventBus<ConfigEvents>();
    const events: Array<Array<{ key: string }>> = [];
    bus.on("config-changed", changes => events.push(changes));
    const captured = recordingLogger();
    const svc = new ConfigService(store, bus, captured.logger);
    let postCommitCalls = 0;

    for (const fixture of cases) {
        await assert.rejects(
            svc.update(
                fixture.patch as unknown as Partial<Config>,
                () => postCommitCalls++
            ),
            error => isFixedUnsupportedConfigPatchError(error, fixture.forbidden),
            fixture.label
        );
    }

    assert.equal(store.writes, 0);
    assert.equal(store.getConfig().password, existingPassword);
    assert.deepEqual(events, []);
    assert.deepEqual(captured.calls, []);
    assert.equal(postCommitCalls, 0);

    const recovered = await svc.update({ autoCaffeinate: true });
    assert.equal(recovered.autoCaffeinate, true, "rejected fixed patches do not poison a later accepted write");
    assert.equal(store.writes, 1);
});

test("updateFromCurrent rejects unknown builder keys and recovers the shared queue", async () => {
    class CountingStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const unknownKey = "UNKNOWN_DERIVED_KEY_CANARY";
    const unknownValue = "UNKNOWN_DERIVED_VALUE_CANARY";
    const hostilePatch: Record<string, unknown> = {};
    Object.defineProperty(hostilePatch, unknownKey, { value: unknownValue, enumerable: false });
    const store = new CountingStore();
    const bus = new EventBus<ConfigEvents>();
    const events: string[][] = [];
    bus.on("config-changed", changes => events.push(changes.map(change => change.key)));
    const captured = recordingLogger();
    const svc = new ConfigService(store, bus, captured.logger);
    let rejectedPostCommitCalls = 0;

    const rejected = svc.updateFromCurrent(
        () => hostilePatch as unknown as Partial<Config>,
        () => rejectedPostCommitCalls++
    );
    const recovered = svc.updateFromCurrent(current => ({ socketPort: current.socketPort + 1 }));

    await assert.rejects(
        rejected,
        error => isFixedUnsupportedConfigPatchError(error, [unknownKey, unknownValue])
    );
    assert.equal((await recovered).socketPort, 1235);
    assert.equal(store.writes, 1, "only the accepted queued write reaches storage");
    assert.deepEqual(events, [["socketPort"]]);
    assert.equal(rejectedPostCommitCalls, 0);
    assert.deepEqual(captured.calls, [{ message: "config changed; changed_count=1", args: [] }]);
});

test("the closed key table keeps tombstones and Zrok enablement and rejects snake_case and retired keys", async () => {
    const tokenCanary = "ACTIVE_ZROK_TOKEN_CANARY";
    const aliasTokenCanary = "ACTIVE_ZROK_ALIAS_TOKEN_CANARY";
    const bus = new EventBus<ConfigEvents>();
    const events: string[][] = [];
    bus.on("config-changed", changes => events.push(changes.map(change => change.key).sort()));
    const captured = recordingLogger();
    const svc = new ConfigService(
        new InMemoryConfigStore({ hideDockIcon: true }),
        bus,
        captured.logger
    );

    const committed = await svc.update({
        hideDockIcon: undefined,
        enableZrok: true
    });

    assert.equal(Object.hasOwn(committed, "hideDockIcon"), false, "the undefined tombstone clears the setting");
    assert.equal(committed.enableZrok, true);
    assert.deepEqual(events, [["enableZrok", "hideDockIcon"]]);

    for (const [key, value] of [
        ["zrokToken", tokenCanary],
        ["zrok_token", aliasTokenCanary],
        ["zrokToken", undefined],
        ["zrok_token", undefined],
        // The snake_case spellings older dashboards wrote are unknown keys now.
        ["enable_zrok", false],
        ["socket_port", 4321],
        ["cloudflare_ddns_zone", undefined],
        ["tutorial_is_done", true]
    ] as const) {
        const before = structuredClone(svc.get());
        await assert.rejects(
            () => svc.update({ [key]: value } as unknown as Partial<Config>),
            error => isFixedUnsupportedConfigPatchError(error, [tokenCanary, aliasTokenCanary])
        );
        assert.deepEqual(svc.get(), before, `${key}: rejection is atomic`);
    }
    assert.equal(events.length, 1, "rejected writes publish no events");
});

test("config logs report only an aggregate count before sanitizer processing", async () => {
    const captured = recordingLogger();
    const bus = new EventBus<ConfigEvents>();
    const svc = new ConfigService(new InMemoryConfigStore(), bus, captured.logger);
    const secretCanary = "CONFIG_SECRET_CANARY";

    await svc.update({ cloudflareDdnsApiToken: secretCanary, socketPort: 4321 });

    assert.deepEqual(captured.calls, [{ message: "config changed; changed_count=2", args: [] }]);
    const retained = JSON.stringify(captured.calls);
    assert.equal(retained.includes(secretCanary), false);
    assert.equal(retained.includes("cloudflareDdnsApiToken"), false);
    assert.equal(retained.includes("socketPort"), false);
});

test("a throwing aggregate logger cannot interrupt an already-durable config update", async () => {
    class CountingStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const privateCanary = "PRIVATE_CONFIG_LOGGER_CANARY /Users/private/config.json";
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let infoCalls = 0;
    const noop = (): void => undefined;
    let logger!: Logger;
    logger = {
        trace: noop,
        debug: noop,
        info: (message, ...args) => {
            calls.push({ message, args });
            infoCalls += 1;
            if (infoCalls === 1) throw new Error(privateCanary);
        },
        warn: noop,
        error: noop,
        fatal: noop,
        child: () => logger
    };
    const store = new CountingStore();
    const bus = new EventBus<ConfigEvents>();
    const events: Array<Array<{ key: string }>> = [];
    bus.on("config-changed", changes => events.push(changes));
    let postCommitCalls = 0;
    const postCommitSnapshots: Config[] = [];
    const svc = new ConfigService(store, bus, logger);

    const outcome = await svc.update(
        { socketPort: 4321 },
        committed => {
            postCommitCalls += 1;
            postCommitSnapshots.push(structuredClone(committed));
        }
    ).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error })
    );

    assert.equal(store.writes, 1, "the update reached durable storage exactly once");
    if (!outcome.ok) {
        // This is the pre-fix failure signature: logging threw after storage, so the remaining
        // already-committed publication steps were skipped and the caller received a rejection.
        assert.deepEqual(events, []);
        assert.equal(postCommitCalls, 0);
    }
    assert.equal(outcome.ok, true, "best-effort aggregate logging cannot reject a durable update");
    const committed = outcome.value;
    assert.deepEqual(committed, store.getConfig(), "the caller receives the exact committed config");
    assert.equal(committed.socketPort, 4321);
    assert.deepEqual(events, [[{ key: "socketPort" }]]);
    assert.equal(postCommitCalls, 1);
    assert.deepEqual(postCommitSnapshots, [committed]);
    assert.deepEqual(calls, [{ message: "config changed; changed_count=1", args: [] }]);
    assert.equal(
        JSON.stringify({ committed, events, postCommitSnapshots, calls }).includes(privateCanary),
        false,
        "the contained logger failure is never reflected"
    );

    const recovered = await svc.update({ autoStartMethod: "login-item" });
    assert.deepEqual(recovered, store.getConfig());
    assert.equal(store.writes, 2, "the later FIFO update reaches storage once");
    assert.equal(recovered.autoStartMethod, "login-item");
    assert.deepEqual(events, [[{ key: "socketPort" }], [{ key: "autoStartMethod" }]]);
    assert.equal(postCommitCalls, 1, "the first update's post-commit callback ran exactly once");
});

test("update rejects an invalid patch and emits nothing", async () => {
    const bus = new EventBus<ConfigEvents>();
    let emitted = 0;
    bus.on("config-changed", () => emitted++);

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // socketPort is .int().min(1).max(65535); an out-of-range value must fail schema parsing.
    await assert.rejects(() => svc.update({ socketPort: 999999 }));
    const before = structuredClone(svc.get());
    await assert.rejects(
        () => svc.update({ cloudflareDdnsZone: { marker: "CONFIG_DDNS_ZONE_REJECTION_CANARY" } } as never),
        error => error instanceof z.ZodError
    );
    for (const value of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "5",
        null,
        false,
        [5],
        { minutes: 5 }
    ]) {
        await assert.rejects(
            () => svc.update({ rcsDiscoveryMinutes: value } as never),
            error => error instanceof z.ZodError
        );
    }
    await assert.rejects(
        () => svc.update({ rcsReconcileEnabled: "true" } as never),
        error => error instanceof z.ZodError
    );
    for (const key of ["encryptComs", "autoStart"] as const) {
        await assert.rejects(
            () => svc.update({ [key]: "true" } as never),
            error => error instanceof z.ZodError
        );
    }
    await assert.rejects(
        () => svc.update({ password: `bbd_device_v1_${"A".repeat(43)}` }),
        error =>
            error instanceof z.ZodError &&
            error.issues.some(issue =>
                issue.message.includes("reserved paired-device credential format")
            )
    );
    assert.deepEqual(svc.get(), before, "malformed values cannot mutate any setting");
    assert.equal(emitted, 0, "no config-changed event on a rejected update");
});

test("proxy-service updates preserve reviewed legacy strings, null, and the clearing tombstone", async () => {
    class CountingConfigStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const accepted = [
        "",
        "Zrok",
        "Dynamic DNS",
        "lan-url",
        "cloudflare",
        "ngrok",
        null,
        undefined
    ] as const;

    for (const value of accepted) {
        const initial = value === undefined ? { proxyService: "stale-value" } : undefined;
        const store = new CountingConfigStore(initial);
        const svc = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
        const updated = await svc.update({ proxyService: value });

        assert.equal(store.writes, 1, `${String(value)} reaches storage once`);
        assert.equal(updated.proxyService, value, `${String(value)} is not remapped`);
        assert.equal(
            Object.hasOwn(updated, "proxyService"),
            value !== undefined,
            `${String(value)} preserves presence or removes the tombstone target`
        );
    }

    const derived = new ConfigService(
        new InMemoryConfigStore(),
        new EventBus<ConfigEvents>(),
        silent
    );
    await derived.updateFromCurrent(() => ({ proxyService: "LAN-URL" }));
    assert.equal(derived.get().proxyService, "LAN-URL", "current-derived writes use the same validator");

    const replacement = new ConfigService(
        new InMemoryConfigStore({ proxyService: "stale-label" }),
        new EventBus<ConfigEvents>(),
        silent
    );
    const replaced = await replacement.update({ proxyService: "Zrok" });
    assert.equal(replaced.proxyService, "Zrok", "a valid patch replaces a stale value");
});

test("malformed proxy-service values fail before storage, logs, or publication and do not poison later writes", async () => {
    class CountingConfigStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const privateCanary = "PROXY_SERVICE_PRIVATE_CANARY";
    const rejected = [42, true, [], { marker: privateCanary }] as const;

    for (const key of ["proxyService"] as const) {
        for (const value of rejected) {
            const store = new CountingConfigStore({ proxyService: "Zrok" });
            const before = structuredClone(store.getConfig());
            const bus = new EventBus<ConfigEvents>();
            let emitted = 0;
            bus.on("config-changed", () => emitted++);
            const captured = recordingLogger();
            const svc = new ConfigService(store, bus, captured.logger);
            let postCommitCalls = 0;

            await assert.rejects(
                () =>
                    svc.update(
                        { [key]: value } as unknown as Partial<Config>,
                        () => postCommitCalls++
                    ),
                error => {
                    assert.ok(error instanceof z.ZodError);
                    assert.equal(`${String(error)} ${JSON.stringify(error)}`.includes(privateCanary), false);
                    return true;
                }
            );

            assert.deepEqual(store.getConfig(), before, `${key} rejection keeps configuration unchanged`);
            assert.equal(store.writes, 0, `${key} rejection never reaches storage`);
            assert.equal(emitted, 0, `${key} rejection emits no config-changed event`);
            assert.equal(postCommitCalls, 0, `${key} rejection runs no post-commit publisher`);
            assert.deepEqual(captured.calls, [], `${key} rejection writes no config log`);

            const recovered = await svc.update({ proxyService: "lan-url" });
            assert.equal(recovered.proxyService, "lan-url");
            assert.equal(store.writes, 1, "a rejected patch does not poison the later write queue");
        }
    }

    const derivedStore = new CountingConfigStore();
    const derivedBus = new EventBus<ConfigEvents>();
    const derivedEvents: Array<Array<{ key: string }>> = [];
    derivedBus.on("config-changed", changes => derivedEvents.push(changes));
    const derived = new ConfigService(derivedStore, derivedBus, silent);
    const rejectedDerived = derived.updateFromCurrent(
        () => ({ proxyService: { marker: privateCanary } }) as unknown as Partial<Config>
    );
    const recoveredDerived = derived.update({ proxyService: "Zrok" });

    await assert.rejects(rejectedDerived, error => error instanceof z.ZodError);
    assert.equal((await recoveredDerived).proxyService, "Zrok");
    assert.equal(
        derivedStore.writes,
        1,
        "only the later queued write reaches storage after builder validation fails"
    );
    assert.deepEqual(derivedEvents, [[{ key: "proxyService" }]]);
});

test("SMB configuration accepts existing credential-free address forms without rewriting them", async () => {
    const accepted = [
        "",
        "   ",
        "smb://NAS/Backups",
        "SMB://nas:445/Backup Folder/Nightly/",
        "//nas/backups/",
        "\\\\nas\\backups\\nightly",
        "nas/backups",
        "nas",
        "smb://[2001:db8::1]/backups",
        "smb://nas/share/@archive",
        "smb://nas/%3Fencoded-path-byte"
    ];
    for (const value of accepted) {
        const expectedNormalized = normalizeCredentialFreeSmbUrl(value);
        assert.notEqual(expectedNormalized, null, `${value || "<empty>"} should be accepted`);
        const svc = new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent);
        await svc.update({ messageBackupSmbUrl: value });
        assert.equal(svc.get().messageBackupSmbUrl, value, "a safe display value is not rewritten on save");
    }
    assert.equal(normalizeCredentialFreeSmbUrl("   "), "", "space-only input is the cleared setting");
});

test("SMB configuration rejects credential and URL-side-data spellings before storage or events", async () => {
    class CountingConfigStore extends InMemoryConfigStore {
        writes = 0;

        override async setConfig(patch: Partial<Config>): Promise<Config> {
            this.writes += 1;
            return super.setConfig(patch);
        }
    }

    const privateCanary = "SMB_PRIVATE_PASSWORD_CANARY";
    const unsafeValues: unknown[] = [
        `smb://user:${privateCanary}@nas/share`,
        `//user:${privateCanary}@nas/share`,
        "smb://@nas/share",
        `smb://user%3A${privateCanary}@nas/share`,
        "smb://user%40nas/share",
        `smb://user%3A${privateCanary}%40nas/share`,
        `smb://nas/share?token=${privateCanary}`,
        `smb://nas/share#${privateCanary}`,
        `smb://nas/share\n${privateCanary}`,
        `smb://nas/share\u0000${privateCanary}`,
        "https://nas/share",
        "file:///Users/owner/backups",
        "/Users/owner/backups",
        "smb://[broken/share",
        42
    ];
    const rejected: Array<Record<string, unknown>> = unsafeValues.map(value => ({ messageBackupSmbUrl: value }));

    for (const patch of rejected) {
        const store = new CountingConfigStore({ messageBackupSmbUrl: "smb://existing/backups" });
        const before = structuredClone(store.getConfig());
        const bus = new EventBus<ConfigEvents>();
        let emitted = 0;
        bus.on("config-changed", () => emitted++);
        const captured = recordingLogger();
        const svc = new ConfigService(store, bus, captured.logger);

        await assert.rejects(
            () => svc.update(patch as Partial<Config>),
            error => {
                assert.ok(error instanceof z.ZodError);
                assert.equal(error.issues[0]?.message, "configured SMB share address is invalid");
                const retained = `${String(error)} ${JSON.stringify(error)}`;
                assert.equal(retained.includes(privateCanary), false);
                return true;
            }
        );
        assert.deepEqual(store.getConfig(), before, "a rejected address cannot mutate configuration state");
        assert.equal(store.writes, 0, "a rejected address never reaches the persistence boundary");
        assert.equal(emitted, 0, "a rejected address emits no config event");
        assert.deepEqual(captured.calls, [], "a rejected address produces no config log");
    }
});

test("replacing an old unsafe SMB URL reports only its changed key", async () => {
    const privateCanary = "SMB_OLD_EVENT_PRIVATE_CANARY";
    const bus = new EventBus<ConfigEvents>();
    let payload: Array<{ key: string }> = [];
    bus.on("config-changed", changes => (payload = changes));
    const svc = new ConfigService(
        new InMemoryConfigStore({ messageBackupSmbUrl: `smb://user:${privateCanary}@nas/share` }),
        bus,
        silent
    );

    await svc.update({ messageBackupSmbUrl: "smb://nas/safe-share" });

    assert.deepEqual(payload, [{ key: "messageBackupSmbUrl" }]);
    assert.equal(JSON.stringify(payload).includes(privateCanary), false);
});

test("sanitizeConfig suppresses unsafe SMB URLs already present in legacy configuration", () => {
    const privateCanary = "SMB_LEGACY_PRIVATE_CANARY";
    const unsafeValues = [
        `smb://user:${privateCanary}@nas/share`,
        `//user:${privateCanary}@nas/share`,
        `smb://nas/share?token=${privateCanary}`,
        `smb://nas/share#${privateCanary}`,
        `smb://nas/share\r${privateCanary}`,
        "file:///Users/owner/backups"
    ];

    for (const unsafe of unsafeValues) {
        const safe = sanitizeConfig({
            ...new InMemoryConfigStore().getConfig(),
            messageBackupSmbUrl: unsafe
        } as Config);
        assert.equal(safe.messageBackupSmbUrl, "", "the required field fails closed to unset");
        assert.equal(JSON.stringify(safe).includes(privateCanary), false);
        assert.equal(JSON.stringify(safe).includes(unsafe), false);
    }

    const ordinary = sanitizeConfig({
        ...new InMemoryConfigStore().getConfig(),
        messageBackupSmbUrl: "  SMB://Canonical-NAS:445/Backup Folder/Nightly/  "
    } as Config);
    assert.equal(ordinary.messageBackupSmbUrl, "  SMB://Canonical-NAS:445/Backup Folder/Nightly/  ");
});

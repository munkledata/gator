import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config/configSchema";
import type { ConfigService } from "../src/config/ConfigService";
import { createConsoleLogger } from "../src/core/logger";
import { composeNotifications } from "../src/notifications/composeNotifications";
import { composeRcsOutbound } from "../src/rcs/composeRcsOutbound";

const silent = createConsoleLogger("t", { level: "fatal" });
const ATTEMPT_A = "11111111-1111-4111-8111-111111111111";

test("RCS send errors use the same attempt-aware DTO for socket, webhook, and push", async () => {
    const delivered: Array<{ sink: string; event: string; dto: unknown }> = [];
    let identityReady = false;
    const outbound = composeRcsOutbound({
        enabled: () => true,
        identityReady: () => identityReady,
        emitToPhones: (event, dto) => delivered.push({ sink: "socket", event, dto }),
        webhook: {
            onEvent: async (event, dto) => {
                delivered.push({ sink: "webhook", event, dto });
            }
        },
        notify: async (event, dto) => {
            delivered.push({ sink: "push", event, dto });
        },
        logger: silent
    });
    outbound.attachSidecar({
        baseUrl: () => "http://sidecar",
        secret: "secret",
        isAvailable: () => true,
        isRunning: () => true,
        admissionGeneration: () => 1
    });
    assert.equal(outbound.isReady(), false, "a running sidecar cannot send before phone verification");
    identityReady = true;
    assert.equal(outbound.isReady(), true);

    outbound.emitSendError("temp-1", "RCS;-;chat-1", 42, false, ATTEMPT_A);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(
        delivered.map(item => item.sink),
        ["socket", "webhook", "push"]
    );
    assert.ok(delivered.every(item => item.event === "message-send-error"));
    assert.ok(
        delivered.every(item => item.dto === delivered[0]!.dto),
        "all transports receive one DTO instance"
    );
    assert.deepEqual(delivered[0]!.dto, {
        guid: "temp-1",
        tempGuid: "temp-1",
        chatGuid: "RCS;-;chat-1",
        error: 42,
        isFromMe: true,
        retryable: false,
        attemptGuid: ATTEMPT_A
    });
});

test("legacy temp-only failures remain socket/webhook only and omit attemptGuid", async () => {
    const delivered: Array<{ sink: string; dto: unknown }> = [];
    const outbound = composeRcsOutbound({
        enabled: () => true,
        identityReady: () => true,
        emitToPhones: (_event, dto) => delivered.push({ sink: "socket", dto }),
        webhook: {
            onEvent: async (_event, dto) => {
                delivered.push({ sink: "webhook", dto });
            }
        },
        notify: async (_event, dto) => {
            delivered.push({ sink: "push", dto });
        },
        logger: silent
    });

    outbound.emitSendError("legacy-temp", "RCS;-;chat-1", 1);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(
        delivered.map(item => item.sink),
        ["socket", "webhook"]
    );
    assert.equal(Object.hasOwn(delivered[0]!.dto as object, "attemptGuid"), false);
});

test("RCS send-error push requires exact messages:write authority and fails closed", async () => {
    const config = parseConfig({});
    const managedDeviceId = "managed-read-only";
    const requestedScopes: string[][] = [];
    let authorityCalls = 0;
    let providerCalls = 0;
    const notifications = composeNotifications({
        configStore: {
            getConfig: () => config,
            listDevices: async () => [
                {
                    id: managedDeviceId,
                    name: "Read-only device",
                    provider: "fcm" as const,
                    token: "private-token",
                    createdAt: 0
                }
            ],
            removeDeviceIfDeliveryTargetMatches: async () => false
        },
        configService: {} as ConfigService,
        initialConfig: config.notifications,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => undefined,
        emitConfig: () => undefined,
        logger: silent,
        fcmFetch: async () => {
            providerCalls += 1;
            throw new Error("an unauthorized device must never reach FCM");
        },
        fcmSign: () => "unused-signature",
        readPushDeviceAuthority: scopes => {
            requestedScopes.push([...scopes]);
            authorityCalls += 1;
            if (authorityCalls === 2) throw new Error("injected authority read failure");
            return {
                managedDeviceIds: new Set([managedDeviceId]),
                authorizedDeviceIds: new Set(),
                authorizedPrincipalIdsByDeviceId: new Map<string, string>()
            };
        }
    });

    const dto = {
        guid: "temp-1",
        tempGuid: "temp-1",
        chatGuid: "RCS;-;chat-1",
        error: 1,
        isFromMe: true,
        retryable: false,
        attemptGuid: ATTEMPT_A
    };
    await notifications.pushMessage("message-send-error", dto);
    await notifications.pushMessage("message-send-error", dto);

    assert.deepEqual(requestedScopes, [
        ["messages:write", "push:self"],
        ["messages:write", "push:self"]
    ]);
    assert.equal(providerCalls, 0, "read-only and unknown-authority targets receive no private DTO");
});

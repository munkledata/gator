import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { Server as SocketIOServer } from "socket.io";
import { io as connectSocketIo, type Socket } from "socket.io-client";
import { mountFastify } from "../src/api/fastifyAdapter";
import { buildFaceTimeOperations } from "../src/api/operations/facetimeOperations";
import { buildFindMyOperations, type FindMyOperationDeps } from "../src/api/operations/findmyOperations";
import { buildHandleOperations } from "../src/api/operations/handleOperations";
import { buildIcloudOperations } from "../src/api/operations/icloudOperations";
import { OperationRegistry } from "../src/api/registry";
import { mountSocket } from "../src/api/socketAdapter";
import { createConsoleLogger } from "../src/core/logger";
import type { FindMyFriend } from "../src/findmy/FindMyService";
import type { FindMyDevice } from "../src/findmy/FindMyDevicesReader";
import { MessageSender } from "../src/messaging/MessageSender";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { HelperFaceTimeLinkCreator } from "../src/private-api/FaceTimeLinkCreator";
import { HelperFaceTimeCallStarter } from "../src/private-api/FaceTimeCallStarter";
import { HelperFaceTimeCallAnswerer, HelperFaceTimeCallLeaver } from "../src/private-api/FaceTimeCallController";
import { HelperIMessageAvailabilityReader } from "../src/private-api/IMessageAvailabilityReader";
import type {
    EventHandler,
    PrivateApiTransport,
    TransportRequest,
    TransportResponse
} from "../src/private-api/PrivateApiTransport";

const PASSWORD = "pw";
const LOCAL_TOKEN = "local-token";
const logger = createConsoleLogger("apple-public-adapter-test", { level: "fatal" });
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface OperationScenario {
    name: string;
    method: "GET" | "POST";
    url: string;
    socketInput: unknown;
    httpPayload?: Record<string, unknown>;
}

interface WireEnvelope {
    status: number;
    message: string;
    data?: unknown;
    error?: Record<string, unknown>;
}

class DisconnectedTransport implements PrivateApiTransport {
    isConnectedCalls = 0;
    readonly requests: TransportRequest[] = [];

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return {};
    }

    isConnected(): boolean {
        this.isConnectedCalls += 1;
        return false;
    }

    onEvent(_handler: EventHandler): void {}

    async stop(): Promise<void> {}
}

function listenLoopback(server: HttpServer): Promise<string> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
            server.off("error", reject);
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("Apple public operation test server did not bind a TCP port"));
                return;
            }
            resolve(`http://127.0.0.1:${address.port}`);
        });
    });
}

function connectPasswordSocket(baseUrl: string): Promise<Socket> {
    const socket = connectSocketIo(baseUrl, {
        auth: { password: PASSWORD },
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"]
    });
    return new Promise((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            socket.off("connect", onConnect);
            socket.off("connect_error", onError);
        };
        const onConnect = (): void => {
            cleanup();
            resolve(socket);
        };
        const onError = (error: Error): void => {
            cleanup();
            socket.disconnect();
            reject(error);
        };
        const timeout = setTimeout(
            () => onError(new Error("Apple public operation Socket.IO connection timed out")),
            5_000
        );
        socket.once("connect", onConnect);
        socket.once("connect_error", onError);
        socket.connect();
    });
}

function callSocket(socket: Socket, event: string, input: unknown): Promise<WireEnvelope> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`${event} Socket.IO acknowledgement timed out`)), 5_000);
        socket.emit(event, input, (response: unknown) => {
            clearTimeout(timeout);
            resolve(response as WireEnvelope);
        });
    });
}

async function callHttp(app: FastifyInstance, scenario: OperationScenario): Promise<WireEnvelope> {
    const response = await app.inject({
        method: scenario.method,
        url: scenario.url,
        headers: { authorization: `Bearer ${PASSWORD}` },
        ...(scenario.httpPayload === undefined ? {} : { payload: scenario.httpPayload })
    });
    const envelope = response.json() as WireEnvelope;
    assert.equal(response.statusCode, envelope.status, `${scenario.name} HTTP status matches its envelope`);
    return envelope;
}

function normalizeInternalError(
    envelope: WireEnvelope,
    forbiddenText: readonly string[]
): {
    normalized: WireEnvelope;
    requestId: string;
} {
    assert.deepEqual(Object.keys(envelope).sort(), ["error", "message", "status"]);
    assert.equal(envelope.status, 500);
    assert.equal(envelope.message, "Server Error");
    assert.ok(envelope.error);
    assert.deepEqual(Object.keys(envelope.error).sort(), ["message", "requestId", "retryable", "type"]);
    assert.equal(envelope.error["type"], "internal_error");
    assert.equal(envelope.error["message"], "an internal server error occurred");
    assert.equal(envelope.error["retryable"], false);
    const requestId = envelope.error["requestId"];
    assert.ok(typeof requestId === "string");
    assert.match(requestId, REQUEST_ID_RE);
    const rendered = JSON.stringify(envelope);
    for (const text of forbiddenText) assert.equal(rendered.includes(text), false);
    return {
        normalized: {
            status: envelope.status,
            message: envelope.message,
            error: {
                type: envelope.error["type"],
                message: envelope.error["message"],
                retryable: envelope.error["retryable"]
            }
        },
        requestId
    };
}

test("Apple public operations traverse real HTTP and Socket.IO adapters without live host effects", async () => {
    const messagesTransport = new DisconnectedTransport();
    const faceTimeTransport = new DisconnectedTransport();
    let appleScriptCalls = 0;
    const appleScriptRunner: AppleScriptRunner = {
        run: async () => {
            appleScriptCalls += 1;
            return "";
        }
    };
    const sender = new MessageSender(messagesTransport, new AppleScriptFallback(appleScriptRunner, logger), logger);
    const faceTimeLinkIdempotency = new IdempotencyCache<unknown>();
    const retiredOperations = [
        ...buildHandleOperations({
            imessageAvailability: new HelperIMessageAvailabilityReader(messagesTransport)
        }),
        ...buildIcloudOperations({ sender }),
        ...buildFaceTimeOperations({
            linkCreator: new HelperFaceTimeLinkCreator(faceTimeTransport, false),
            callStarter: new HelperFaceTimeCallStarter(faceTimeTransport, false),
            callAnswerer: new HelperFaceTimeCallAnswerer(faceTimeTransport, false),
            callLeaver: new HelperFaceTimeCallLeaver(faceTimeTransport, false),
            idempotency: faceTimeLinkIdempotency
        })
    ];

    const cachedFriends: FindMyFriend[] = [
        {
            handle: "cached-friend@example.test",
            coordinates: [39.7392, -104.9903],
            longAddress: "Denver, Colorado",
            shortAddress: "Denver",
            title: "Cached Friend",
            lastUpdated: 1_700_000_000_000,
            last_updated: 1_700_000_000_000
        }
    ];
    const refreshedFriends: FindMyFriend[] = [
        {
            handle: "refreshed-friend@example.test",
            coordinates: [40.015, -105.2705],
            longAddress: "Boulder, Colorado",
            shortAddress: "Boulder",
            title: "Refreshed Friend",
            lastUpdated: 1_700_000_001_000,
            last_updated: 1_700_000_001_000
        }
    ];
    const devices: FindMyDevice[] = [
        {
            name: "Test iPhone",
            deviceModel: "iPhone15,2",
            batteryLevel: 0.75,
            coordinates: [39.7, -104.9],
            address: { label: "Device Lab" },
            id: "device-1",
            batteryStatus: "high",
            locationTimestamp: 1_700_000_002_000,
            horizontalAccuracy: 4,
            isInaccurate: false,
            isOld: false
        }
    ];
    const items: FindMyDevice[] = [
        {
            name: "Test Keys",
            deviceModel: null,
            batteryLevel: null,
            coordinates: [39.8, -105],
            address: { label: "Item Lab" },
            id: "item-1",
            batteryStatus: null,
            locationTimestamp: 1_700_000_003_000,
            horizontalAccuracy: 7,
            isInaccurate: false,
            isOld: true
        }
    ];
    const itemGroups = [
        {
            name: "Everyday Carry",
            role: { emoji: "🔑", name: "Keys" },
            items: ["item-1"]
        }
    ];
    const findMyCalls = {
        getFriends: 0,
        refreshFriends: 0,
        devices: 0,
        items: 0,
        itemGroups: 0,
        launcher: 0
    };
    const findMy = {
        getFriends: () => {
            findMyCalls.getFriends += 1;
            return structuredClone(cachedFriends);
        },
        refreshFriends: async () => {
            findMyCalls.refreshFriends += 1;
            return structuredClone(refreshedFriends);
        }
    } as unknown as FindMyOperationDeps["findmy"];
    const deviceReader = {
        read: async () => {
            findMyCalls.devices += 1;
            return structuredClone(devices);
        }
    } as unknown as FindMyOperationDeps["devices"];
    const itemReader = {
        read: async () => {
            findMyCalls.items += 1;
            return structuredClone(items);
        }
    } as unknown as FindMyOperationDeps["items"];
    const itemGroupsReader = {
        read: async () => {
            findMyCalls.itemGroups += 1;
            return structuredClone(itemGroups);
        }
    } as unknown as FindMyOperationDeps["itemGroups"];
    const launcher = {
        refresh: async () => {
            findMyCalls.launcher += 1;
            return true;
        }
    } as unknown as NonNullable<FindMyOperationDeps["launcher"]>;
    const publicFindMyOperations = buildFindMyOperations({
        findmy: findMy,
        devices: deviceReader,
        items: itemReader,
        itemGroups: itemGroupsReader,
        launcher
    }).filter(operation => !operation.path?.startsWith("/api/v1/admin/"));
    const operations = [...retiredOperations, ...publicFindMyOperations];
    const expectedOperationNames = [
        "answer-facetime-call",
        "check-imessage-availability",
        "create-facetime-link",
        "get-findmy-devices",
        "get-findmy-friends",
        "get-findmy-item-groups",
        "get-findmy-items",
        "icloud-account-info",
        "icloud-set-alias",
        "leave-facetime-call",
        "refresh-findmy-devices",
        "refresh-findmy-friends",
        "refresh-findmy-items",
        "start-facetime-call"
    ];
    assert.deepEqual(operations.map(operation => operation.name).sort(), expectedOperationNames);
    assert.equal(operations.length, 14);
    assert.equal(
        operations.every(operation => operation.auth === true),
        true
    );
    assert.equal(
        operations.every(operation => operation.adminOnly !== true),
        true
    );
    assert.equal(
        operations.every(operation => operation.outputSchema !== undefined),
        true
    );

    const registry = new OperationRegistry().registerAll(operations);
    const app = Fastify();
    mountFastify(app, registry, {
        logger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN },
        allowLocalAdmin: true
    });
    const socketHttpServer = createServer();
    const socketServer = new SocketIOServer(socketHttpServer);
    mountSocket(socketServer, registry, {
        logger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN }
    });
    let socket: Socket | undefined;

    const privateHandle = "PRIVATE_HANDLE_ADAPTER_CANARY_71d2@example.invalid";
    const privateAlias = "PRIVATE_ICLOUD_ALIAS_CANARY_f91e@example.invalid";
    const privateUuid = "01234567-89ab-cdef-0123-456789abcdef";
    const privateRecipient = "private-facetime-recipient-928b@example.invalid";
    const privateLinkTempGuid = "PRIVATE_FACETIME_LINK_TEMP_GUID_CANARY_d11c";
    const privateCallTempGuid = "PRIVATE_FACETIME_CALL_TEMP_GUID_CANARY_a19e";
    const privateAnswerTempGuid = "PRIVATE_FACETIME_ANSWER_TEMP_GUID_CANARY_b20f";
    const privateLeaveTempGuid = "PRIVATE_FACETIME_LEAVE_TEMP_GUID_CANARY_c31a";
    const privateInputs = [
        privateHandle,
        privateAlias,
        privateUuid,
        privateRecipient,
        privateLinkTempGuid,
        privateCallTempGuid,
        privateAnswerTempGuid,
        privateLeaveTempGuid
    ];
    const availabilityScenario: OperationScenario = {
        name: "check-imessage-availability",
        method: "POST",
        url: "/api/v1/handle/availability/imessage",
        httpPayload: { address: privateHandle },
        socketInput: { address: privateHandle }
    };
    const retiredScenarios: OperationScenario[] = [
        {
            name: "icloud-account-info",
            method: "GET",
            url: "/api/v1/icloud/account",
            socketInput: {}
        },
        {
            name: "icloud-set-alias",
            method: "POST",
            url: "/api/v1/icloud/account/alias",
            httpPayload: { alias: privateAlias },
            socketInput: { alias: privateAlias }
        }
    ];
    const publicFindMyScenarios: Array<OperationScenario & { expected: WireEnvelope }> = [
        {
            name: "get-findmy-friends",
            method: "GET",
            url: "/api/v1/findmy/friends",
            socketInput: {},
            expected: { status: 200, message: "Success", data: { friends: cachedFriends } }
        },
        {
            name: "refresh-findmy-friends",
            method: "POST",
            url: "/api/v1/findmy/friends/refresh",
            httpPayload: {},
            socketInput: {},
            expected: { status: 200, message: "Success", data: { friends: refreshedFriends } }
        },
        {
            name: "get-findmy-devices",
            method: "GET",
            url: "/api/v1/findmy/devices",
            socketInput: {},
            expected: { status: 200, message: "Success", data: { devices } }
        },
        {
            name: "get-findmy-items",
            method: "GET",
            url: "/api/v1/findmy/items",
            socketInput: {},
            expected: { status: 200, message: "Success", data: { items } }
        },
        {
            name: "get-findmy-item-groups",
            method: "GET",
            url: "/api/v1/findmy/item-groups",
            socketInput: {},
            expected: { status: 200, message: "Success", data: { itemGroups } }
        },
        {
            name: "refresh-findmy-devices",
            method: "POST",
            url: "/api/v1/findmy/devices/refresh",
            httpPayload: {},
            socketInput: {},
            expected: { status: 200, message: "Success", data: { devices } }
        },
        {
            name: "refresh-findmy-items",
            method: "POST",
            url: "/api/v1/findmy/items/refresh",
            httpPayload: {},
            socketInput: {},
            expected: { status: 200, message: "Success", data: { items } }
        }
    ];

    try {
        socket = await connectPasswordSocket(await listenLoopback(socketHttpServer));

        const fixedInternalError = {
            status: 500,
            message: "Server Error",
            error: {
                type: "internal_error",
                message: "an internal server error occurred",
                retryable: false
            }
        };
        const fixedAvailabilityUnavailable = {
            status: 503,
            message: "Service Unavailable",
            error: {
                type: "imessage_availability_unavailable",
                message: "iMessage availability lookup is temporarily unavailable",
                retryable: true
            }
        };
        const availabilityHttp = await callHttp(app, availabilityScenario);
        const availabilitySocket = await callSocket(
            socket,
            availabilityScenario.name,
            availabilityScenario.socketInput
        );
        assert.deepEqual(availabilityHttp, fixedAvailabilityUnavailable);
        assert.deepEqual(availabilitySocket, fixedAvailabilityUnavailable);
        assert.equal(JSON.stringify(availabilityHttp).includes(privateHandle), false);
        assert.equal(JSON.stringify(availabilitySocket).includes(privateHandle), false);

        for (const scenario of [
            {
                name: "availability query-only rejection",
                method: "POST" as const,
                url: `/api/v1/handle/availability/imessage?address=${encodeURIComponent(privateHandle)}`,
                httpPayload: {},
                socketInput: {}
            },
            {
                name: "availability query-override rejection",
                method: "POST" as const,
                url: `/api/v1/handle/availability/imessage?address=${encodeURIComponent(privateHandle)}`,
                httpPayload: { address: "body-only@example.invalid" },
                socketInput: {}
            }
        ]) {
            const rejected = await callHttp(app, scenario);
            assert.equal(rejected.status, 400);
            assert.equal(rejected.error?.["type"], "validation");
            assert.equal(JSON.stringify(rejected).includes(privateHandle), false);
            assert.equal(JSON.stringify(rejected).includes("body-only@example.invalid"), false);
        }

        for (const scenario of retiredScenarios) {
            const http = normalizeInternalError(await callHttp(app, scenario), privateInputs);
            const socketResult = normalizeInternalError(
                await callSocket(socket, scenario.name, scenario.socketInput),
                privateInputs
            );
            assert.deepEqual(http.normalized, fixedInternalError, `${scenario.name} HTTP fails closed exactly`);
            assert.deepEqual(
                socketResult.normalized,
                fixedInternalError,
                `${scenario.name} Socket.IO fails closed exactly`
            );
            assert.deepEqual(socketResult.normalized, http.normalized, `${scenario.name} adapters are equivalent`);
            assert.notEqual(
                http.requestId,
                socketResult.requestId,
                `${scenario.name} failures have independent request IDs`
            );
        }
        const linkResponse = await callHttp(app, {
            name: "create-facetime-link",
            method: "POST",
            url: "/api/v1/facetime/link",
            httpPayload: { tempGuid: privateLinkTempGuid },
            socketInput: {}
        });
        assert.equal(linkResponse.status, 503);
        assert.equal(linkResponse.error?.["type"], "idempotency_persistence_unavailable");
        assert.equal(linkResponse.error?.["retryable"], true);
        assert.equal(JSON.stringify(linkResponse).includes(privateLinkTempGuid), false);
        const callResponse = await callHttp(app, {
            name: "start-facetime-call",
            method: "POST",
            url: "/api/v1/facetime/call",
            httpPayload: { address: privateRecipient, video: true, tempGuid: privateCallTempGuid },
            socketInput: {}
        });
        assert.equal(callResponse.status, 503);
        assert.equal(callResponse.error?.["type"], "idempotency_persistence_unavailable");
        assert.equal(callResponse.error?.["retryable"], true);
        assert.equal(JSON.stringify(callResponse).includes(privateRecipient), false);
        assert.equal(JSON.stringify(callResponse).includes(privateCallTempGuid), false);
        for (const [action, tempGuid] of [
            ["answer", privateAnswerTempGuid],
            ["leave", privateLeaveTempGuid]
        ] as const) {
            const controlResponse = await callHttp(app, {
                name: `${action}-facetime-call`,
                method: "POST",
                url: `/api/v1/facetime/call/${action}`,
                httpPayload: { callUuid: privateUuid, tempGuid },
                socketInput: {}
            });
            assert.equal(controlResponse.status, 503);
            assert.equal(controlResponse.error?.["type"], "idempotency_persistence_unavailable");
            assert.equal(JSON.stringify(controlResponse).includes(privateUuid), false);
            assert.equal(JSON.stringify(controlResponse).includes(tempGuid), false);
            assert.equal(registry.get(`${action}-facetime-call`)?.restOnly, true);
        }
        for (const retiredPath of [`/api/v1/facetime/${privateUuid}/answer`, `/api/v1/facetime/${privateUuid}/leave`]) {
            const retired = await app.inject({
                method: "POST",
                url: retiredPath,
                headers: { authorization: `Bearer ${PASSWORD}` },
                payload: {}
            });
            assert.equal(retired.statusCode, 404, "the broad path-parameter call controls stay removed");
        }
        assert.equal(
            registry.get("start-facetime-call")?.restOnly,
            true,
            "the call-start operation is intentionally REST-only"
        );
        assert.equal(messagesTransport.isConnectedCalls, 6);
        assert.equal(faceTimeTransport.isConnectedCalls, 0);
        assert.deepEqual(messagesTransport.requests, [], "retired Messages helper operations never dispatch");
        assert.deepEqual(faceTimeTransport.requests, [], "disabled narrow FaceTime operations never dispatch");
        assert.equal(appleScriptCalls, 0, "retired compatibility queries and controls never use Messages AppleScript");

        for (const scenario of publicFindMyScenarios) {
            const http = await callHttp(app, scenario);
            const socketResult = await callSocket(socket, scenario.name, scenario.socketInput);
            assert.deepEqual(http, scenario.expected, `${scenario.name} HTTP returns its exact reviewed shape`);
            assert.deepEqual(
                socketResult,
                scenario.expected,
                `${scenario.name} Socket.IO returns its exact reviewed shape`
            );
            assert.deepEqual(socketResult, http, `${scenario.name} adapters are byte-shape equivalent`);
        }
        assert.deepEqual(findMyCalls, {
            getFriends: 2,
            refreshFriends: 2,
            devices: 4,
            items: 4,
            itemGroups: 2,
            launcher: 4
        });
    } finally {
        faceTimeLinkIdempotency.close();
        socket?.disconnect();
        await new Promise<void>(resolve => socketServer.close(() => resolve()));
        await app.close();
    }
});

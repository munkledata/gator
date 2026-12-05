import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConsoleLogger } from "../src/core/logger";
import { createMessagingGateway } from "../src/messaging/MessagingGateway";
import { RcsSender, RcsSendError, type RcsSidecarSource } from "../src/rcs/RcsSender";
import { rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsMapping";
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";

const logger = createConsoleLogger("messaging-gateway-test", { level: "fatal" });
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const STALE_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;

function successfulFetch(calls: string[]): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push(String(url));
        const body = JSON.parse(String(init?.body)) as { tmpID: string };
        return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }), {
            status: 200,
            headers: { "content-type": "application/json" }
        });
    }) as typeof fetch;
}

test("an admitted RCS send cannot cross a sender stop and restart", async () => {
    const calls: string[] = [];
    let source: RcsSidecarSource = { baseUrl: () => "http://phone-a", secret: "secret-a" };
    const sender = new RcsSender({ source: () => source, logger, fetchImpl: successfulFetch(calls) });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH
    });

    const oldAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
        text: "old"
    });
    assert.equal(oldAdmission.kind, "ready");
    await sender.stop();

    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(calls, [], "a stopped sender must reject its previously issued closure");

    source = { baseUrl: () => "http://phone-b", secret: "secret-b" };
    sender.start();

    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(calls, [], "the old closure must not POST to the replacement phone");

    const currentAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-b", PROVIDER_EPOCH),
        text: "new"
    });
    assert.equal(currentAdmission.kind, "ready");
    if (currentAdmission.kind === "ready") await currentAdmission.dispatch();
    assert.deepEqual(calls, ["http://phone-b/send"]);
});

test("an admitted RCS send independently rechecks live enablement and readiness", async () => {
    for (const gateToClose of ["enabled", "ready"] as const) {
        const calls: string[] = [];
        let enabled = true;
        let ready = true;
        const sender = new RcsSender({
            source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
            logger,
            fetchImpl: successfulFetch(calls)
        });
        const gateway = createMessagingGateway({
            imessageTransport: () => {
                throw new Error("unexpected iMessage transport");
            },
            rcsTransport: () => sender,
            rcsEnabled: () => enabled,
            rcsReady: () => ready,
            rcsProviderEpoch: () => PROVIDER_EPOCH
        });

        const admission = gateway.admitTextSend({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            text: "old"
        });
        assert.equal(admission.kind, "ready");
        if (gateToClose === "enabled") enabled = false;
        else ready = false;

        await assert.rejects(
            admission.kind === "ready" ? admission.dispatch() : Promise.resolve(),
            (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched",
            gateToClose
        );
        assert.deepEqual(calls, [], gateToClose);
    }
});

test("legacy and stale-epoch chat ids are unavailable before any sidecar send", () => {
    const calls: string[] = [];
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: successfulFetch(calls)
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH
    });

    for (const chatGuid of ["RCS;-;legacy", rcsChatGuid("conversation-a", STALE_PROVIDER_EPOCH)]) {
        assert.deepEqual(gateway.admitTextSend({ chatGuid, text: "blocked" }), {
            kind: "unavailable",
            reason: "rcs-bridge-unavailable"
        });
    }
    assert.deepEqual(calls, []);
});

test("an admitted send cannot cross a provider-epoch replacement", async () => {
    const calls: string[] = [];
    let providerEpoch = PROVIDER_EPOCH;
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: successfulFetch(calls)
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => providerEpoch
    });
    const admission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
        text: "blocked"
    });
    assert.equal(admission.kind, "ready");

    providerEpoch = STALE_PROVIDER_EPOCH;
    await assert.rejects(admission.kind === "ready" ? admission.dispatch() : Promise.resolve());
    assert.deepEqual(calls, []);
});

test("an admitted RCS send cannot cross a replacement sidecar child", async () => {
    const calls: string[] = [];
    let child = "a";
    let childGeneration = 1;
    const source: RcsSidecarSource = {
        baseUrl: () => `http://phone-${child}`,
        secret: "secret",
        admissionGeneration: () => childGeneration
    };
    const sender = new RcsSender({ source: () => source, logger, fetchImpl: successfulFetch(calls) });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH
    });
    const oldAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
        text: "old"
    });
    assert.equal(oldAdmission.kind, "ready");

    child = "b";
    childGeneration += 1;
    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(calls, []);

    const freshAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-b", PROVIDER_EPOCH),
        text: "new"
    });
    assert.equal(freshAdmission.kind, "ready");
    if (freshAdmission.kind === "ready") await freshAdmission.dispatch();
    assert.deepEqual(calls, ["http://phone-b/send"]);
});

test("a send that lost its answer on the old child does not hold back the replacement", async () => {
    const calls: string[] = [];
    let childGeneration = 1;
    let rejectTransport = true;
    const source: RcsSidecarSource = {
        baseUrl: () => "http://sidecar",
        secret: "secret",
        admissionGeneration: () => childGeneration
    };
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push(String(url));
        if (rejectTransport) throw new TypeError("synthetic ambiguous transport loss");
        const body = JSON.parse(String(init?.body)) as { tmpID: string };
        return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }));
    }) as typeof fetch;
    const sender = new RcsSender({ source: () => source, logger, fetchImpl });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH
    });
    const oldAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
        text: "old"
    });
    assert.equal(oldAdmission.kind, "ready");
    await assert.rejects(oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve());

    // The next child starts: the sidecar's counter moves and nothing else needs resuming.
    childGeneration += 1;
    rejectTransport = false;
    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    const freshAdmission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-b", PROVIDER_EPOCH),
        text: "new"
    });
    assert.equal(freshAdmission.kind, "ready");
    if (freshAdmission.kind === "ready") await freshAdmission.dispatch();
    assert.equal(calls.length, 2, "one ambiguous A attempt and one successful B attempt were physically started");
});

test("a replacement child is not held back by a request the old child has not answered", async () => {
    let childGeneration = 1;
    let fetchCount = 0;
    let answerOldChild!: () => void;
    const source: RcsSidecarSource = {
        baseUrl: () => "http://sidecar",
        secret: "secret",
        admissionGeneration: () => childGeneration
    };
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCount += 1;
        const body = JSON.parse(String(init?.body)) as { tmpID: string };
        const success = new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }));
        if (fetchCount === 1) {
            return await new Promise<Response>(resolve => {
                answerOldChild = () => resolve(success);
            });
        }
        return success;
    }) as typeof fetch;
    const sender = new RcsSender({ source: () => source, logger, fetchImpl });

    const oldChildSend = sender.sendText("conversation-a", "old", "tmp-old");
    await new Promise<void>(resolve => setImmediate(resolve));
    childGeneration += 1;

    assert.equal(sender.captureAdmission() !== undefined, true);
    assert.equal((await sender.sendText("conversation-b", "new", "tmp-new")).tmpID, "tmp-new");
    assert.equal(fetchCount, 2);

    // The old child's late answer is still the truth about the request it was sent, so its caller
    // learns the outcome instead of an unknown one.
    answerOldChild();
    assert.equal((await oldChildSend).tmpID, "tmp-old");
});

test("new-chat cannot cache or send after its conversation lookup crosses a sidecar child", async () => {
    const calls: string[] = [];
    const cached: string[] = [];
    let child = "a";
    let childGeneration = 1;
    let announceLookup!: () => void;
    let releaseLookup!: (response: Response) => void;
    const lookupStarted = new Promise<void>(resolve => {
        announceLookup = resolve;
    });
    const lookupResponse = new Promise<Response>(resolve => {
        releaseLookup = resolve;
    });
    const source: RcsSidecarSource = {
        baseUrl: () => `http://phone-${child}`,
        secret: "secret",
        admissionGeneration: () => childGeneration
    };
    const fetchImpl = (async (url: string | URL | Request) => {
        calls.push(String(url));
        announceLookup();
        return lookupResponse;
    }) as typeof fetch;
    const sender = new RcsSender({ source: () => source, logger, fetchImpl });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        cacheRcsConversation: conversation => cached.push(conversation.conversationID)
    });
    const admission = gateway.admitNewChat({
        addresses: ["+15550001111"],
        message: "hello",
        service: "RCS",
        providerEpoch: PROVIDER_EPOCH
    });
    assert.equal(admission.kind, "ready");
    const dispatch = admission.kind === "ready" ? admission.dispatch() : Promise.resolve({ guid: "" });
    await lookupStarted;

    child = "b";
    childGeneration += 1;
    releaseLookup(
        new Response(
            JSON.stringify({
                conversationID: "conversation-a",
                type: "RCS",
                name: "",
                participants: ["+15550001111"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 0,
                unread: false,
                providerEpoch: PROVIDER_EPOCH
            }),
            { status: 200 }
        )
    );

    await assert.rejects(
        dispatch,
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(cached, []);
    assert.deepEqual(calls, ["http://phone-a/conversations"]);
});

test("staged RCS media rechecks live readiness after its delayed file load", async () => {
    const calls: string[] = [];
    let enabled = true;
    let ready = true;
    let announceLoader!: () => void;
    let releaseLoader!: (data: string) => void;
    const loaderStarted = new Promise<void>(resolve => {
        announceLoader = resolve;
    });
    const loader = new Promise<string>(resolve => {
        releaseLoader = resolve;
    });
    const source: RcsSidecarSource = { baseUrl: () => "http://phone-a", secret: "secret-a" };
    const sender = new RcsSender({
        source: () => source,
        logger,
        fetchImpl: successfulFetch(calls)
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => enabled,
        rcsReady: () => ready,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined }
    });
    const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
    assert.equal(admission.kind, "ready");
    assert.equal(admission.kind === "ready" ? admission.transport : "", "rcs");
    if (admission.kind !== "ready" || admission.transport !== "rcs") return;

    const attempt = admission.dispatch({
        name: "photo.jpg",
        mimeType: "image/jpeg",
        encodedBytes: 4,
        loadDataBase64: () => {
            announceLoader();
            return loader;
        }
    });
    await loaderStarted;
    ready = false;
    releaseLoader("QQ==");

    await assert.rejects(
        attempt.outcome,
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    await attempt.preparation;
    assert.deepEqual(calls, []);
});

test("maximum provider chat IDs reach RCS unchanged and oversized encoded IDs never dispatch", async () => {
    const conversationID = "📱".repeat(256);
    const calls: string[] = [];
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://synthetic-sidecar", secret: "synthetic" }),
        logger,
        fetchImpl: (async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as { conversationID: string; tmpID: string };
            calls.push(body.conversationID);
            return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }));
        }) as typeof fetch
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage fallback");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH
    });
    const oversized = `RCS;-;g1.${PROVIDER_EPOCH}.${Buffer.from(conversationID + "a").toString("base64url")}`;
    assert.deepEqual(gateway.admitTextSend({ chatGuid: oversized, text: "test" }), {
        kind: "unavailable",
        reason: "rcs-bridge-unavailable"
    });
    assert.deepEqual(calls, []);
    const accepted = gateway.admitTextSend({ chatGuid: rcsChatGuid(conversationID, PROVIDER_EPOCH), text: "test" });
    assert.equal(accepted.kind, "ready");
    if (accepted.kind === "ready") await accepted.dispatch();
    assert.deepEqual(calls, [conversationID]);
});

/** A sidecar stub that records each request's tmpID. */
function recordingFetch(tmpIds: string[]): typeof fetch {
    return (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { tmpID: string };
        tmpIds.push(body.tmpID);
        return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }), {
            status: 200,
            headers: { "content-type": "application/json" }
        });
    }) as typeof fetch;
}

function tmpIdGateway(tmpIds: string[], mint: (input: { conversationId: string; correlation: string }) => string | undefined) {
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: recordingFetch(tmpIds)
    });
    const minted: Array<{ providerEpoch: string; conversationId: string; correlation: string }> = [];
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined },
        mintRcsTmpId: input => {
            minted.push(input);
            return mint(input);
        }
    });
    return { gateway, minted };
}

/** The UUID tmp id a test's cache stub mints as its `n`th one. */
const uuidTmpId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("an RCS text send carries the cache's UUID tmp id, or its envelope when none is minted", async () => {
    const tmpIds: string[] = [];
    let mint: () => string | undefined = () => uuidTmpId(7);
    const { gateway, minted } = tmpIdGateway(tmpIds, () => mint());
    const send = async (tempGuid: string): Promise<void> => {
        const admission = gateway.admitTextSend({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            text: "hi",
            tempGuid,
            clientAttemptGeneration: 1
        });
        assert.equal(admission.kind, "ready");
        if (admission.kind === "ready") await admission.dispatch();
    };

    await send("temp-uuid");
    assert.equal(tmpIds[0], uuidTmpId(7));
    assert.equal(minted[0]?.providerEpoch, PROVIDER_EPOCH);
    assert.equal(minted[0]?.conversationId, "conversation-a");
    assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "temp-uuid");

    mint = () => undefined;
    await send("temp-envelope");
    assert.equal(parseRcsAttemptCorrelation(tmpIds[1])?.tempGuid, "temp-envelope");

    mint = () => {
        throw new Error("cache unavailable");
    };
    await send("temp-throws");
    assert.equal(parseRcsAttemptCorrelation(tmpIds[2])?.tempGuid, "temp-throws", "a failing cache never blocks a send");
});

test("an RCS inline reply names its target to the sidecar, and a target outside the pairing sends nothing", async () => {
    const bodies: Array<{ replyToMessageID?: string }> = [];
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { tmpID: string; replyToMessageID?: string };
            bodies.push(body);
            return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }), {
                status: 200,
                headers: { "content-type": "application/json" }
            });
        }) as typeof fetch
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined }
    });
    const admit = (selectedMessageGuid?: string) =>
        gateway.admitTextSend({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            text: "on my way",
            tempGuid: "temp-reply",
            clientAttemptGeneration: 1,
            ...(selectedMessageGuid !== undefined ? { selectedMessageGuid, partIndex: 0 } : {})
        });

    const reply = admit(rcsMessageGuid("message-original", PROVIDER_EPOCH));
    assert.equal(reply.kind, "ready");
    if (reply.kind === "ready") await reply.dispatch();
    assert.equal(bodies[0]?.replyToMessageID, "message-original");

    const plain = admit();
    if (plain.kind === "ready") await plain.dispatch();
    assert.equal(Object.hasOwn(bodies[1] ?? {}, "replyToMessageID"), false);

    assert.equal(admit(rcsMessageGuid("message-original", STALE_PROVIDER_EPOCH)).kind, "unavailable");
    assert.equal(admit("iMessage-guid-0001").kind, "unavailable");
    assert.equal(bodies.length, 2);
});

test("an RCS send keeps its envelope when the cache answers with anything but a UUID tmp id", async () => {
    // Google's short shape included: Gator mints only UUIDs now.
    for (const answer of ["", "not-a-tmp-id", "tmp_123", "tmp_000000000007"]) {
        const tmpIds: string[] = [];
        const { gateway } = tmpIdGateway(tmpIds, () => answer);
        const admission = gateway.admitTextSend({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            text: "hi",
            tempGuid: "temp-shape",
            clientAttemptGeneration: 1
        });
        assert.equal(admission.kind, "ready");
        if (admission.kind === "ready") await admission.dispatch();
        assert.equal(parseRcsAttemptCorrelation(tmpIds[0])?.tempGuid, "temp-shape", JSON.stringify(answer));
    }
});

test("an RCS picture send carries the cache's UUID tmp id", async () => {
    const tmpIds: string[] = [];
    const { gateway, minted } = tmpIdGateway(tmpIds, () => uuidTmpId(8));
    const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
    assert.equal(admission.kind === "ready" ? admission.transport : "", "rcs");
    if (admission.kind !== "ready" || admission.transport !== "rcs") return;

    const attempt = admission.dispatch({
        name: "photo.jpg",
        mimeType: "image/jpeg",
        encodedBytes: 4,
        tempGuid: "temp-picture",
        clientAttemptGeneration: 1,
        loadDataBase64: async () => "QQ=="
    });
    await attempt.outcome;
    await attempt.preparation;
    assert.deepEqual(tmpIds, [uuidTmpId(8)]);
    assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "temp-picture");
});

// ---- when each send path mints its tmp id, and when a failed file send looks for its copy ----

/**
 * A gateway whose cache logs each mint and each look for a stored copy in one list with the sidecar
 * requests, so a test can see which comes first. `reply` answers each request (by path) with an
 * HTTP status.
 */
function recordingGateway(
    reply: (path: string) => number = () => 200,
    extra: Partial<Parameters<typeof createMessagingGateway>[0]> = {}
) {
    const events: string[] = [];
    const minted: Array<{ conversationId: string }> = [];
    let next = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body)) as { tmpID?: string };
        events.push(body.tmpID === undefined ? path : `${path} ${body.tmpID}`);
        const status = reply(path);
        if (path === "/conversations") {
            return new Response(
                JSON.stringify({
                    conversationID: "conv-new",
                    type: "RCS",
                    name: "",
                    participants: ["+15555550100"],
                    isGroup: false,
                    lastMessageSnippet: "",
                    lastMessageTimestampMs: 0,
                    unread: false,
                    providerEpoch: PROVIDER_EPOCH
                }),
                { status }
            );
        }
        return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }), { status });
    }) as typeof fetch;
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined },
        mintRcsTmpId: input => {
            next += 1;
            const tmpId = uuidTmpId(next);
            minted.push({ conversationId: input.conversationId });
            events.push(`mint ${tmpId}`);
            return tmpId;
        },
        rcsCopyStored: tmpId => {
            events.push(`copy? ${tmpId}`);
            return false;
        },
        ...extra
    });
    return { gateway, events, minted };
}

const T1 = uuidTmpId(1);
const T2 = uuidTmpId(2);
const T3 = uuidTmpId(3);

test("an RCS text send mints its tmp id just before its hand-off", async () => {
    let status = 200;
    const { gateway, events, minted } = recordingGateway(() => status);
    const send = async (): Promise<void> => {
        const admission = gateway.admitTextSend({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            text: "Lunch at noon?",
            tempGuid: "temp-text",
            clientAttemptGeneration: 1
        });
        assert.equal(admission.kind, "ready");
        if (admission.kind === "ready") await admission.dispatch();
    };

    await send();
    assert.deepEqual(events, [`mint ${T1}`, `/send ${T1}`]);
    assert.deepEqual(minted[0], { conversationId: "conversation-a" });

    status = 500;
    await assert.rejects(send());
    assert.deepEqual(events.slice(2), [`mint ${T2}`, `/send ${T2}`], "a text's failure is the app's own answer");
});

test("the first text of a new RCS chat mints its tmp id in the new conversation", async () => {
    let sendStatus = 200;
    let lookupStatus = 200;
    const { gateway, events, minted } = recordingGateway(path => (path === "/send" ? sendStatus : lookupStatus));
    const create = async (): Promise<void> => {
        const admission = gateway.admitNewChat({
            addresses: ["+15555550100"],
            message: "hello there",
            service: "RCS",
            providerEpoch: PROVIDER_EPOCH,
            tempGuid: "temp-new-chat",
            clientAttemptGeneration: 1
        });
        assert.equal(admission.kind, "ready");
        if (admission.kind === "ready") await admission.dispatch();
    };

    await create();
    assert.deepEqual(events, ["/conversations", `mint ${T1}`, `/send ${T1}`]);
    assert.deepEqual(minted[0], { conversationId: "conv-new" });

    sendStatus = 500;
    await assert.rejects(create());
    assert.deepEqual(events.slice(3), ["/conversations", `mint ${T2}`, `/send ${T2}`]);

    lookupStatus = 500;
    await assert.rejects(create());
    assert.deepEqual(events.slice(6), ["/conversations"], "no conversation, no send, nothing minted");
});

test("a JSON RCS file send mints its tmp id before its hand-off, and a failed send looks for its copy", async () => {
    let status = 200;
    let busy = false;
    const { gateway, events, minted } = recordingGateway(() => status, {
        mediaDispatchGate: {
            acquire: () => {
                if (busy) throw new Error("rcs_dispatch_busy");
                return () => undefined;
            }
        }
    });
    const send = async (): Promise<void> => {
        const admission = gateway.admitAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
        assert.equal(admission.kind, "ready");
        if (admission.kind === "ready") {
            // The JSON route names the caption `subject`.
            await admission.dispatch({ name: "photo.jpg", dataBase64: "QQ==", subject: "caption" });
        }
    };

    await send();
    assert.deepEqual(events, [`mint ${T1}`, `/send-media ${T1}`]);
    assert.deepEqual(minted[0], { conversationId: "conversation-a" });

    busy = true;
    await assert.rejects(send(), /rcs_dispatch_busy/);
    assert.deepEqual(events.slice(2), [`mint ${T2}`, `copy? ${T2}`], "refused as busy, so it never reached gator-rcs");

    busy = false;
    status = 500;
    await assert.rejects(send());
    assert.deepEqual(events.slice(4), [`mint ${T3}`, `/send-media ${T3}`, `copy? ${T3}`]);
});

test("a streamed RCS upload mints its tmp id before its file is read", async () => {
    const { gateway, events, minted } = recordingGateway();
    let releaseFile!: (data: string) => void;
    const fileRead = new Promise<string>(resolve => {
        releaseFile = resolve;
    });
    const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
    assert.equal(admission.kind === "ready" ? admission.transport : "", "rcs");
    if (admission.kind !== "ready" || admission.transport !== "rcs") return;

    const attempt = admission.dispatch({
        name: "clip.mov",
        mimeType: "video/quicktime",
        encodedBytes: 4,
        loadDataBase64: () => fileRead
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, [`mint ${T1}`], "minted before the file is read");
    releaseFile("QQ==");
    await attempt.outcome;
    await attempt.preparation;
    assert.deepEqual(events, [`mint ${T1}`, `/send-media ${T1}`]);
    assert.deepEqual(minted[0], { conversationId: "conversation-a" });
});

/** An idempotency owner that lets a file send answer the app at its hand-off and finish in the background. */
const backgroundOwner = () => ({
    attemptGuid: "88888888-8888-4888-8888-888888888888",
    retainRejection: () => undefined,
    retainSuccessFor: () => undefined,
    deferSettlement: () => ({
        confirmSuccess: () => undefined,
        provenNotDispatched: () => undefined,
        retainOutcomeUnknown: () => undefined
    })
});

test("a file sent in the background whose send fails looks for its copy before the app hears of the failure", async () => {
    const reported: string[] = [];
    const { gateway, events } = recordingGateway(() => 500, {
        onRcsSendError: tempGuid => {
            events.push(`send-error ${tempGuid}`);
            reported.push(tempGuid);
        }
    });
    const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
    if (admission.kind !== "ready" || admission.transport !== "rcs") throw new Error("expected an RCS admission");
    const settlementOwner = backgroundOwner();
    const attempt = admission.dispatch(
        {
            name: "photo.png",
            mimeType: "image/png",
            encodedBytes: 4,
            text: "see this",
            tempGuid: "temp-background",
            clientAttemptGeneration: 2,
            loadDataBase64: async () => "QQ=="
        },
        settlementOwner
    );
    // The app is answered once the file is handed over; the send itself fails afterwards.
    assert.equal((await attempt.outcome).guid, "temp-background");
    for (let turn = 0; turn < 50 && reported.length === 0; turn++) {
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.deepEqual(events, [`mint ${T1}`, `/send-media ${T1}`, `copy? ${T1}`, "send-error temp-background"]);
});

// ---- the tmp ids in the RCS cache, as Google's copies arrive ----

/** Google's copy of one of our sends in conversation-a, as the listener stores it. */
const copyFrame = (messageID: string, text: string, tmpID?: string): RcsSidecarMessage => ({
    messageID,
    conversationID: "conversation-a",
    providerEpoch: PROVIDER_EPOCH,
    phoneID: "phone-A",
    sender: "me",
    senderIsMe: true,
    text,
    timestampMs: Date.now(),
    type: "RCS",
    status: "sent",
    statusRaw: "OUTGOING_COMPLETE",
    isOld: false,
    attachments: [],
    ...(tmpID === undefined ? {} : { tmpID })
});

/**
 * A gateway whose tmp ids are minted in a real RCS cache bound to phone-A, as production wires it.
 * `reply` answers each sidecar request (by path) with an HTTP status, and may store a copy first;
 * it gets the tmpID the request carries.
 */
function withCachedGateway(
    reply: (path: string, store: RcsCacheStore, tmpID: string) => number | Promise<number>,
    fn: (gateway: ReturnType<typeof createMessagingGateway>, store: RcsCacheStore) => Promise<void>,
    extra: Partial<Parameters<typeof createMessagingGateway>[0]> = {}
): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-gateway-tmp-ids-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { tmpID: string };
            const status = await reply(new URL(String(url)).pathname, store, body.tmpID);
            return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }), { status });
        }) as typeof fetch
    });
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined },
        mintRcsTmpId: input => store.mintOutboundTmpId(input),
        rcsCopyStored: tmpId => store.outboundCopyStored(tmpId),
        ...extra
    });
    return fn(gateway, store).finally(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
}

async function sendText(
    gateway: ReturnType<typeof createMessagingGateway>,
    text: string,
    clientAttemptGeneration: number
): Promise<void> {
    const admission = gateway.admitTextSend({
        chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
        text,
        tempGuid: "temp-app",
        clientAttemptGeneration
    });
    assert.equal(admission.kind, "ready");
    if (admission.kind === "ready") await admission.dispatch();
}

test("Google's copy that arrives before the send call returns already finds its send's tmp id", async () => {
    let linkedDuringSend: number | undefined;
    await withCachedGateway(
        (_path, store, tmpID) => {
            // The copy, carrying the tmp id back, reaches bbd while gator-rcs is still answering.
            store.upsertMessage(copyFrame("m-early", "Already here", tmpID));
            linkedDuringSend = store.getOutboundAttempt("m-early", "phone-A")?.clientAttemptGeneration;
            return 200;
        },
        async gateway => {
            await sendText(gateway, "Already here", 1);
            assert.equal(linkedDuringSend, 1);
        }
    );
});

test("each attempt's copy links to that attempt, and a copy without our tmp id to none, whatever its words", async () => {
    let status = 500;
    const sent: string[] = [];
    await withCachedGateway(
        (_path, _store, tmpID) => {
            sent.push(tmpID);
            return status;
        },
        async (gateway, store) => {
            await assert.rejects(sendText(gateway, "Running late", 1));
            status = 200;
            await sendText(gateway, "Running late", 2);
            const [failedTmpId, retryTmpId] = sent;
            store.upsertMessage(copyFrame("m-retry", "Running late", retryTmpId));
            // Google got the failed attempt after all (a 500 does not prove it never left).
            store.upsertMessage(copyFrame("m-late", "Running late", failedTmpId));
            // The same words typed in Google Messages on the phone: no tmp id of ours.
            store.upsertMessage(copyFrame("m-phone", "Running late"));
            const generation = (messageID: string) => store.getOutboundAttempt(messageID, "phone-A")?.clientAttemptGeneration;
            assert.equal(generation("m-retry"), 2, "the attempt the app is waiting for");
            assert.equal(generation("m-late"), 1, "the attempt it was sent as, never the retry");
            assert.equal(store.getOutboundAttempt("m-phone", "phone-A"), undefined);
        }
    );
});

test("a file whose copy is stored before its background send failed is reported failed only if it never left", async () => {
    for (const { failure, carriesTmpId, text, reported } of [
        // A 504, a timeout or a lost answer: Google's copy, carrying the send's tmp id back, shows the
        // file got there, and the app already shows it as sent. Its words do not matter: a picture's
        // own copy has none, and its caption's copy has the caption.
        { failure: "unknown", carriesTmpId: true, text: "", reported: [] },
        { failure: "unknown", carriesTmpId: true, text: "see this", reported: [] },
        // A copy without our tmp id is some other message of ours, so the failure is reported.
        { failure: "unknown", carriesTmpId: false, text: "", reported: ["temp-photo"] },
        // A refused connection proves the file never left.
        { failure: "refused", carriesTmpId: true, text: "", reported: ["temp-photo"] }
    ]) {
        const errors: string[] = [];
        const diagnosed: boolean[] = [];
        const label = `${failure}, ${carriesTmpId ? "with" : "without"} the tmp id, ${JSON.stringify(text)}`;
        await withCachedGateway(
            (_path, store, tmpID) => {
                // Google's copy (its file not listed yet) is stored while gator-rcs is still answering.
                store.upsertMessage(copyFrame("m-photo", text, carriesTmpId ? tmpID : undefined));
                if (failure === "refused") {
                    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
                }
                return 504;
            },
            async (gateway, store) => {
                const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
                if (admission.kind !== "ready" || admission.transport !== "rcs") throw new Error("expected an RCS admission");
                const attempt = admission.dispatch(
                    {
                        name: "photo.jpg",
                        mimeType: "image/jpeg",
                        encodedBytes: 4,
                        text: "see this",
                        tempGuid: "temp-photo",
                        clientAttemptGeneration: 1,
                        loadDataBase64: async () => "QQ==",
                        onBackgroundSendError: (_error, retryable) => diagnosed.push(retryable)
                    },
                    backgroundOwner()
                );
                assert.equal((await attempt.outcome).guid, "temp-photo", "the app is answered at the hand-off");
                for (let turn = 0; turn < 50 && diagnosed.length === 0; turn++) {
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                assert.deepEqual(diagnosed, [failure === "refused"], "the send failed in the background");
                assert.equal(
                    store.getOutboundAttempt("m-photo", "phone-A")?.tempGuid,
                    carriesTmpId ? "temp-photo" : undefined,
                    `only a copy carrying the tmp id takes the app's bubble (${label})`
                );
                assert.deepEqual(errors, reported, label);
            },
            { onRcsSendError: tempGuid => errors.push(tempGuid) }
        );
    }
});

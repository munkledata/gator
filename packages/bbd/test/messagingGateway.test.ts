import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConsoleLogger } from "../src/core/logger";
import { createMessagingGateway } from "../src/messaging/MessagingGateway";
import { RcsSender, RcsSendError, type RcsSidecarSource } from "../src/rcs/RcsSender";
import { rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsMapping";
import { parseRcsAttemptCorrelation, type RcsSendContent } from "../src/rcs/rcsAttemptCorrelation";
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

test("an admitted RCS send cannot migrate onto a later sender generation", async () => {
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
    assert.equal(await sender.pauseAndDrain(), true);

    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(calls, [], "a paused generation must reject its previously issued closure");

    source = { baseUrl: () => "http://phone-b", secret: "secret-b" };
    await sender.resumeAfterPause();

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

test("verified replacement recovery clears only the dead child's unpair-safety poison", async () => {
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
    assert.equal(await sender.pauseAndDrain(), false, "the ambiguous dead-child attempt blocks destructive cleanup");

    childGeneration += 1;
    rejectTransport = false;
    await sender.resumeAfterVerifiedReplacement();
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
    assert.equal(await sender.pauseAndDrain(), true, "verified replacement owns a clean unpair-safety generation");
    assert.equal(calls.length, 2, "one ambiguous A attempt and one successful B attempt were physically started");
});

test("verified replacement recovery is not wedged by a dead child's cancellation-ignoring request", async () => {
    let childGeneration = 1;
    let fetchCount = 0;
    const source: RcsSidecarSource = {
        baseUrl: () => "http://sidecar",
        secret: "secret",
        admissionGeneration: () => childGeneration
    };
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCount += 1;
        if (fetchCount === 1) return await new Promise<Response>(() => undefined);
        const body = JSON.parse(String(init?.body)) as { tmpID: string };
        return new Response(JSON.stringify({ status: "SUCCESS", tmpID: body.tmpID, type: "RCS" }));
    }) as typeof fetch;
    const sender = new RcsSender({ source: () => source, logger, fetchImpl });

    const deadChildSend = sender.sendText("conversation-a", "old", "tmp-old");
    await new Promise<void>(resolve => setImmediate(resolve));
    const deadChildDrain = sender.pauseAndDrain();
    childGeneration += 1;

    await sender.resumeAfterVerifiedReplacement();
    assert.equal(await deadChildDrain, false, "the superseded generation releases its existing pause waiter");
    await assert.rejects(
        deadChildSend,
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_outcome_unknown"
    );
    assert.equal(sender.captureAdmission() !== undefined, true);
    assert.equal((await sender.sendText("conversation-b", "new", "tmp-new")).tmpID, "tmp-new");
    assert.equal(fetchCount, 2);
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

function shortIdGateway(tmpIds: string[], mint: (input: { conversationId: string; correlation: string }) => string | undefined) {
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
        mintRcsShortTmpId: input => {
            minted.push(input);
            return mint(input);
        }
    });
    return { gateway, minted };
}

test("an RCS reaction is noted for the own-reactor lesson before it reaches gator-rcs", async () => {
    const order: string[] = [];
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: (async (url: string | URL | Request) => {
            order.push(`fetch ${new URL(String(url)).pathname}`);
            return new Response(JSON.stringify({ ok: true, success: true }), {
                status: 200,
                headers: { "content-type": "application/json" }
            });
        }) as typeof fetch
    });
    let note: (input: unknown) => void = input => order.push(`note ${JSON.stringify(input)}`);
    const gateway = createMessagingGateway({
        imessageTransport: () => {
            throw new Error("unexpected iMessage transport");
        },
        rcsTransport: () => sender,
        rcsEnabled: () => true,
        rcsReady: () => true,
        rcsProviderEpoch: () => PROVIDER_EPOCH,
        mediaDispatchGate: { acquire: () => () => undefined },
        noteRcsSentReaction: input => note(input)
    });
    const react = (reactionType: string) =>
        gateway.sendReaction({
            chatGuid: rcsChatGuid("conversation-a", PROVIDER_EPOCH),
            messageGuid: rcsMessageGuid("message-a", PROVIDER_EPOCH),
            reactionType
        });

    assert.equal((await react("-like")).kind, "performed");
    assert.deepEqual(order, [
        `note ${JSON.stringify({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conversation-a",
            messageId: "message-a",
            emoji: "👍",
            action: "remove"
        })}`,
        "fetch /send-reaction"
    ]);

    note = () => {
        throw new Error("cache unavailable");
    };
    assert.equal((await react("love")).kind, "performed", "a failing note never blocks the reaction");
    assert.equal(order.at(-1), "fetch /send-reaction");
});

test("an RCS text send carries the cache's short tmp id, or its envelope when none is minted", async () => {
    const tmpIds: string[] = [];
    let mint: () => string | undefined = () => "tmp_000000000007";
    const { gateway, minted } = shortIdGateway(tmpIds, () => mint());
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

    await send("temp-short");
    assert.equal(tmpIds[0], "tmp_000000000007");
    assert.equal(minted[0]?.providerEpoch, PROVIDER_EPOCH);
    assert.equal(minted[0]?.conversationId, "conversation-a");
    assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "temp-short");

    mint = () => undefined;
    await send("temp-envelope");
    assert.equal(parseRcsAttemptCorrelation(tmpIds[1])?.tempGuid, "temp-envelope");

    mint = () => {
        throw new Error("cache unavailable");
    };
    await send("temp-throws");
    assert.equal(parseRcsAttemptCorrelation(tmpIds[2])?.tempGuid, "temp-throws", "a failing cache never blocks a send");
});

test("an RCS send keeps its envelope when the cache answers with anything but a short tmp id", async () => {
    for (const answer of ["", "not-a-tmp-id", "tmp_123"]) {
        const tmpIds: string[] = [];
        const { gateway } = shortIdGateway(tmpIds, () => answer);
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

test("an RCS picture send carries the cache's short tmp id", async () => {
    const tmpIds: string[] = [];
    const { gateway, minted } = shortIdGateway(tmpIds, () => "tmp_000000000008");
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
    assert.deepEqual(tmpIds, ["tmp_000000000008"]);
    assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "temp-picture");
});


// ---- send records: what each send carries, for linking Google's copy of the message ----

/**
 * A gateway whose cache logs each mint, open and close in one list with the sidecar requests, so a
 * test can see which comes first. `reply` answers each request (by path) with an HTTP status.
 */
function recordingGateway(
    reply: (path: string) => number = () => 200,
    extra: Partial<Parameters<typeof createMessagingGateway>[0]> = {}
) {
    const events: string[] = [];
    const minted: Array<{ conversationId: string; content: RcsSendContent }> = [];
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
        mintRcsShortTmpId: input => {
            next += 1;
            const tmpId = `tmp_${String(next).padStart(12, "0")}`;
            minted.push({ conversationId: input.conversationId, content: input.content });
            events.push(`mint ${tmpId}`);
            return tmpId;
        },
        openRcsSendRecord: tmpId => events.push(`open ${tmpId}`),
        closeRcsSendRecord: tmpId => {
            events.push(`close ${tmpId}`);
            return false;
        },
        ...extra
    });
    return { gateway, events, minted };
}

const T1 = "tmp_000000000001";
const T2 = "tmp_000000000002";

test("an RCS text send records its words, open from the mint just before its hand-off, and a failed send closes it", async () => {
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
    assert.deepEqual(events, [`mint ${T1}`, `/send ${T1}`], "a text's record opens when it is minted");
    assert.deepEqual(minted[0], { conversationId: "conversation-a", content: { text: "Lunch at noon?" } });

    status = 500;
    await assert.rejects(send());
    assert.deepEqual(events.slice(2), [`mint ${T2}`, `/send ${T2}`, `close ${T2}`]);
});

test("the first text of a new RCS chat records its words, and a failed send closes its record", async () => {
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
    assert.deepEqual(minted[0], { conversationId: "conv-new", content: { text: "hello there" } });

    sendStatus = 500;
    await assert.rejects(create());
    assert.deepEqual(events.slice(3), ["/conversations", `mint ${T2}`, `/send ${T2}`, `close ${T2}`]);

    lookupStatus = 500;
    await assert.rejects(create());
    assert.deepEqual(events.slice(7), ["/conversations"], "no conversation, no send, nothing recorded");
});

test("a JSON RCS file send records its caption and kind, opens only at its hand-off, and a failed send closes it", async () => {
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
    assert.deepEqual(events, [`mint ${T1}`, `open ${T1}`, `/send-media ${T1}`]);
    assert.deepEqual(minted[0], {
        conversationId: "conversation-a",
        content: { text: "caption", mimeType: "image/jpeg" }
    });

    busy = true;
    await assert.rejects(send(), /rcs_dispatch_busy/);
    assert.deepEqual(events.slice(3), [`mint ${T2}`, `close ${T2}`], "refused as busy, so it never opened");

    busy = false;
    status = 500;
    await assert.rejects(send());
    assert.deepEqual(events.slice(5), [
        "mint tmp_000000000003",
        "open tmp_000000000003",
        "/send-media tmp_000000000003",
        "close tmp_000000000003"
    ]);
});

test("a streamed RCS upload records its text and declared type, and opens only once its file has been read", async () => {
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
    assert.deepEqual(events, [`mint ${T1}`], "minted before the file is read, but not open yet");
    releaseFile("QQ==");
    await attempt.outcome;
    await attempt.preparation;
    assert.deepEqual(events, [`mint ${T1}`, `open ${T1}`, `/send-media ${T1}`]);
    assert.deepEqual(minted[0], { conversationId: "conversation-a", content: { text: "", mimeType: "video/quicktime" } });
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

test("a file sent in the background closes its record when the hand-off fails, before the app hears of it", async () => {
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
    assert.deepEqual(events, [`mint ${T1}`, `open ${T1}`, `/send-media ${T1}`, `close ${T1}`, "send-error temp-background"]);
});

// ---- the records in the RCS cache, as Google's copies arrive ----

/** Google's copy of one of our sends in conversation-a, as the listener stores it. */
const copyFrame = (messageID: string, text: string): RcsSidecarMessage => ({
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
    attachments: []
});

/**
 * A gateway that records its sends in a real RCS cache bound to phone-A, as production wires it.
 * `reply` answers each sidecar request (by path) with an HTTP status, and may store a copy first.
 */
function withCachedGateway(
    reply: (path: string, store: RcsCacheStore) => number | Promise<number>,
    fn: (gateway: ReturnType<typeof createMessagingGateway>, store: RcsCacheStore) => Promise<void>,
    extra: Partial<Parameters<typeof createMessagingGateway>[0]> = {}
): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-gateway-records-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://phone-a", secret: "secret-a" }),
        logger,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { tmpID: string };
            const status = await reply(new URL(String(url)).pathname, store);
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
        mintRcsShortTmpId: input => store.mintOutboundTmpId(input),
        openRcsSendRecord: tmpId => store.openOutboundSendRecord(tmpId),
        closeRcsSendRecord: tmpId => store.closeOutboundSendRecord(tmpId),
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

test("Google's copy that arrives before the send call returns finds its send already recorded and open", async () => {
    let linkedDuringSend: number | undefined;
    await withCachedGateway(
        (_path, store) => {
            // The copy reaches bbd while gator-rcs is still answering the send.
            store.upsertMessage(copyFrame("m-early", "Already here"));
            linkedDuringSend = store.getOutboundAttempt("m-early", "phone-A")?.clientAttemptGeneration;
            return 200;
        },
        async gateway => {
            await sendText(gateway, "Already here", 1);
            assert.equal(linkedDuringSend, 1);
        }
    );
});

test("a send that failed never takes a later copy, so the app's retry gets the copy", async () => {
    let status = 500;
    await withCachedGateway(
        () => status,
        async (gateway, store) => {
            await assert.rejects(sendText(gateway, "Running late", 1));
            status = 200;
            await sendText(gateway, "Running late", 2);
            store.upsertMessage(copyFrame("m-retry", "Running late"));
            assert.deepEqual(
                {
                    tempGuid: store.getOutboundAttempt("m-retry", "phone-A")?.tempGuid,
                    generation: store.getOutboundAttempt("m-retry", "phone-A")?.clientAttemptGeneration
                },
                { tempGuid: "temp-app", generation: 2 },
                "the attempt the app is waiting for, not the one it saw fail"
            );
        }
    );
});

test("a copy never takes a file that has not been handed to gator-rcs yet", async () => {
    await withCachedGateway(
        () => 200,
        async (gateway, store) => {
            const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a", PROVIDER_EPOCH));
            if (admission.kind !== "ready" || admission.transport !== "rcs") throw new Error("expected an RCS admission");
            let releaseFile!: (data: string) => void;
            const attempt = admission.dispatch({
                name: "photo.jpg",
                mimeType: "image/jpeg",
                encodedBytes: 4,
                text: "Look",
                tempGuid: "temp-photo",
                clientAttemptGeneration: 1,
                loadDataBase64: () =>
                    new Promise<string>(resolve => {
                        releaseFile = resolve;
                    })
            });
            await new Promise<void>(resolve => setImmediate(resolve));
            // Same words, no file yet: an earlier picture's copy, or one typed on the phone.
            store.upsertMessage(copyFrame("m-before", "Look"));
            assert.equal(store.getOutboundAttempt("m-before", "phone-A"), undefined);
            releaseFile("QQ==");
            await attempt.outcome;
            store.upsertMessage(copyFrame("m-after", "Look"));
            assert.equal(store.getOutboundAttempt("m-after", "phone-A")?.tempGuid, "temp-photo");
        }
    );
});

test("a file whose copy took its record before its background send failed is reported failed only if it never left", async () => {
    for (const { failure, reported } of [
        // A 504, a timeout or a lost answer: Google's copy shows the file got there, and the app
        // already shows it as sent.
        { failure: "unknown", reported: [] },
        // A refused connection proves the file never left, so the copy was another message.
        { failure: "refused", reported: ["temp-photo"] }
    ]) {
        const errors: string[] = [];
        const diagnosed: boolean[] = [];
        await withCachedGateway(
            (_path, store) => {
                // Google's copy (its file not listed yet) is stored while gator-rcs is still answering.
                store.upsertMessage(copyFrame("m-photo", "see this"));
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
                assert.equal(store.getOutboundAttempt("m-photo", "phone-A")?.tempGuid, "temp-photo");
                assert.deepEqual(errors, reported, failure);
            },
            { onRcsSendError: tempGuid => errors.push(tempGuid) }
        );
    }
});

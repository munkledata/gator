import assert from "node:assert/strict";
import { test } from "node:test";
import { createConsoleLogger } from "../src/core/logger";
import { createMessagingGateway } from "../src/messaging/MessagingGateway";
import { RcsSender, RcsSendError, type RcsSidecarSource } from "../src/rcs/RcsSender";
import { rcsChatGuid } from "../src/rcs/rcsMapping";
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";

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


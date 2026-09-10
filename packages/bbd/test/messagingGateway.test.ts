import assert from "node:assert/strict";
import { test } from "node:test";
import { createConsoleLogger } from "../src/core/logger";
import { createMessagingGateway } from "../src/messaging/MessagingGateway";
import { RcsSender, RcsSendError, type RcsSidecarSource } from "../src/rcs/RcsSender";
import { rcsChatGuid } from "../src/rcs/rcsMapping";

const logger = createConsoleLogger("messaging-gateway-test", { level: "fatal" });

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
        rcsReady: () => true
    });

    const oldAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-a"), text: "old" });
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

    const currentAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-b"), text: "new" });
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
            rcsReady: () => ready
        });

        const admission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-a"), text: "old" });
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
        rcsReady: () => true
    });
    const oldAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-a"), text: "old" });
    assert.equal(oldAdmission.kind, "ready");

    child = "b";
    childGeneration += 1;
    await assert.rejects(
        oldAdmission.kind === "ready" ? oldAdmission.dispatch() : Promise.resolve(),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
    assert.deepEqual(calls, []);

    const freshAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-b"), text: "new" });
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
        rcsReady: () => true
    });
    const oldAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-a"), text: "old" });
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
    const freshAdmission = gateway.admitTextSend({ chatGuid: rcsChatGuid("conversation-b"), text: "new" });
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
        cacheRcsConversation: conversation => cached.push(conversation.conversationID)
    });
    const admission = gateway.admitNewChat({
        addresses: ["+15550001111"],
        message: "hello",
        service: "RCS"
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
                unread: false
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
        mediaDispatchGate: { acquire: () => () => undefined }
    });
    const admission = gateway.admitStagedAttachmentSend(rcsChatGuid("conversation-a"));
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

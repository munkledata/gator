import { test } from "node:test";
import assert from "node:assert/strict";
import { RepairSnapshotError, RepairSnapshotFence } from "../src/recovery/RepairSnapshotFence";

const epoch = "00000000-0000-4000-8000-000000000001";
const otherEpoch = "00000000-0000-4000-8000-000000000002";

function fixture() {
    let head = "7";
    let providerEpoch = epoch;
    let dataVersion = 1;
    let checkpointReads = 0;
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => dataVersion,
        readConfigAuthority: () => ({ generation: "test", revision: 1 }),
        prepareDeletionLedger: () => undefined,
        readDeletionAuthority: () => ({ epoch, head: 0n }),
        readRcsEnabled: () => true,
        messageState: {
            prepare: () => undefined,
            authority: () => ({ ledgerEpoch: epoch, providerEpoch, head, headHash: "a".repeat(64) }),
            checkpoint: () => { checkpointReads += 1; return `test-checkpoint-${head}`; }
        }
    });
    return {
        fence,
        changeSource: () => { dataVersion += 1; },
        changeProvider: () => { providerEpoch = otherEpoch; },
        append: () => { head = "8"; },
        checkpointReads: () => checkpointReads
    };
}

test("provider repair permits Apple-only recovery while RCS is active, retaining the exact checkpoint", () => {
    const { fence, checkpointReads } = fixture();
    assert.throws(() => fence.begin("owner"), (error: unknown) =>
        error instanceof RepairSnapshotError && error.type === "repair_snapshot_rcs_active");
    const begin = fence.beginProvider("owner");
    assert.equal(begin.provider, "imessage");
    assert.equal(begin.checkpoint, "test-checkpoint-7");
    assert.equal(fence.providerForPage("owner", begin.token), "imessage");
    fence.preparePage("owner", begin.token)();
    const finish = fence.finishProvider("owner", begin.token);
    assert.equal(finish.checkpoint, begin.checkpoint);
    assert.equal(checkpointReads(), 1, "finish must never mint a newer cursor");
    assert.throws(() => fence.finishProvider("owner", begin.token));
});

test("provider repair refuses changed source, provider and event boundary", () => {
    for (const mutation of ["changeSource", "changeProvider", "append"] as const) {
        const state = fixture();
        const begin = state.fence.beginProvider("owner");
        state.fence.preparePage("owner", begin.token)();
        state[mutation]();
        assert.throws(() => state.fence.finishProvider("owner", begin.token), (error: unknown) =>
            error instanceof RepairSnapshotError && error.type === "repair_snapshot_changed");
    }
});

test("provider leases reject wrong owners, legacy finish and incomplete page work", () => {
    const { fence } = fixture();
    const begin = fence.beginProvider("owner");
    assert.throws(() => fence.providerForPage("other", begin.token));
    assert.throws(() => fence.finish("owner", begin.token));
    const unbound = fence.beginProvider("owner");
    assert.throws(() => fence.finishProvider("owner", unbound.token));
    const inFlight = fence.beginProvider("owner");
    fence.preparePage("owner", inFlight.token);
    assert.throws(() => fence.finishProvider("owner", inFlight.token));
});

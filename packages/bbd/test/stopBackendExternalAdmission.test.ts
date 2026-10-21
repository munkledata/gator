import { test } from "node:test";
import assert from "node:assert/strict";
import type { Service } from "../src/core/lifecycle";
import { stopBackendExternalAdmission } from "../src/bootstrap/stopBackendExternalAdmission";

const recordingService = (name: string, order: string[]): Service => ({
    name,
    start() {},
    stop() {
        order.push(name);
    }
});

test("shutdown closes the RCS media line before any listener starts draining", async () => {
    const order: string[] = [];
    await stopBackendExternalAdmission({
        urlPreview: recordingService("preview", order),
        rcsMediaDispatch: {
            close() {
                order.push("media-line");
            }
        },
        listeners: [recordingService("http", order), recordingService("tls", order)]
    });
    assert.deepEqual(order, ["media-line", "preview", "http", "tls"]);
});

test("a media line that fails to close still lets every listener stop, then reports it", async () => {
    const order: string[] = [];
    await assert.rejects(
        stopBackendExternalAdmission({
            urlPreview: recordingService("preview", order),
            rcsMediaDispatch: {
                close() {
                    throw new Error("injected close failure");
                }
            },
            listeners: [recordingService("http", order)]
        }),
        /did not close/
    );
    assert.deepEqual(order, ["preview", "http"]);
});

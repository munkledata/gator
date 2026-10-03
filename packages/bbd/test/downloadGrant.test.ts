import assert from "node:assert/strict";
import { test } from "node:test";
import {
    DOWNLOAD_GRANT_QUERY_PARAMETER,
    DOWNLOAD_GRANT_TARGETS,
    DOWNLOAD_GRANT_TTL_SECONDS,
    DownloadGrantService,
    isValidDownloadGrantResourceId,
    type DownloadGrantRequest,
    type DownloadGrantTarget,
    type IssuedDownloadGrant
} from "../src/api/downloadGrant";

import { rcsAttachmentGuid, rcsChatGuid } from "../src/rcs/rcsProviderIdentity";

const NOW = 1_800_000_000_000;
const ORIGIN = "https://server.example";
const RESOURCE_ID = "resource-123";
const INACTIVE_ERROR_MESSAGE = "Download grant service is inactive.";

const EXPECTED_PATHS: Record<DownloadGrantTarget, string> = {
    "attachment-download": "/api/v1/attachment/resource-123/download",
    "attachment-metadata": "/api/v1/attachment/resource-123/metadata",
    "rcs-attachment-download": "/api/v1/rcs/attachment/resource-123/download",
    "contact-avatar": "/api/v1/contact/resource-123/avatar",
    "chat-background": "/api/v1/chat/resource-123/background"
};

function key(seed = 1): Uint8Array {
    return Uint8Array.from({ length: 32 }, (_value, index) => (seed + index) & 0xff);
}

function service(options: { seed?: number; now?: () => number; ttlSeconds?: number } = {}): DownloadGrantService {
    return new DownloadGrantService({
        key: key(options.seed),
        now: options.now ?? (() => NOW),
        ttlSeconds: options.ttlSeconds
    });
}

function requestFor(
    grants: DownloadGrantService,
    target: DownloadGrantTarget,
    resourceId = RESOURCE_ID,
    method = "GET"
): { issued: IssuedDownloadGrant; request: DownloadGrantRequest; token: string } {
    const issued = grants.issue(target, resourceId);
    const parsed = new URL(issued.url, ORIGIN);
    const route = DOWNLOAD_GRANT_TARGETS[target];
    const token = parsed.searchParams.get(DOWNLOAD_GRANT_QUERY_PARAMETER);
    assert.ok(token);
    return {
        issued,
        token,
        request: {
            method,
            routePattern: route.routePattern,
            params: { [route.parameterName]: resourceId },
            query: { [DOWNLOAD_GRANT_QUERY_PARAMETER]: token }
        }
    };
}

test("all five targets issue exact same-origin relative URLs with no reusable credential", () => {
    const grants = service();

    for (const target of Object.keys(DOWNLOAD_GRANT_TARGETS) as DownloadGrantTarget[]) {
        const { issued, request, token } = requestFor(grants, target);
        const parsed = new URL(issued.url, ORIGIN);

        assert.equal(issued.url.startsWith("/"), true, `${target} is relative to the current server`);
        assert.equal(issued.url.startsWith("//"), false, `${target} cannot select another host`);
        assert.equal(parsed.origin, ORIGIN);
        assert.equal(parsed.pathname, EXPECTED_PATHS[target]);
        assert.deepEqual([...parsed.searchParams.keys()], [DOWNLOAD_GRANT_QUERY_PARAMETER]);
        assert.equal(parsed.searchParams.has("password"), false);
        assert.equal(parsed.searchParams.has("guid"), false);
        assert.equal(parsed.searchParams.has("token"), false);
        assert.match(token, /^1\.1800000120\.[A-Za-z0-9_-]{43}$/);
        assert.equal(issued.expiresAt, NOW + DOWNLOAD_GRANT_TTL_SECONDS * 1_000);
        assert.equal(grants.verifyRequest(request), "valid");
    }
});

test("resource identifiers are encoded into one route segment without changing the signed identity", () => {
    const grants = service();
    const resourceId = "folder/item ?#🔥";
    const { issued, request } = requestFor(grants, "attachment-download", resourceId);

    assert.equal(new URL(issued.url, ORIGIN).pathname, `/api/v1/attachment/${encodeURIComponent(resourceId)}/download`);
    assert.equal(grants.verifyRequest(request), "valid");
});

test("GET, HEAD, repeated range reads, and unsigned transform parameters reuse one grant until expiry", () => {
    const grants = service();
    const { request } = requestFor(grants, "attachment-download");
    const requestWithRangeMetadata = {
        ...request,
        headers: { range: "bytes=10-19" }
    };

    assert.equal(grants.verifyRequest(request), "valid");
    assert.equal(grants.verifyRequest({ ...request, method: "HEAD" }), "valid");
    assert.equal(grants.verifyRequest(requestWithRangeMetadata), "valid");
    assert.equal(grants.verifyRequest(requestWithRangeMetadata), "valid", "range retry does not consume the grant");
    assert.equal(
        grants.verifyRequest({
            ...request,
            query: {
                ...(request.query as Record<string, unknown>),
                width: "64",
                height: "64",
                quality: "70",
                format: "jpeg"
            }
        }),
        "valid",
        "presentation transforms are deliberately outside the signed resource scope"
    );
    assert.equal(
        grants.verifyRequest({
            ...request,
            query: {
                ...(request.query as Record<string, unknown>),
                width: "4096",
                quality: "100"
            }
        }),
        "valid",
        "changing an unsigned transform does not change byte-route authorization"
    );
});

test("a grant is valid immediately before its expiry and invalid at the exact boundary", () => {
    let now = NOW;
    const grants = service({ now: () => now });
    const { issued, request } = requestFor(grants, "contact-avatar");

    now = issued.expiresAt - 1;
    assert.equal(grants.verifyRequest(request), "valid");
    now = issued.expiresAt;
    assert.equal(grants.verifyRequest(request), "invalid");
    now = issued.expiresAt + 60_000;
    assert.equal(grants.verifyRequest(request), "invalid");
});

test("a correctly signed expiry beyond the verifier's configured lifetime is rejected", () => {
    const longLivedIssuer = service({ ttlSeconds: 300 });
    const normalVerifier = service({ ttlSeconds: DOWNLOAD_GRANT_TTL_SECONDS });
    const { request } = requestFor(longLivedIssuer, "chat-background");

    assert.equal(longLivedIssuer.verifyRequest(request), "valid");
    assert.equal(normalVerifier.verifyRequest(request), "invalid");
});

test("signature, expiry, resource, route, and method tampering each fail closed", () => {
    const grants = service();
    const { request, token } = requestFor(grants, "attachment-download");
    const [version, expiry, signature] = token.split(".");
    assert.ok(version && expiry && signature);
    const changedSignature = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
    const changedExpiry = String(Number(expiry) - 1);

    const cases: Array<[string, DownloadGrantRequest]> = [
        [
            "signature",
            { ...request, query: { [DOWNLOAD_GRANT_QUERY_PARAMETER]: `${version}.${expiry}.${changedSignature}` } }
        ],
        [
            "expiry",
            { ...request, query: { [DOWNLOAD_GRANT_QUERY_PARAMETER]: `${version}.${changedExpiry}.${signature}` } }
        ],
        ["resource", { ...request, params: { guid: "another-resource" } }],
        [
            "route",
            {
                ...request,
                routePattern: DOWNLOAD_GRANT_TARGETS["attachment-metadata"].routePattern,
                params: { guid: RESOURCE_ID }
            }
        ],
        ["method", { ...request, method: "POST" }]
    ];

    for (const [label, candidate] of cases) {
        assert.equal(grants.verifyRequest(candidate), "invalid", `${label} tampering must be rejected`);
    }
});

test("duplicate grant values and mixed reusable query credentials are rejected", () => {
    const grants = service();
    const { request, token } = requestFor(grants, "rcs-attachment-download");

    assert.equal(
        grants.verifyRequest({
            ...request,
            query: { [DOWNLOAD_GRANT_QUERY_PARAMETER]: [token, token] }
        }),
        "invalid",
        "Fastify represents a duplicate query parameter as an array"
    );

    for (const legacyName of ["password", "guid", "token"] as const) {
        assert.equal(
            grants.verifyRequest({
                ...request,
                query: {
                    ...(request.query as Record<string, unknown>),
                    [legacyName]: "legacy-value"
                }
            }),
            "invalid",
            `${legacyName} cannot be mixed with a scoped grant`
        );
    }
});

test("a restart-equivalent key change and explicit rotation revoke outstanding grants", () => {
    const original = service({ seed: 1 });
    const restarted = service({ seed: 101 });
    const { request } = requestFor(original, "attachment-metadata");

    assert.equal(original.verifyRequest(request), "valid");
    assert.equal(restarted.verifyRequest(request), "invalid", "a fresh per-boot key rejects a previous process's URL");

    original.rotate(key(201));
    assert.equal(original.verifyRequest(request), "invalid", "rotation revokes all grants signed by the old key");
    const replacement = requestFor(original, "attachment-metadata").request;
    assert.equal(original.verifyRequest(replacement), "valid");
});

test("destroyed verification ownership cannot be recovered with the erased all-zero key", () => {
    const victim = service({ seed: 1 });
    const attacker = new DownloadGrantService({ key: new Uint8Array(32), now: () => NOW });
    const victimGrant = requestFor(victim, "attachment-download").request;
    const zeroKeyForgery = requestFor(attacker, "attachment-download").request;

    victim.destroy();

    assert.equal(victim.verifyRequest(zeroKeyForgery), "invalid", "erased key bytes are not verification authority");
    assert.equal(victim.verifyRequest(victimGrant), "invalid", "stopping revokes the previously issued grant");
});

test("stopped issuance fails with one fixed private-data-free error while an absent grant stays absent", () => {
    const grants = service({ seed: 1 });
    const privateResourceCanary = "PRIVATE_DOWNLOAD_PATH_CANARY_/Users/alice/token=secret";

    grants.stop();

    assert.throws(
        () => grants.issue("attachment-download", privateResourceCanary),
        error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, INACTIVE_ERROR_MESSAGE);
            assert.equal(error.message.includes(privateResourceCanary), false);
            return true;
        }
    );
    assert.equal(grants.verifyRequest({ method: "GET", query: {} }), "absent");
});

test("an explicit restart installs fresh authority and repeated stop remains safe", () => {
    const grants = service({ seed: 1 });
    const zeroKeyIssuer = new DownloadGrantService({ key: new Uint8Array(32), now: () => NOW });
    const oldGrant = requestFor(grants, "contact-avatar").request;
    const zeroKeyForgery = requestFor(zeroKeyIssuer, "contact-avatar").request;

    grants.stop();
    grants.stop();
    grants.start(key(201));

    assert.equal(grants.verifyRequest(oldGrant), "invalid");
    assert.equal(grants.verifyRequest(zeroKeyForgery), "invalid");
    const freshGrant = requestFor(grants, "contact-avatar").request;
    assert.equal(grants.verifyRequest(freshGrant), "valid");

    grants.start(key(77));
    assert.equal(grants.verifyRequest(freshGrant), "valid", "start is a no-op while already active");
});

test("rotation validates before changing authority and reactivates a stopped service", () => {
    const grants = service({ seed: 1 });
    const originalGrant = requestFor(grants, "chat-background").request;

    assert.throws(() => grants.rotate(new Uint8Array(31)), /exactly 32 bytes/);
    assert.equal(grants.verifyRequest(originalGrant), "valid", "invalid replacement cannot erase the active key");

    grants.stop();
    assert.throws(() => grants.rotate(new Uint8Array(31)), /exactly 32 bytes/);
    assert.throws(() => grants.issue("chat-background", RESOURCE_ID), new Error(INACTIVE_ERROR_MESSAGE));

    grants.rotate(key(201));
    const replacement = requestFor(grants, "chat-background").request;
    assert.equal(grants.verifyRequest(originalGrant), "invalid");
    assert.equal(grants.verifyRequest(replacement), "valid");
});

test("malformed, oversized, control-bearing, and invalid-Unicode resource identifiers are rejected", () => {
    const grants = service();
    const invalid: Array<[string, string]> = [
        ["empty", ""],
        ["dot", "."],
        ["dot-dot", ".."],
        ["NUL", "value\0tail"],
        ["newline", "value\ntail"],
        ["DEL", "value\u007ftail"],
        ["lone high surrogate", "\ud800"],
        ["lone low surrogate", "\udc00"],
        ["oversized ASCII", "a".repeat(1_025)],
        ["oversized UTF-8", "🔥".repeat(257)]
    ];

    for (const [label, resourceId] of invalid) {
        assert.equal(isValidDownloadGrantResourceId(resourceId), false, label);
        assert.throws(
            () => grants.issue("attachment-download", resourceId),
            error => error instanceof Error,
            label
        );
    }

    assert.equal(isValidDownloadGrantResourceId("a".repeat(1_024)), true, "the documented byte limit is inclusive");
    assert.equal(
        isValidDownloadGrantResourceId("🔥".repeat(256)),
        true,
        "the limit counts UTF-8 bytes, not code units"
    );
});

test("malformed tokens and requests fail closed while a request with no grant remains distinguishable", () => {
    const grants = service();
    const { request, token } = requestFor(grants, "contact-avatar");
    const malformed: unknown[] = [
        undefined,
        null,
        123,
        [token],
        "",
        "2.1800000120.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "1.0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "1.1800000120.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "x".repeat(65)
    ];

    assert.equal(grants.verifyRequest({ ...request, query: {} }), "absent");
    for (const candidate of malformed) {
        assert.equal(
            grants.verifyRequest({
                ...request,
                query: { [DOWNLOAD_GRANT_QUERY_PARAMETER]: candidate }
            }),
            "invalid"
        );
    }
    assert.equal(grants.verifyRequest({ ...request, routePattern: undefined }), "invalid");
    assert.equal(grants.verifyRequest({ ...request, routePattern: "/api/v1/unrelated/:id" }), "invalid");
    assert.equal(grants.verifyRequest({ ...request, params: { guid: RESOURCE_ID } }), "invalid");
});

test("constructor and rotation only accept exact 256-bit keys and bounded integer lifetimes", () => {
    assert.throws(() => new DownloadGrantService({ key: new Uint8Array(31) }), /exactly 32 bytes/);
    assert.throws(() => new DownloadGrantService({ key: new Uint8Array(33) }), /exactly 32 bytes/);
    assert.throws(() => service().rotate(new Uint8Array(31)), /exactly 32 bytes/);
    for (const ttlSeconds of [0, 301, 1.5, Number.NaN]) {
        assert.throws(() => service({ ttlSeconds }), /integer between 1 and 300 seconds/);
    }
});

test("maximum canonical RCS owner IDs survive signed grant issuance and verification", () => {
    const epoch = `gpe1_${"A".repeat(43)}`;
    const sourceId = "📱".repeat(256);
    const grants = service();
    for (const [target, resourceId] of [
        ["rcs-attachment-download", rcsAttachmentGuid(sourceId, sourceId, epoch)],
        ["chat-background", rcsChatGuid(sourceId, epoch)]
    ] as const) {
        const { issued, request } = requestFor(grants, target, resourceId);
        assert.equal(grants.verifyRequest(request), "valid");
        assert.ok(issued.url.length < 8_192);
        assert.equal(isValidDownloadGrantResourceId(resourceId + "A"), false);
    }
});

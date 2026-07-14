import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { nodeRs256Signer } from "../src/notifications/fcm/sign";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

test("nodeRs256Signer produces a signature the matching public key verifies (RS256)", () => {
    const signingInput = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJzdmMifQ"; // header.claims, shape only
    const sig = nodeRs256Signer(signingInput, privateKey);

    const verifier = createVerify("RSA-SHA256");
    verifier.update(signingInput);
    verifier.end();
    assert.equal(verifier.verify(publicKey, Buffer.from(sig, "base64url")), true);

    // Tampering with the signed input must break verification.
    const tampered = createVerify("RSA-SHA256");
    tampered.update(signingInput + "x");
    tampered.end();
    assert.equal(tampered.verify(publicKey, Buffer.from(sig, "base64url")), false);
});

test("the signature is base64url — no '+', '/', or '=' (JWT-safe, no re-encoding needed)", () => {
    const sig = nodeRs256Signer("abc.def", privateKey);
    assert.match(sig, /^[A-Za-z0-9_-]+$/);
    // RSASSA-PKCS1-v1_5 is deterministic: same input + key → same signature.
    assert.equal(nodeRs256Signer("abc.def", privateKey), sig);
});

test("a garbage key throws rather than returning a bogus signature", () => {
    assert.throws(() => nodeRs256Signer("abc.def", "not-a-pem-key"));
});

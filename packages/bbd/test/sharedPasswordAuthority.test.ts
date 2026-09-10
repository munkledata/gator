import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
    createSharedPasswordVerifier,
    InvalidSharedPasswordVerifierError,
    isCanonicalSharedPasswordVerifier,
    SHARED_PASSWORD_SCRYPT_PARAMETERS,
    SharedPasswordAuthority,
    SharedPasswordDerivationError,
    type SharedPasswordCryptoOptions
} from "../src/api/sharedPasswordAuthority";

const PASSWORD = "correct horse battery staple";
const OTHER_PASSWORD = "other correct horse battery staple";

const fixedRandom = (size: number): Uint8Array => Buffer.alloc(size, 0x5a);
const fakeDerive: NonNullable<SharedPasswordCryptoOptions["derive"]> = async (password, salt, parameters) => {
    assert.equal(parameters, SHARED_PASSWORD_SCRYPT_PARAMETERS);
    return createHash("sha256").update(salt).update(password, "utf8").digest();
};
const fakeCrypto: SharedPasswordCryptoOptions = { randomBytes: fixedRandom, derive: fakeDerive };

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

test("creates and strictly recognizes the canonical versioned scrypt verifier", async () => {
    const verifier = await createSharedPasswordVerifier(PASSWORD, fakeCrypto);

    assert.match(verifier, /^\$gator\$v1\$scrypt\$32768\$8\$1\$67108864\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    assert.equal(isCanonicalSharedPasswordVerifier(verifier), true);
    assert.equal(Buffer.from(verifier.split("$")[8]!, "base64url").length, 16);
    assert.equal(Buffer.from(verifier.split("$")[9]!, "base64url").length, 32);

    assert.equal(isCanonicalSharedPasswordVerifier(""), false);
    assert.equal(new SharedPasswordAuthority("", fakeCrypto).configured, false);

    for (const malformed of [
        verifier + "\n",
        verifier.replace("$32768$", "$16384$"),
        verifier.replace("$67108864$", "$67108865$"),
        verifier.replace(/.$/u, "="),
        verifier.replace("$gator$", "$Gator$")
    ]) {
        assert.equal(isCanonicalSharedPasswordVerifier(malformed), false);
        assert.throws(() => new SharedPasswordAuthority(malformed, fakeCrypto), InvalidSharedPasswordVerifierError);
    }
});

test("prime establishes a per-boot fast cache and clear removes the authority", async () => {
    const verifier = await createSharedPasswordVerifier(PASSWORD, fakeCrypto);
    let derivations = 0;
    const authority = new SharedPasswordAuthority(verifier, {
        randomBytes: fixedRandom,
        derive: async (...args) => {
            derivations += 1;
            return await fakeDerive(...args);
        }
    });

    assert.equal(authority.configured, true);
    assert.equal(await authority.prime(PASSWORD), true);
    assert.equal(derivations, 1);
    assert.equal(await authority.verify(PASSWORD), "ok");
    assert.equal(await authority.verify(OTHER_PASSWORD), "unauthorized");
    assert.equal(derivations, 1, "cached success and failure decisions do not run another KDF");

    authority.clear();
    assert.equal(authority.configured, false);
    assert.equal(await authority.verify(PASSWORD), "unconfigured");
    assert.equal(await authority.prime(PASSWORD), false);
});

test("identical unprimed candidates singleflight while a distinct candidate is contained", async () => {
    const verifier = await createSharedPasswordVerifier(PASSWORD, fakeCrypto);
    const gate = deferred();
    let derivations = 0;
    const authority = new SharedPasswordAuthority(verifier, {
        randomBytes: fixedRandom,
        derive: async (...args) => {
            derivations += 1;
            await gate.promise;
            return await fakeDerive(...args);
        }
    });

    const first = authority.verify(PASSWORD);
    const identical = authority.verify(PASSWORD);
    assert.equal(await authority.verify(OTHER_PASSWORD), "busy");
    assert.equal(derivations, 1, "only one native KDF job is admitted");

    gate.resolve();
    assert.deepEqual(await Promise.all([first, identical]), ["ok", "ok"]);
    assert.equal(derivations, 1, "identical candidates shared the same derivation");
    assert.equal(await authority.verify(OTHER_PASSWORD), "unauthorized");
    assert.equal(derivations, 1, "the established cache rejects mismatches without a KDF");
});

test("rotation invalidates cache and an older in-flight result cannot regain authority", async () => {
    const oldVerifier = await createSharedPasswordVerifier(PASSWORD, fakeCrypto);
    const newVerifier = await createSharedPasswordVerifier(OTHER_PASSWORD, fakeCrypto);
    const firstGate = deferred();
    let derivations = 0;
    const authority = new SharedPasswordAuthority(oldVerifier, {
        randomBytes: fixedRandom,
        derive: async (...args) => {
            derivations += 1;
            if (derivations === 1) await firstGate.promise;
            return await fakeDerive(...args);
        }
    });

    const obsoleteAttempt = authority.verify(PASSWORD);
    authority.rotate(newVerifier);
    assert.equal(await authority.verify(OTHER_PASSWORD), "busy", "rotation never overlaps two KDF jobs");
    firstGate.resolve();
    assert.equal(await obsoleteAttempt, "unauthorized", "the old generation cannot publish success");

    assert.equal(await authority.verify(OTHER_PASSWORD), "ok");
    assert.equal(derivations, 2);
    assert.equal(await authority.verify(PASSWORD), "unauthorized");
    assert.equal(derivations, 2);

    assert.throws(() => authority.rotate("not-a-verifier"), InvalidSharedPasswordVerifierError);
    assert.equal(await authority.verify(OTHER_PASSWORD), "ok", "a rejected rotation leaves authority unchanged");
});

test("derivation failures are fixed, fail closed, and release the sole job slot", async () => {
    const verifier = await createSharedPasswordVerifier(PASSWORD, fakeCrypto);
    let attempts = 0;
    const authority = new SharedPasswordAuthority(verifier, {
        randomBytes: fixedRandom,
        derive: async (...args) => {
            attempts += 1;
            if (attempts === 1) throw new Error("provider detail must not become the public message");
            return await fakeDerive(...args);
        }
    });

    await assert.rejects(
        authority.verify(PASSWORD),
        (error: unknown) =>
            error instanceof SharedPasswordDerivationError && error.message === "shared password derivation failed"
    );
    assert.equal(await authority.verify(PASSWORD), "ok");
    assert.equal(attempts, 2);
});

test("the production Node async scrypt implementation creates a usable verifier", async () => {
    const verifier = await createSharedPasswordVerifier(PASSWORD);
    const authority = new SharedPasswordAuthority(verifier);

    assert.equal(isCanonicalSharedPasswordVerifier(verifier), true);
    assert.equal(await authority.verify(PASSWORD), "ok");
    assert.equal(await authority.verify(OTHER_PASSWORD), "unauthorized");
});

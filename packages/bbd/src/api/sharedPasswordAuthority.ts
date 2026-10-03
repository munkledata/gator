import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/** Fixed, versioned parameters for the persisted shared-password verifier. */
export const SHARED_PASSWORD_SCRYPT_PARAMETERS = Object.freeze({
    algorithm: "scrypt" as const,
    version: 1 as const,
    N: 32_768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
    saltBytes: 16,
    tagBytes: 32
});

export type SharedPasswordVerification = "ok" | "unauthorized" | "busy" | "unconfigured";

export interface SharedPasswordCryptoOptions {
    /** Test-only randomness seam. Production uses `node:crypto.randomBytes`. */
    randomBytes?: (size: number) => Uint8Array;
    /** Test-only async KDF seam. Production uses `node:crypto.scrypt`. */
    derive?: (
        password: string,
        salt: Uint8Array,
        parameters: typeof SHARED_PASSWORD_SCRYPT_PARAMETERS
    ) => Promise<Uint8Array>;
}

export class InvalidSharedPasswordVerifierError extends Error {
    constructor() {
        super("shared password verifier is invalid");
        this.name = "InvalidSharedPasswordVerifierError";
    }
}

export class SharedPasswordDerivationError extends Error {
    constructor(cause?: unknown) {
        super("shared password derivation failed", { cause });
        this.name = "SharedPasswordDerivationError";
    }
}

interface ParsedSharedPasswordVerifier {
    readonly salt: Buffer;
    readonly tag: Buffer;
}

interface ActiveDerivation {
    readonly generation: number;
    readonly candidateFingerprint: Buffer;
    promise: Promise<SharedPasswordVerification>;
}

const VERIFIER_PATTERN = /^\$gator\$v1\$scrypt\$32768\$8\$1\$67108864\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;
const FINGERPRINT_KEY_BYTES = 32;

function assertPassword(password: unknown): asserts password is string {
    if (typeof password !== "string" || password.length === 0) {
        throw new TypeError("shared password must be a non-empty string");
    }
}

function decodeCanonicalBase64Url(value: string, expectedBytes: number): Buffer | null {
    try {
        const decoded = Buffer.from(value, "base64url");
        if (decoded.length !== expectedBytes || decoded.toString("base64url") !== value) return null;
        return decoded;
    } catch {
        return null;
    }
}

function parseSharedPasswordVerifier(value: unknown): ParsedSharedPasswordVerifier | null {
    if (typeof value !== "string") return null;
    const match = VERIFIER_PATTERN.exec(value);
    if (!match) return null;
    const salt = decodeCanonicalBase64Url(match[1]!, SHARED_PASSWORD_SCRYPT_PARAMETERS.saltBytes);
    const tag = decodeCanonicalBase64Url(match[2]!, SHARED_PASSWORD_SCRYPT_PARAMETERS.tagBytes);
    if (!salt || !tag) return null;
    return { salt, tag };
}

/** Exact format guard for storage migration and startup validation. */
export function isCanonicalSharedPasswordVerifier(value: unknown): value is string {
    return parseSharedPasswordVerifier(value) !== null;
}

function requireSharedPasswordVerifier(value: unknown): ParsedSharedPasswordVerifier {
    const parsed = parseSharedPasswordVerifier(value);
    if (!parsed) throw new InvalidSharedPasswordVerifierError();
    return parsed;
}

function randomBuffer(size: number, source: (size: number) => Uint8Array): Buffer {
    let generated: Uint8Array;
    try {
        generated = source(size);
    } catch (error) {
        throw new SharedPasswordDerivationError(error);
    }
    if (!(generated instanceof Uint8Array) || generated.byteLength !== size) {
        throw new SharedPasswordDerivationError();
    }
    return Buffer.from(generated);
}

function nodeScrypt(password: string, salt: Uint8Array): Promise<Uint8Array> {
    const passwordBytes = Buffer.from(password, "utf8");
    const saltBytes = Buffer.from(salt);
    return new Promise<Uint8Array>((resolve, reject) => {
        scrypt(
            passwordBytes,
            saltBytes,
            SHARED_PASSWORD_SCRYPT_PARAMETERS.tagBytes,
            {
                N: SHARED_PASSWORD_SCRYPT_PARAMETERS.N,
                r: SHARED_PASSWORD_SCRYPT_PARAMETERS.r,
                p: SHARED_PASSWORD_SCRYPT_PARAMETERS.p,
                maxmem: SHARED_PASSWORD_SCRYPT_PARAMETERS.maxmem
            },
            (error, derivedKey) => {
                passwordBytes.fill(0);
                saltBytes.fill(0);
                if (error) {
                    reject(error);
                    return;
                }
                resolve(derivedKey);
            }
        );
    });
}

async function deriveTag(
    password: string,
    salt: Uint8Array,
    derive: NonNullable<SharedPasswordCryptoOptions["derive"]>
): Promise<Buffer> {
    let result: Uint8Array;
    try {
        result = await derive(password, Buffer.from(salt), SHARED_PASSWORD_SCRYPT_PARAMETERS);
    } catch (error) {
        throw new SharedPasswordDerivationError(error);
    }
    if (!(result instanceof Uint8Array) || result.byteLength !== SHARED_PASSWORD_SCRYPT_PARAMETERS.tagBytes) {
        throw new SharedPasswordDerivationError();
    }
    return Buffer.from(result);
}

function passwordFingerprint(key: Buffer, password: string): Buffer {
    const passwordBytes = Buffer.from(password, "utf8");
    try {
        return createHmac("sha256", key).update(passwordBytes).digest();
    } finally {
        passwordBytes.fill(0);
    }
}

function equalFixedLength(left: Buffer, right: Buffer): boolean {
    if (left.length !== right.length) return false;
    return timingSafeEqual(left, right);
}

/** Create the only accepted persisted spelling of a shared-password verifier. */
export async function createSharedPasswordVerifier(
    password: string,
    options: SharedPasswordCryptoOptions = {}
): Promise<string> {
    assertPassword(password);
    const random = options.randomBytes ?? randomBytes;
    const derive = options.derive ?? nodeScrypt;
    const salt = randomBuffer(SHARED_PASSWORD_SCRYPT_PARAMETERS.saltBytes, random);
    let tag: Buffer | undefined;
    try {
        tag = await deriveTag(password, salt, derive);
        return [
            "",
            "gator",
            `v${SHARED_PASSWORD_SCRYPT_PARAMETERS.version}`,
            SHARED_PASSWORD_SCRYPT_PARAMETERS.algorithm,
            String(SHARED_PASSWORD_SCRYPT_PARAMETERS.N),
            String(SHARED_PASSWORD_SCRYPT_PARAMETERS.r),
            String(SHARED_PASSWORD_SCRYPT_PARAMETERS.p),
            String(SHARED_PASSWORD_SCRYPT_PARAMETERS.maxmem),
            salt.toString("base64url"),
            tag.toString("base64url")
        ].join("$");
    } finally {
        salt.fill(0);
        tag?.fill(0);
    }
}

/**
 * Boot-scoped shared-password verifier. Only the first candidate after boot pays the slow KDF:
 * once that candidate succeeds, a random-key HMAC fingerprint decides all later requests without
 * retaining plaintext. While unprimed, identical concurrent candidates share one derivation and a
 * distinct candidate fails closed as `busy`; there is never more than one KDF job per authority.
 */
export class SharedPasswordAuthority {
    readonly #derive: NonNullable<SharedPasswordCryptoOptions["derive"]>;
    readonly #fingerprintKey: Buffer;
    #verifier: ParsedSharedPasswordVerifier | null;
    #acceptedFingerprint: Buffer | null = null;
    #activeDerivation: ActiveDerivation | null = null;
    #generation = 0;

    constructor(verifier: string | null = null, options: SharedPasswordCryptoOptions = {}) {
        this.#derive = options.derive ?? nodeScrypt;
        this.#fingerprintKey = randomBuffer(FINGERPRINT_KEY_BYTES, options.randomBytes ?? randomBytes);
        this.#verifier = verifier === null || verifier === "" ? null : requireSharedPasswordVerifier(verifier);
    }

    get configured(): boolean {
        return this.#verifier !== null;
    }

    /** Value-free revision used to fence a verified connection before publishing its rooms. */
    get generation(): number {
        return this.#generation;
    }

    /** Replace the persisted authority after its verifier has committed; cached proof is revoked. */
    rotate(verifier: string): void {
        const parsed = requireSharedPasswordVerifier(verifier);
        this.#generation += 1;
        this.#verifier = parsed;
        this.#discardAcceptedFingerprint();
    }

    /** Remove password authority after its durable deletion has committed. */
    clear(): void {
        this.#generation += 1;
        this.#verifier = null;
        this.#discardAcceptedFingerprint();
    }

    /** Seed the fast per-boot cache after a successful save, using the same async verification path. */
    async prime(password: string): Promise<boolean> {
        return (await this.verify(password)) === "ok";
    }

    async verify(presented: string | undefined): Promise<SharedPasswordVerification> {
        const verifier = this.#verifier;
        if (!verifier) return "unconfigured";
        if (typeof presented !== "string" || presented.length === 0) return "unauthorized";

        const candidateFingerprint = passwordFingerprint(this.#fingerprintKey, presented);
        const acceptedFingerprint = this.#acceptedFingerprint;
        if (acceptedFingerprint) {
            const accepted = equalFixedLength(candidateFingerprint, acceptedFingerprint);
            candidateFingerprint.fill(0);
            return accepted ? "ok" : "unauthorized";
        }

        const generation = this.#generation;
        const active = this.#activeDerivation;
        if (active) {
            const sameCandidate =
                active.generation === generation && equalFixedLength(candidateFingerprint, active.candidateFingerprint);
            candidateFingerprint.fill(0);
            return sameCandidate ? await active.promise : "busy";
        }

        const owner: ActiveDerivation = {
            generation,
            candidateFingerprint,
            promise: Promise.resolve("unauthorized")
        };
        owner.promise = this.#verifyUncached(presented, verifier, generation, candidateFingerprint).finally(() => {
            if (this.#activeDerivation === owner) this.#activeDerivation = null;
            candidateFingerprint.fill(0);
        });
        this.#activeDerivation = owner;
        return await owner.promise;
    }

    async #verifyUncached(
        presented: string,
        verifier: ParsedSharedPasswordVerifier,
        generation: number,
        candidateFingerprint: Buffer
    ): Promise<SharedPasswordVerification> {
        const derived = await deriveTag(presented, verifier.salt, this.#derive);
        try {
            const matches = equalFixedLength(derived, verifier.tag);
            // Rotation/clear cannot cancel an already-running native KDF. Its result belongs only to
            // the generation that admitted it and can never revive an older password afterwards.
            if (generation !== this.#generation || verifier !== this.#verifier) return "unauthorized";
            if (!matches) return "unauthorized";
            this.#discardAcceptedFingerprint();
            this.#acceptedFingerprint = Buffer.from(candidateFingerprint);
            return "ok";
        } finally {
            derived.fill(0);
        }
    }

    #discardAcceptedFingerprint(): void {
        this.#acceptedFingerprint?.fill(0);
        this.#acceptedFingerprint = null;
    }
}

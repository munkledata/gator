import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { domainToASCII } from "node:url";
import { promisify } from "node:util";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    readOwnerOnlyFileBuffer,
    removeOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../core/safeError";

const execFileAsync = promisify(execFile);
const INVALID_TLS_PAIR_MESSAGE = "TLS certificate and private key are invalid or do not match";
const INVALID_CUSTOM_TLS_VALIDITY_MESSAGE = "TLS certificate is not currently valid";
const INVALID_CUSTOM_TLS_FILE_MESSAGE = "TLS certificate material could not be read safely";
const CUSTOM_TLS_FILE_MAX_BYTES = 128 * 1024;
const SELF_SIGNED_STAGING_PREFIX = ".self-signed-";
const SELF_SIGNED_KEY_FILE = "key.pem";
const SELF_SIGNED_CERT_FILE = "cert.pem";
const SELF_SIGNED_MATERIAL_FILE = "self-signed-material.json";
const SELF_SIGNED_MATERIAL_RECORD_VERSION = 1;
const SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES = 128 * 1024;
const OVERSIZED_SELF_SIGNED_MATERIAL_MESSAGE = "Self-signed certificate material is too large";
const INVALID_PERSISTED_SELF_SIGNED_MATERIAL_MESSAGE =
    "Persisted self-signed certificate material is invalid";
const INVALID_SELF_SIGNED_HOST_MESSAGE = "Self-signed certificate hostname is invalid";
const INVALID_GENERATED_SELF_SIGNED_MESSAGE = "Generated self-signed certificate is invalid";
const SELF_SIGNED_GENERATION_FAILED_MESSAGE = "Self-signed certificate generation failed";
const CSR_GENERATION_FAILED_MESSAGE = "Certificate CSR generation failed";
const CSR_ARTIFACT_MAX_BYTES = 128 * 1024;
const CERTIFICATE_GENERATION_TIMEOUT_MESSAGE = "Certificate generation timed out";
const CSR_CLEANUP_FAILED_MESSAGE = "Certificate CSR cleanup failed";
const OPENSSL_OPERATION_TIMEOUT_MS = 30_000;
const OPENSSL_COMPATIBILITY_STDERR_MAX_BYTES = 8 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const SELF_SIGNED_RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SELF_SIGNED_COMMON_NAME = "Gator";
const CERTIFICATE_HOST_MATCH_OPTIONS = {
    subject: "default",
    wildcards: true,
    partialWildcards: false,
    multiLabelWildcards: false,
    singleLabelSubdomains: false
} as const;

export interface TlsMaterial {
    key: string;
    cert: string;
}

interface CertificateCommandBaseOptions {
    env: NodeJS.ProcessEnv;
    maxBuffer?: number;
}

export interface CertificateCommandOptions extends CertificateCommandBaseOptions {
    timeout: number;
    killSignal: "SIGKILL";
    signal: AbortSignal;
}

export type CertificateCommandRunner = (
    command: string,
    args: string[],
    options: CertificateCommandOptions
) => Promise<unknown>;

export interface CertificateHost {
    kind: "dns" | "ip" | "wildcard";
    value: string;
}

interface SelfSignedIdentityPolicy {
    hosts: CertificateHost[];
    key: string;
    sanList: string;
}

interface AdjacentSelfSignedWork {
    key: string;
    promise: Promise<TlsMaterial>;
}

class OpenSslOperationTimeoutError extends Error {
    constructor() {
        super(CERTIFICATE_GENERATION_TIMEOUT_MESSAGE);
        this.name = "OpenSslOperationTimeoutError";
    }
}

const COMMAND_TIMED_OUT = Symbol("command-timed-out");

/** One monotonic deadline owns every OpenSSL launch made by one public certificate operation. */
class OpenSslOperationBudget {
    readonly #controller = new AbortController();
    readonly #deadline: number;
    readonly #timer: ReturnType<typeof setTimeout>;
    #ownershipSettlement: Promise<void> = Promise.resolve();
    #timedOut = false;

    constructor(timeoutMs: number) {
        this.#deadline = performance.now() + timeoutMs;
        this.#timer = setTimeout(() => this.#controller.abort(), timeoutMs);
    }

    close(): void {
        clearTimeout(this.#timer);
    }

    async cleanupAfterPhysicalSettlement(cleanup: () => void, onDeferredFailure: () => void): Promise<void> {
        const cleanupWork = this.#ownershipSettlement.then(cleanup);
        if (!this.#timedOut) {
            this.#ownershipSettlement = cleanupWork;
            await cleanupWork;
            return;
        }
        this.#ownershipSettlement = cleanupWork.catch(() => {
            try {
                onDeferredFailure();
            } catch {
                // Detached cleanup has no caller to receive a logger failure.
            }
        });
    }

    waitForOwnershipSettlement(): Promise<void> {
        return this.#ownershipSettlement;
    }

    async run(
        start: (options: CertificateCommandOptions) => Promise<unknown>,
        baseOptions: CertificateCommandBaseOptions
    ): Promise<unknown> {
        const remainingTime = this.#deadline - performance.now();
        if (this.#controller.signal.aborted || remainingTime <= 0) throw this.#timeoutError();
        const remaining = Math.max(1, Math.ceil(remainingTime));
        let pending: Promise<unknown>;
        try {
            pending = Promise.resolve(start({
                ...baseOptions,
                timeout: remaining,
                killSignal: "SIGKILL",
                signal: this.#controller.signal
            }));
        } catch (error) {
            if (this.#deadlineReached() || isNativeCommandTimeout(error)) {
                throw this.#timeoutError();
            }
            throw error;
        }

        const physicalSettlement = pending.then(() => undefined, () => undefined);
        this.#ownershipSettlement = Promise.all([this.#ownershipSettlement, physicalSettlement]).then(() => undefined);

        // Convert both branches to fulfillment so a runner that ignores AbortSignal and rejects
        // after our deadline is still observed instead of becoming an unhandled rejection.
        const observed = pending.then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error })
        );
        let onAbort!: () => void;
        const timedOut = new Promise<typeof COMMAND_TIMED_OUT>(resolve => {
            onAbort = () => resolve(COMMAND_TIMED_OUT);
            if (this.#controller.signal.aborted) onAbort();
            else this.#controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const result = await Promise.race([observed, timedOut]);
            if (
                result === COMMAND_TIMED_OUT ||
                this.#deadlineReached() ||
                (!result.ok && isNativeCommandTimeout(result.error))
            ) {
                throw this.#timeoutError();
            }
            if (!result.ok) throw result.error;
            return result.value;
        } finally {
            this.#controller.signal.removeEventListener("abort", onAbort);
        }
    }

    #timeoutError(): OpenSslOperationTimeoutError {
        this.#timedOut = true;
        if (!this.#controller.signal.aborted) this.#controller.abort();
        return new OpenSslOperationTimeoutError();
    }

    #deadlineReached(): boolean {
        return this.#controller.signal.aborted || performance.now() >= this.#deadline;
    }
}

function boundedOpenSslTimeout(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
        throw new RangeError(`opensslTimeoutMs must be an integer between 1 and ${MAX_TIMER_DELAY_MS}`);
    }
    return value;
}

function isNativeCommandTimeout(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const candidate = error as { code?: unknown; killed?: unknown; name?: unknown; signal?: unknown };
    return (
        candidate.code === "ETIMEDOUT" ||
        candidate.name === "AbortError" ||
        (candidate.killed === true && candidate.signal === "SIGKILL")
    );
}

const OPENSSL_ADD_EXT_UNSUPPORTED_LINE =
    /^(?:(?:openssl(?:\s+req)?|req)\s*:\s*)?(?:unknown|unrecognized|unsupported)\s+(?:option|flag)(?:\s*:\s*|\s+)["']?-addext["']?\.?$/i;

/** Admit the legacy SAN fallback only for a small, exact, bounded stderr diagnostic. */
function isOpenSslAddExtUnsupported(error: unknown): boolean {
    try {
        if (error === null || (typeof error !== "object" && typeof error !== "function")) return false;
        const stderrDescriptor = Object.getOwnPropertyDescriptor(error, "stderr");
        if (!stderrDescriptor || !Object.hasOwn(stderrDescriptor, "value")) return false;
        const stderr = stderrDescriptor.value;
        let text: string;
        if (typeof stderr === "string") {
            if (stderr.length === 0 || stderr.length > OPENSSL_COMPATIBILITY_STDERR_MAX_BYTES) return false;
            const encoded = Buffer.from(stderr, "utf8");
            if (
                encoded.byteLength > OPENSSL_COMPATIBILITY_STDERR_MAX_BYTES ||
                encoded.toString("utf8") !== stderr
            ) {
                return false;
            }
            text = stderr;
        } else if (Buffer.isBuffer(stderr)) {
            if (stderr.byteLength === 0 || stderr.byteLength > OPENSSL_COMPATIBILITY_STDERR_MAX_BYTES) return false;
            text = stderr.toString("utf8");
            if (!Buffer.from(text, "utf8").equals(stderr)) return false;
        } else {
            return false;
        }
        return text.split(/\r\n?|\n/).some(line => OPENSSL_ADD_EXT_UNSUPPORTED_LINE.test(line.trim()));
    } catch {
        return false;
    }
}

/**
 * Run one native command until its callback observes process completion. The operation budget races
 * this promise separately; passing its AbortSignal into Node's execFile would reject on abort before
 * the child emits close and would use SIGTERM instead of the reviewed SIGKILL timeout.
 */
export const nativeCertificateCommandRunner: CertificateCommandRunner = (command, args, options) => {
    const { signal: logicalSignal, ...physicalOptions } = options;
    void logicalSignal;
    return execFileAsync(command, args, physicalOptions);
};

/**
 * Provides the TLS key/cert pair the HTTPS listener needs.
 *
 * Restores the self-signed-certificate capability upstream had (its `certificateService`
 * used node-forge/@peculiar/x509) without pulling a crypto dependency: we invoke the
 * reviewed macOS `/usr/bin/openssl` (LibreSSL) via execFile with no shell and fixed argv.
 * A user-supplied cert/key path takes precedence; otherwise a self-signed pair is
 * generated once and reused.
 */
export class CertificateService {
    readonly #dir: string;
    readonly #logger: Logger;
    readonly #run: CertificateCommandRunner;
    readonly #now: () => number;
    readonly #opensslTimeoutMs: number;
    readonly #privateTemporaryDirectory: string;
    #adjacentSelfSignedWork: AdjacentSelfSignedWork | null = null;
    #selfSignedTail: Promise<void> = Promise.resolve();

    constructor(
        certsDir: string,
        logger: Logger,
        options: {
            run?: CertificateCommandRunner;
            now?: () => number;
            opensslTimeoutMs?: number;
            privateTemporaryDirectory: string;
        }
    ) {
        this.#dir = certsDir;
        this.#logger = logger.child({ component: "CertificateService" });
        this.#run = options.run ?? nativeCertificateCommandRunner;
        this.#now = options.now ?? Date.now;
        this.#opensslTimeoutMs = boundedOpenSslTimeout(options.opensslTimeoutMs ?? OPENSSL_OPERATION_TIMEOUT_MS);
        this.#privateTemporaryDirectory = options.privateTemporaryDirectory;
    }

    /** Load a user-provided cert/key pair and require a matching, currently valid leaf. */
    loadFrom(certPath: string, keyPath: string): TlsMaterial {
        const material = {
            cert: readCustomTlsFileSnapshot(certPath),
            key: readCustomTlsFileSnapshot(keyPath)
        };
        const certificate = matchingTlsCertificate(material);
        assertCertificateCurrentlyValid(certificate, this.#now);
        return material;
    }

    /**
     * Generate a fresh RSA-2048 key + PKCS#10 CSR for the given domain(s), via openssl.
     * Returns the private-key PEM and the CSR in base64url DER, which is the exact shape
     * ACME's finalize step wants. Scratch material stays beneath the injected owner-only userData
     * root. RSA (not EC) provides the widest BlueBubbles-client TLS compatibility.
     */
    async generateKeyAndCsr(domain: string, sans: string[] = []): Promise<{ keyPem: string; csrDerB64Url: string }> {
        const privateTemporaryDirectory = ensureOwnerOnlyDirectory(this.#privateTemporaryDirectory);
        const directory = ensureOwnerOnlyDirectory(
            fs.mkdtempSync(path.join(privateTemporaryDirectory.path, "gator-csr-"))
        );
        const budget = new OpenSslOperationBudget(this.#opensslTimeoutMs);
        const keyPath = path.join(directory.path, "key.pem");
        const csrPath = path.join(directory.path, "csr.der");
        try {
            const execOptions = {
                env: minimalChildProcessEnv(),
                maxBuffer: SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
            };
            await budget.run(
                options => this.#run("/usr/bin/openssl", ["genrsa", "-out", keyPath, "2048"], options),
                execOptions
            );
            const names = [domain, ...sans.filter(Boolean)].filter((d, i, a) => a.indexOf(d) === i);
            const sanArg = `subjectAltName=${names.map(d => `DNS:${d}`).join(",")}`;
            const base = ["req", "-new", "-key", keyPath, "-subj", `/CN=${domain}`, "-outform", "DER", "-out", csrPath];
            try {
                await budget.run(
                    options => this.#run("/usr/bin/openssl", [...base, "-addext", sanArg], options),
                    execOptions
                );
            } catch (e) {
                if (e instanceof OpenSslOperationTimeoutError) throw e;
                if (!isOpenSslAddExtUnsupported(e)) {
                    // eslint-disable-next-line preserve-caught-error -- OpenSSL causes may expose PEM, process, or path details.
                    throw new Error(CSR_GENERATION_FAILED_MESSAGE);
                }
                this.#logger.warn(
                    `certificate CSR SAN extension unavailable; fallback=common-name-only; ${formatSafeErrorMetadata(e)}`
                );
                await budget.run(
                    options => this.#run("/usr/bin/openssl", base, options),
                    execOptions
                );
            }
            const key = requiredBoundedCsrArtifact(directory, "key.pem");
            const csr = requiredBoundedCsrArtifact(directory, "csr.der");
            return {
                keyPem: key.toString("utf8"),
                csrDerB64Url: csr.toString("base64url")
            };
        } finally {
            budget.close();
            await budget.cleanupAfterPhysicalSettlement(
                () => cleanupCsrDirectory(directory),
                () => this.#logger.warn("certificate CSR cleanup failed after timeout; outcome=retained")
            );
        }
    }

    /**
     * Return the self-signed pair, generating it on first use. `sans` are extra
     * subjectAltName entries (e.g. the configured public hostname) so clients that check
     * SAN accept it; loopback names are always included.
     */
    ensureSelfSigned(commonName = "Gator", sans: string[] = []): Promise<TlsMaterial> {
        let policy: SelfSignedIdentityPolicy;
        try {
            policy = selfSignedIdentityPolicy(commonName, sans);
        } catch {
            return Promise.reject(new Error(INVALID_SELF_SIGNED_HOST_MESSAGE));
        }
        if (this.#adjacentSelfSignedWork?.key === policy.key) {
            return this.#adjacentSelfSignedWork.promise;
        }

        let budget: OpenSslOperationBudget | null = null;
        const operation = this.#selfSignedTail.then(async () => {
            budget = new OpenSslOperationBudget(this.#opensslTimeoutMs);
            // Keep both reviewed OpenSSL launch boundaries in this public method while the FIFO
            // worker owns the surrounding filesystem and certificate-policy checks.
            const runWithSan = (
                args: string[],
                options: { env: NodeJS.ProcessEnv; maxBuffer: number }
            ): Promise<unknown> =>
                budget!.run(
                    boundedOptions => this.#run("/usr/bin/openssl", args, boundedOptions),
                    options
                );
            const runWithConfig = (
                args: string[],
                options: { env: NodeJS.ProcessEnv; maxBuffer: number }
            ): Promise<unknown> =>
                budget!.run(
                    boundedOptions => this.#run("/usr/bin/openssl", args, boundedOptions),
                    options
                );
            try {
                return await this.#ensureSelfSignedForPolicy(policy, budget, runWithSan, runWithConfig);
            } finally {
                budget.close();
            }
        });
        const tracked = operation.finally(() => {
            if (this.#adjacentSelfSignedWork?.promise === tracked) this.#adjacentSelfSignedWork = null;
        });
        this.#adjacentSelfSignedWork = { key: policy.key, promise: tracked };
        this.#selfSignedTail = tracked
            .then(() => undefined, () => undefined)
            .then(() => budget?.waitForOwnershipSettlement())
            .then(() => undefined, () => undefined);
        return tracked;
    }

    async #ensureSelfSignedForPolicy(
        policy: SelfSignedIdentityPolicy,
        budget: OpenSslOperationBudget,
        runWithSan: (
            args: string[],
            options: { env: NodeJS.ProcessEnv; maxBuffer: number }
        ) => Promise<unknown>,
        runWithConfig: (
            args: string[],
            options: { env: NodeJS.ProcessEnv; maxBuffer: number }
        ) => Promise<unknown>
    ): Promise<TlsMaterial> {
        const directory = ensureOwnerOnlyDirectory(this.#dir);
        const acquisitionNow = this.#now();
        const record = readOwnerOnlyFileBuffer(
            directory,
            SELF_SIGNED_MATERIAL_FILE,
            SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
        );
        if (record !== null) {
            const existing = parseSelfSignedMaterialRecord(record);
            if (existing !== null && selfSignedMaterialIsReusable(existing, policy, acquisitionNow)) return existing;
            // A present record owns the active generation. Regeneration is safe, but silently
            // rolling back to older legacy PEM names would resurrect stale key material.
            this.#logger.warn("stored self-signed material record is invalid; outcome=regenerating");
        } else {
            // Legacy compatibility is read-only: inspect both paths even if one is absent so
            // a hostile entry at either name cannot be hidden by short-circuiting the pair.
            const existingKey = readBoundedOwnerOnlyText(directory, SELF_SIGNED_KEY_FILE);
            const existingCert = readBoundedOwnerOnlyText(directory, SELF_SIGNED_CERT_FILE);
            if (existingKey !== null && existingCert !== null) {
                const existing = { key: existingKey, cert: existingCert };
                if (selfSignedMaterialIsReusable(existing, policy, acquisitionNow)) return existing;
                this.#logger.warn("stored self-signed certificate is invalid; outcome=regenerating");
            }
        }

        const sanList = policy.sanList;
        const base = [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            "/dev/stdout",
            "-out",
            "/dev/stdout",
            "-days",
            "825",
            "-subj",
            `/CN=${SELF_SIGNED_COMMON_NAME}`
        ];
        const execOptions = {
            env: minimalChildProcessEnv(),
            maxBuffer: SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
        };
        let output: unknown;
        try {
            output = await runWithSan(
                [...base, "-addext", `subjectAltName=${sanList}`],
                execOptions
            );
        } catch (error) {
            if (error instanceof OpenSslOperationTimeoutError) throw error;
            if (!isOpenSslAddExtUnsupported(error)) {
                // eslint-disable-next-line preserve-caught-error -- OpenSSL causes may expose PEM, process, or path details.
                throw new Error(SELF_SIGNED_GENERATION_FAILED_MESSAGE);
            }
            this.#logger.warn(
                `self-signed certificate SAN extension unavailable; fallback=san-config; ${formatSafeErrorMetadata(error)}`
            );
            output = await this.#generateSelfSignedWithConfig(
                directory,
                base,
                sanList,
                execOptions,
                budget,
                runWithConfig
            );
        }
        const candidate = parseCombinedSelfSignedOutput(output);
        if (
            candidate === null ||
            !selfSignedMaterialIsReusable(candidate, policy, this.#now())
        ) {
            throw new Error(INVALID_GENERATED_SELF_SIGNED_MESSAGE);
        }

        // The certificate and private key have one durable commit boundary. A crash exposes
        // either the prior record (or its absence) or this complete record, never a mixed pair.
        const serialized = serializeSelfSignedMaterialRecord(candidate);
        if (Buffer.byteLength(serialized) > SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES) {
            throw new Error(OVERSIZED_SELF_SIGNED_MATERIAL_MESSAGE);
        }
        writeOwnerOnlyFileAtomic(directory, SELF_SIGNED_MATERIAL_FILE, serialized);

        // Do not publish bytes merely because rename returned. Reopen the authoritative path,
        // apply the same bound/schema/pair checks, and require the exact generation we staged.
        const committedRecord = readOwnerOnlyFileBuffer(
            directory,
            SELF_SIGNED_MATERIAL_FILE,
            SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
        );
        const committed = committedRecord === null ? null : parseSelfSignedMaterialRecord(committedRecord);
        if (
            committed === null ||
            committed.key !== candidate.key ||
            committed.cert !== candidate.cert ||
            !selfSignedMaterialIsReusable(committed, policy, this.#now())
        ) {
            throw new Error(INVALID_PERSISTED_SELF_SIGNED_MATERIAL_MESSAGE);
        }
        this.#logger.info("generated self-signed certificate");
        return committed;
    }

    async #generateSelfSignedWithConfig(
        parent: OwnerOnlyDirectory,
        base: string[],
        sanList: string,
        execOptions: { env: NodeJS.ProcessEnv; maxBuffer: number },
        budget: OpenSslOperationBudget,
        runWithConfig: (
            args: string[],
            options: { env: NodeJS.ProcessEnv; maxBuffer: number }
        ) => Promise<unknown>
    ): Promise<unknown> {
        const staging = ensureOwnerOnlyDirectory(
            fs.mkdtempSync(path.join(parent.path, SELF_SIGNED_STAGING_PREFIX))
        );
        const config = selfSignedOpenSslConfig(sanList);
        let output: unknown;
        let failure: Error | null = null;
        try {
            writeOwnerOnlyFileAtomic(staging, "openssl.cnf", config);
            output = await runWithConfig(
                [...base, "-config", path.join(staging.path, "openssl.cnf"), "-extensions", "gator_san"],
                execOptions
            );
            assertOwnerOnlyDirectory(staging);
        } catch (error) {
            failure = error instanceof OpenSslOperationTimeoutError
                ? error
                : new Error(SELF_SIGNED_GENERATION_FAILED_MESSAGE);
        } finally {
            try {
                await budget.cleanupAfterPhysicalSettlement(
                    () => cleanupSelfSignedConfigDirectory(staging),
                    () => this.#logger.warn(
                        "self-signed OpenSSL config cleanup failed after timeout; outcome=retained"
                    )
                );
            } catch {
                failure ??= new Error(SELF_SIGNED_GENERATION_FAILED_MESSAGE);
            }
        }
        if (failure) throw failure;
        return output;
    }
}

/**
 * Snapshot one configured TLS file through the descriptor opened for this exact call. Symlinks stay
 * compatible: the regular-file target selected by open() is authoritative, while later pathname
 * replacement cannot redirect the read. Every failure is collapsed to one path- and parser-free
 * error before the caller can publish any bytes.
 */
function readCustomTlsFileSnapshot(filePath: string): string {
    let descriptor: number | null = null;
    let snapshot: string | null = null;
    let failed = false;

    try {
        descriptor = fs.openSync(
            filePath,
            fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
        );
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (
            !before.isFile() ||
            before.size <= 0n ||
            before.size > BigInt(CUSTOM_TLS_FILE_MAX_BYTES)
        ) {
            throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        }

        const size = Number(before.size);
        const bytes = readExactCustomTlsBytes(descriptor, size);

        // A byte beyond the captured size proves the source grew after the first fstat. The second
        // descriptor check also rejects size or modification-metadata changes during the first read.
        if (fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0) {
            throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        }
        const between = fs.fstatSync(descriptor, { bigint: true });
        if (
            !between.isFile() ||
            between.dev !== before.dev ||
            between.ino !== before.ino ||
            between.size !== before.size ||
            between.mtimeNs !== before.mtimeNs ||
            between.ctimeNs !== before.ctimeNs
        ) {
            throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        }

        // Some filesystems expose timestamps too coarsely to prove a same-length file stayed fixed.
        // Require a second exact positional read to match and recheck metadata after that read.
        const confirmation = readExactCustomTlsBytes(descriptor, size);
        if (
            !confirmation.equals(bytes) ||
            fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0
        ) {
            throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        if (
            !after.isFile() ||
            after.dev !== before.dev ||
            after.ino !== before.ino ||
            after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs ||
            after.ctimeNs !== before.ctimeNs
        ) {
            throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        }
        snapshot = bytes.toString("utf8");
    } catch {
        failed = true;
    }

    if (descriptor !== null) {
        try {
            fs.closeSync(descriptor);
        } catch {
            failed = true;
        }
    }

    if (failed || snapshot === null) throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
    return snapshot;
}

function readExactCustomTlsBytes(descriptor: number, size: number): Buffer {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
        const read = fs.readSync(descriptor, bytes, offset, size - offset, offset);
        if (read <= 0) throw new Error(INVALID_CUSTOM_TLS_FILE_MESSAGE);
        offset += read;
    }
    return bytes;
}

function matchingTlsCertificate(material: TlsMaterial): X509Certificate {
    try {
        const privatePublicKey = createPublicKey(createPrivateKey(material.key)).export({
            format: "der",
            type: "spki"
        });
        const certificate = new X509Certificate(material.cert);
        const certificatePublicKey = certificate.publicKey.export({
            format: "der",
            type: "spki"
        });
        if (!privatePublicKey.equals(certificatePublicKey)) throw new Error(INVALID_TLS_PAIR_MESSAGE);
        return certificate;
    } catch {
        // Never expose parser/OpenSSL prose, PEM bytes, or a caller-provided path at this boundary.
        throw new Error(INVALID_TLS_PAIR_MESSAGE);
    }
}

export function assertMatchingTlsPair(material: TlsMaterial): void {
    void matchingTlsCertificate(material);
}

function assertCertificateCurrentlyValid(certificate: X509Certificate, now: () => number): void {
    try {
        const currentTime = now();
        const validFrom = new Date(certificate.validFrom).getTime();
        const validTo = new Date(certificate.validTo).getTime();
        if (
            !Number.isFinite(currentTime) ||
            !Number.isFinite(validFrom) ||
            !Number.isFinite(validTo) ||
            currentTime < validFrom ||
            currentTime >= validTo
        ) {
            throw new Error(INVALID_CUSTOM_TLS_VALIDITY_MESSAGE);
        }
    } catch {
        throw new Error(INVALID_CUSTOM_TLS_VALIDITY_MESSAGE);
    }
}

function selfSignedIdentityPolicy(commonName: string, sans: readonly string[]): SelfSignedIdentityPolicy {
    const hosts: CertificateHost[] = [
        { kind: "dns", value: "localhost" },
        { kind: "ip", value: "127.0.0.1" }
    ];
    let sanList = hosts.map(toSanEntry).join(",");
    const add = (value: string): void => {
        const host = normalizedCertificateHost(value);
        if (!host) throw new Error(INVALID_SELF_SIGNED_HOST_MESSAGE);
        if (hosts.some(candidate => candidate.kind === host.kind && candidate.value === host.value)) return;
        const nextSanList = `${sanList},${toSanEntry(host)}`;
        if (
            Buffer.byteLength(selfSignedOpenSslConfig(nextSanList), "utf8") >
            SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
        ) throw new Error(INVALID_SELF_SIGNED_HOST_MESSAGE);
        hosts.push(host);
        sanList = nextSanList;
    };

    // "Gator" is the established display-only default CN. Any other value is an identity and
    // must pass the same strict parser used for SAN entries.
    if (commonName !== "Gator") add(commonName);
    for (const value of sans) add(value);

    const key = hosts
        .map(host => `${host.kind}:${host.value}`)
        .sort()
        .join("\n");
    return {
        hosts,
        key,
        sanList
    };
}

function selfSignedMaterialIsReusable(
    material: TlsMaterial,
    policy: SelfSignedIdentityPolicy,
    now: number
): boolean {
    try {
        const certificate = matchingTlsCertificate(material);
        if (!certificate.checkIssued(certificate) || !certificate.verify(certificate.publicKey)) return false;
        const validFrom = new Date(certificate.validFrom).getTime();
        const validTo = new Date(certificate.validTo).getTime();
        if (!Number.isFinite(now) || !Number.isFinite(validFrom) || !Number.isFinite(validTo)) return false;
        if (now < validFrom || now >= validTo || validTo - now <= SELF_SIGNED_RENEWAL_WINDOW_MS) return false;
        const certificateHosts = exactCertificateSanHosts(certificate);
        if (certificateHosts === null || certificateHosts.length !== policy.hosts.length) return false;
        const expected = new Set(policy.hosts.map(certificateHostKey));
        return certificateHosts.every(host => expected.has(certificateHostKey(host))) &&
            new Set(certificateHosts.map(certificateHostKey)).size === certificateHosts.length;
    } catch {
        return false;
    }
}

function exactCertificateSanHosts(certificate: X509Certificate): CertificateHost[] | null {
    const subjectAltName = certificate.subjectAltName;
    if (
        !subjectAltName ||
        Buffer.byteLength(subjectAltName, "utf8") > SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
    ) return null;

    const hosts: CertificateHost[] = [];
    for (const entry of subjectAltName.split(", ")) {
        let host: CertificateHost | null;
        if (entry.startsWith("DNS:")) {
            host = normalizedCertificateHost(entry.slice("DNS:".length));
            if (host?.kind === "ip") return null;
        } else if (entry.startsWith("IP Address:")) {
            host = normalizedCertificateHost(entry.slice("IP Address:".length));
            if (host?.kind !== "ip") return null;
        } else {
            return null;
        }
        if (!host) return null;
        hosts.push(host);
    }
    return hosts;
}

function certificateHostKey(host: CertificateHost): string {
    return `${host.kind}:${host.value}`;
}

function parseSelfSignedMaterialRecord(contents: Buffer): TlsMaterial | null {
    try {
        const parsed: unknown = JSON.parse(contents.toString("utf8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
        const record = parsed as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        if (
            keys.length !== 3 ||
            keys[0] !== "cert" ||
            keys[1] !== "key" ||
            keys[2] !== "version" ||
            record.version !== SELF_SIGNED_MATERIAL_RECORD_VERSION ||
            typeof record.cert !== "string" ||
            typeof record.key !== "string"
        ) {
            return null;
        }
        const material = { cert: record.cert, key: record.key };
        assertMatchingTlsPair(material);
        return material;
    } catch {
        // The parser boundary never reflects malformed PEM/JSON contents or filesystem paths.
        return null;
    }
}

function serializeSelfSignedMaterialRecord(material: TlsMaterial): string {
    return JSON.stringify({
        version: SELF_SIGNED_MATERIAL_RECORD_VERSION,
        cert: material.cert,
        key: material.key
    });
}

function parseCombinedSelfSignedOutput(result: unknown): TlsMaterial | null {
    try {
        if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
        const output = result as Record<string, unknown>;
        const stdout = commandOutputText(output.stdout);
        const stderr = commandOutputText(output.stderr);
        if (stdout === null || stderr === null) return null;
        if (
            Buffer.byteLength(stdout, "utf8") > SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES ||
            Buffer.byteLength(stderr, "utf8") > SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
        ) return null;

        const blocks: Array<{ label: string; pem: string; start: number; end: number }> = [];
        const blockPattern = /-----BEGIN ([A-Z ]+)-----\r?\n[\s\S]*?-----END \1-----/g;
        for (const match of stdout.matchAll(blockPattern)) {
            const start = match.index;
            if (start === undefined) return null;
            blocks.push({ label: match[1]!, pem: match[0], start, end: start + match[0].length });
        }
        if (blocks.length !== 2) return null;
        let cursor = 0;
        for (const block of blocks) {
            if (stdout.slice(cursor, block.start).trim() !== "") return null;
            cursor = block.end;
        }
        if (stdout.slice(cursor).trim() !== "") return null;

        const certificateBlocks = blocks.filter(block => block.label === "CERTIFICATE");
        const privateKeyBlocks = blocks.filter(block =>
            block.label === "PRIVATE KEY" || block.label === "RSA PRIVATE KEY"
        );
        if (certificateBlocks.length !== 1 || privateKeyBlocks.length !== 1) return null;
        const cert = canonicalPemBlock(certificateBlocks[0]!.pem, "CERTIFICATE");
        const key = canonicalPemBlock(privateKeyBlocks[0]!.pem, privateKeyBlocks[0]!.label);
        if (cert === null || key === null) return null;
        return { cert, key };
    } catch {
        return null;
    }
}

function commandOutputText(value: unknown): string | null {
    if (typeof value === "string") return value;
    return Buffer.isBuffer(value) ? value.toString("utf8") : null;
}

function canonicalPemBlock(pem: string, label: string): string | null {
    const normalized = pem.replace(/\r\n/g, "\n");
    const bodyPattern = new RegExp(
        `^-----BEGIN ${label}-----\\n(?:[A-Za-z0-9+/]+={0,2}\\n)+-----END ${label}-----$`
    );
    return bodyPattern.test(normalized) ? `${normalized}\n` : null;
}

function ownerOnlyDirectoryIsEmpty(directory: OwnerOnlyDirectory): boolean {
    assertOwnerOnlyDirectory(directory);
    const opened = fs.opendirSync(directory.path, { bufferSize: 1 });
    let empty: boolean;
    let primaryFailure = false;
    try {
        empty = opened.readSync() === null;
    } catch (error) {
        primaryFailure = true;
        throw error;
    } finally {
        try {
            opened.closeSync();
        } catch (error) {
            if (!primaryFailure) {
                // eslint-disable-next-line no-unsafe-finally -- A close failure surfaces only without a primary read failure.
                throw error;
            }
        }
    }
    assertOwnerOnlyDirectory(directory);
    return empty;
}

function cleanupSelfSignedConfigDirectory(staging: OwnerOnlyDirectory): void {
    assertOwnerOnlyDirectory(staging);
    removeOwnerOnlyFile(staging, "openssl.cnf");
    assertOwnerOnlyDirectory(staging);
    if (!ownerOnlyDirectoryIsEmpty(staging)) {
        throw new Error(SELF_SIGNED_GENERATION_FAILED_MESSAGE);
    }
    assertOwnerOnlyDirectory(staging);
    fs.rmdirSync(staging.path);
}

function cleanupCsrDirectory(directory: OwnerOnlyDirectory): void {
    assertOwnerOnlyDirectory(directory);
    removeOwnerOnlyFile(directory, "key.pem");
    removeOwnerOnlyFile(directory, "csr.der");
    assertOwnerOnlyDirectory(directory);
    if (!ownerOnlyDirectoryIsEmpty(directory)) throw new Error(CSR_CLEANUP_FAILED_MESSAGE);
    assertOwnerOnlyDirectory(directory);
    fs.rmdirSync(directory.path);
}

function selfSignedOpenSslConfig(sanList: string): string {
    return [
        "[req]",
        "distinguished_name=gator_dn",
        "[gator_dn]",
        "[gator_san]",
        `subjectAltName=${sanList}`,
        ""
    ].join("\n");
}

function readBoundedOwnerOnlyText(directory: OwnerOnlyDirectory, fileName: string): string | null {
    return readOwnerOnlyFileBuffer(
        directory,
        fileName,
        SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
    )?.toString("utf8") ?? null;
}

function requiredBoundedCsrArtifact(directory: OwnerOnlyDirectory, fileName: string): Buffer {
    try {
        const contents = readOwnerOnlyFileBuffer(directory, fileName, CSR_ARTIFACT_MAX_BYTES);
        if (contents === null || contents.length === 0) throw new Error(CSR_GENERATION_FAILED_MESSAGE);
        return contents;
    } catch {
        throw new Error(CSR_GENERATION_FAILED_MESSAGE);
    }
}

function normalizedDnsName(value: string): string | null {
    // WHATWG's IDNA conversion treats some URL delimiters as terminators (for example, `a/b`
    // becomes `a`). Reject them first so malformed configuration cannot silently change identity.
    if (/[/\\:@?#\s]/u.test(value)) return null;
    const ascii = domainToASCII(value).toLowerCase();
    if (!ascii || ascii.length > 253 || ascii.includes("*")) return null;
    const labels = ascii.split(".");
    if (
        labels.some(label =>
            label.length === 0 ||
            label.length > 63 ||
            !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
        )
    ) return null;
    return ascii;
}

export function normalizedCertificateHost(configuredHost: string): CertificateHost | null {
    let host = configuredHost.trim().toLowerCase();
    if (!host) return null;

    if (host.startsWith("[") || host.endsWith("]")) {
        if (!(host.startsWith("[") && host.endsWith("]"))) return null;
        const possibleIp = host.slice(1, -1);
        return isIP(possibleIp) !== 6 ? null : { kind: "ip", value: canonicalIpAddress(possibleIp) };
    }

    if (host.endsWith(".")) host = host.slice(0, -1);
    if (!host) return null;
    if (isIP(host) !== 0) return { kind: "ip", value: canonicalIpAddress(host) };

    if (host.startsWith("*.")) {
        const suffix = normalizedDnsName(host.slice(2));
        return suffix && suffix.includes(".") && suffix.length + 2 <= 253
            ? { kind: "wildcard", value: `*.${suffix}` }
            : null;
    }

    const ascii = normalizedDnsName(host);
    return ascii ? { kind: "dns", value: ascii } : null;
}

function canonicalIpAddress(value: string): string {
    if (isIP(value) === 4) return value;
    const hostname = new URL(`http://[${value}]/`).hostname;
    return hostname.slice(1, -1).toLowerCase();
}

export function certificateMatchesConfiguredHost(
    certificate: X509Certificate,
    configuredHost: string
): boolean {
    const host = normalizedCertificateHost(configuredHost);
    if (!host) return false;
    if (host.kind === "ip") return certificate.checkIP(host.value) !== undefined;
    if (host.kind === "dns") {
        return certificate.checkHost(host.value, CERTIFICATE_HOST_MATCH_OPTIONS) !== undefined;
    }
    const probe = `gator-wildcard-probe.${host.value.slice(2)}`;
    return certificate.checkHost(probe, CERTIFICATE_HOST_MATCH_OPTIONS)?.toLowerCase() === host.value;
}

/** Turn a normalized host into the right SAN entry. */
function toSanEntry(host: CertificateHost): string {
    return host.kind === "ip" ? `IP:${host.value}` : `DNS:${host.value}`;
}

/** Extract a bare hostname from a possibly-URL config value, for the cert SAN. */
export function hostFromServerAddress(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    try {
        return new URL(value).hostname.replace(/^\[|\]$/g, "") || undefined;
    } catch {
        return undefined;
    }
}

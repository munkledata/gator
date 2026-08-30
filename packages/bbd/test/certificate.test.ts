import { after as afterAll, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import {
    assertMatchingTlsPair,
    CertificateService as ProductionCertificateService,
    hostFromServerAddress,
    nativeCertificateCommandRunner,
    normalizedCertificateHost,
    type CertificateCommandRunner
} from "../src/networking/CertificateService";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { OwnerOnlyCommitOutcomeUnknownError } from "../src/core/ownerOnlyFs";

const silent = createConsoleLogger("t", { level: "fatal" });
const OPENSSL_PATH = "/usr/bin/openssl";
const INVALID_TLS_PAIR_MESSAGE = "TLS certificate and private key are invalid or do not match";
const INVALID_SELF_SIGNED_HOST_MESSAGE = "Self-signed certificate hostname is invalid";
const INVALID_GENERATED_SELF_SIGNED_MESSAGE = "Generated self-signed certificate is invalid";
const INVALID_PERSISTED_SELF_SIGNED_MATERIAL_MESSAGE = "Persisted self-signed certificate material is invalid";
const SELF_SIGNED_GENERATION_FAILED_MESSAGE = "Self-signed certificate generation failed";
const CSR_GENERATION_FAILED_MESSAGE = "Certificate CSR generation failed";
const CERTIFICATE_GENERATION_TIMEOUT_MESSAGE = "Certificate generation timed out";
const SELF_SIGNED_MATERIAL_FILE = "self-signed-material.json";
const SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES = 128 * 1024;
const ACME_FILE_NAMES = ["acme-account.pem", "le-material.json", "le-key.pem", "le-cert.pem"] as const;

const TEST_PRIVATE_TEMPORARY_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-private-tmp-"));
afterAll(() => fs.rmSync(TEST_PRIVATE_TEMPORARY_DIRECTORY, { recursive: true, force: true }));

type CertificateServiceOptions = Omit<
    ConstructorParameters<typeof ProductionCertificateService>[2],
    "privateTemporaryDirectory"
>;

/** Preserve the pre-migration test call shape while keeping production scratch ownership required. */
class CertificateService extends ProductionCertificateService {
    constructor(certsDir: string, logger: Logger, options: CertificateServiceOptions = {}) {
        super(certsDir, logger, {
            ...options,
            privateTemporaryDirectory: TEST_PRIVATE_TEMPORARY_DIRECTORY
        });
    }
}

function recordingLogger(): { logger: Logger; calls: Array<{ level: LogLevel; message: string; args: unknown[] }> } {
    const calls: Array<{ level: LogLevel; message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const push = (level: LogLevel) => (message: string, ...args: unknown[]) => {
        calls.push({ level, message, args });
    };
    logger = {
        trace: push("trace"),
        debug: push("debug"),
        info: push("info"),
        warn: push("warn"),
        error: push("error"),
        fatal: push("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

function addExtUnsupportedError(
    message: string,
    stderr: string | Buffer = "req: Unknown option: -addext\n",
    metadata: Record<string, unknown> = {}
): Error & { stderr: string | Buffer } {
    return Object.assign(new Error(message), metadata, { stderr });
}

const hasOpenssl = (() => {
    try {
        execFileSync(OPENSSL_PATH, ["version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
})();

function generateFixturePair(
    root: string,
    name: string,
    options: { commonName?: string; days?: number; subjectAltNames?: readonly string[] } = {}
): { key: string; cert: string } {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    const keyPath = path.join(directory, "key.pem");
    const certPath = path.join(directory, "cert.pem");
    const args = [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            String(options.days ?? 825),
            "-subj",
            `/CN=${options.commonName ?? name}`
        ];
    const subjectAltNames = options.subjectAltNames ?? ["DNS:localhost", "IP:127.0.0.1"];
    if (subjectAltNames.length > 0) args.push("-addext", `subjectAltName=${subjectAltNames.join(",")}`);
    execFileSync(OPENSSL_PATH, args, { stdio: "ignore" });
    return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
}

function generateCaIssuedFixture(
    root: string,
    name: string,
    subjectAltNames: readonly string[]
): { key: string; cert: string } {
    const caDirectory = path.join(root, `${name}-ca`);
    const leafDirectory = path.join(root, name);
    fs.mkdirSync(caDirectory, { recursive: true });
    fs.mkdirSync(leafDirectory, { recursive: true });
    const caKeyPath = path.join(caDirectory, "key.pem");
    const caCertPath = path.join(caDirectory, "cert.pem");
    const keyPath = path.join(leafDirectory, "key.pem");
    const csrPath = path.join(leafDirectory, "request.csr");
    const certPath = path.join(leafDirectory, "cert.pem");
    const extensionsPath = path.join(leafDirectory, "extensions.cnf");
    execFileSync(
        OPENSSL_PATH,
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            caKeyPath,
            "-out",
            caCertPath,
            "-days",
            "2000",
            "-subj",
            `/CN=${name}-issuer`
        ],
        { stdio: "ignore" }
    );
    execFileSync(
        OPENSSL_PATH,
        [
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            csrPath,
            "-subj",
            `/CN=${name}`
        ],
        { stdio: "ignore" }
    );
    fs.writeFileSync(extensionsPath, `[leaf]\nsubjectAltName=${subjectAltNames.join(",")}\n`, { mode: 0o600 });
    execFileSync(
        OPENSSL_PATH,
        [
            "x509",
            "-req",
            "-in",
            csrPath,
            "-CA",
            caCertPath,
            "-CAkey",
            caKeyPath,
            "-CAcreateserial",
            "-out",
            certPath,
            "-days",
            "825",
            "-extfile",
            extensionsPath,
            "-extensions",
            "leaf"
        ],
        { stdio: "ignore" }
    );
    return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
}

function assertMatchingPair(material: { key: string; cert: string }): void {
    const privatePublicKey = createPublicKey(createPrivateKey(material.key)).export({ format: "der", type: "spki" });
    const certificatePublicKey = new X509Certificate(material.cert).publicKey.export({ format: "der", type: "spki" });
    assert.deepEqual(privatePublicKey, certificatePublicKey);
}

function tamperOnlyCertificateSignature(material: { key: string; cert: string }): { key: string; cert: string } {
    const original = new X509Certificate(material.cert);
    const raw = Buffer.from(original.raw);
    const signatureByteOffset = raw.length - 1;
    raw.writeUInt8(raw.readUInt8(signatureByteOffset) ^ 1, signatureByteOffset);
    const encoded = raw.toString("base64");
    const cert = `-----BEGIN CERTIFICATE-----\n${encoded.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
    const tampered = new X509Certificate(cert);

    assertMatchingPair({ key: material.key, cert });
    assert.equal(tampered.subject, original.subject);
    assert.equal(tampered.issuer, original.issuer);
    assert.equal(tampered.subjectAltName, original.subjectAltName);
    assert.equal(tampered.validFrom, original.validFrom);
    assert.equal(tampered.validTo, original.validTo);
    assert.equal(tampered.checkIssued(tampered), true);
    assert.equal(tampered.verify(tampered.publicKey), false);
    assert.ok(new Date(tampered.validFrom).getTime() <= Date.now());
    assert.ok(new Date(tampered.validTo).getTime() - Date.now() > 30 * 24 * 60 * 60 * 1000);

    return { key: material.key, cert };
}

function writePairOutputs(
    args: string[],
    material: { key: string; cert: string },
    order: "cert-key" | "key-cert" = "key-cert"
): { stdout: string; stderr: string } {
    const keyOutIndex = args.indexOf("-keyout");
    const certOutIndex = args.indexOf("-out");
    assert.notEqual(keyOutIndex, -1, "self-signed command has a key output");
    assert.notEqual(certOutIndex, -1, "self-signed command has a certificate output");
    if (args[keyOutIndex + 1] === "/dev/stdout" && args[certOutIndex + 1] === "/dev/stdout") {
        return {
            stdout: order === "key-cert"
                ? `${material.key.trimEnd()}\n${material.cert.trimEnd()}\n`
                : `${material.cert.trimEnd()}\n${material.key.trimEnd()}\n`,
            stderr: ""
        };
    }
    fs.writeFileSync(args[keyOutIndex + 1]!, material.key);
    fs.writeFileSync(args[certOutIndex + 1]!, material.cert);
    return { stdout: "", stderr: "" };
}

function materialRecord(
    material: { key: string; cert: string },
    overrides: Record<string, unknown> = {}
): string {
    return JSON.stringify({ version: 1, cert: material.cert, key: material.key, ...overrides });
}

function writeLegacyPair(
    directory: string,
    material: { key: string; cert: string },
    mode = 0o600
): void {
    fs.writeFileSync(path.join(directory, "key.pem"), material.key, { mode });
    fs.writeFileSync(path.join(directory, "cert.pem"), material.cert, { mode });
}

function permissionMode(filePath: string): number {
    return fs.statSync(filePath).mode & 0o777;
}

function fileSnapshot(filePath: string): { dev: bigint; ino: bigint; bytes: Buffer; mode: number } {
    const stats = fs.statSync(filePath, { bigint: true });
    return {
        dev: stats.dev,
        ino: stats.ino,
        bytes: fs.readFileSync(filePath),
        mode: Number(stats.mode & 0o777n)
    };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
    let resolve!: () => void;
    const promise = new Promise<void>(resolvePromise => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const after = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitForPath(filePath: string, timeoutMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(filePath)) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path.basename(filePath)}`);
        await after(5);
    }
}

test(
    "assertMatchingTlsPair accepts one pair and rejects mismatched or malformed material with a fixed error",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-validator-"));
        const privateCanary = "PRIVATE_EXPORTED_VALIDATOR_CANARY /Users/alice/key.pem";
        try {
            const first = generateFixturePair(root, "first");
            const second = generateFixturePair(root, "second");
            assert.doesNotThrow(() => assertMatchingTlsPair(first));
            for (const material of [
                { cert: first.cert, key: second.key },
                { cert: first.cert, key: privateCanary }
            ]) {
                assert.throws(
                    () => assertMatchingTlsPair(material),
                    (error: Error) =>
                        error.message === INVALID_TLS_PAIR_MESSAGE &&
                        !error.message.includes(privateCanary) &&
                        !error.message.includes(root)
                );
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("loadFrom rejects malformed custom TLS material with one fixed non-reflective error", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-malformed-"));
    const privateCanary = "PRIVATE_MALFORMED_TLS_KEY /Users/alice/private-key.pem";
    const certificateCanary = "PRIVATE_MALFORMED_TLS_CERT https://user:pass@example.test";
    try {
        const certPath = path.join(dir, "custom-cert.pem");
        const keyPath = path.join(dir, "custom-key.pem");
        fs.writeFileSync(certPath, certificateCanary);
        fs.writeFileSync(keyPath, privateCanary);
        const service = new CertificateService(dir, silent);

        assert.throws(
            () => service.loadFrom(certPath, keyPath),
            (error: Error) =>
                error.message === INVALID_TLS_PAIR_MESSAGE &&
                !error.message.includes(privateCanary) &&
                !error.message.includes(certificateCanary) &&
                !error.message.includes(dir)
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "loadFrom rejects a certificate and private key from different valid pairs",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-mismatch-"));
        try {
            const first = generateFixturePair(dir, "first");
            const second = generateFixturePair(dir, "second");
            const certPath = path.join(dir, "custom-cert.pem");
            const keyPath = path.join(dir, "custom-key.pem");
            fs.writeFileSync(certPath, first.cert);
            fs.writeFileSync(keyPath, second.key);

            assert.throws(
                () => new CertificateService(dir, silent).loadFrom(certPath, keyPath),
                (error: Error) => error.message === INVALID_TLS_PAIR_MESSAGE
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "ensureSelfSigned rejects an invalid requested identity before filesystem or OpenSSL effects",
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-identity-invalid-"));
        const dir = path.join(root, "certs");
        const privateCanary = "PRIVATE_SELF_SIGNED_HOST /Users/alice/key.pem?token=secret";
        let runCalls = 0;
        try {
            const service = new CertificateService(dir, silent, {
                run: async () => {
                    runCalls += 1;
                }
            });
            await assert.rejects(
                () => service.ensureSelfSigned("Gator", [`https://${privateCanary}`]),
                (error: Error) =>
                    error.message === INVALID_SELF_SIGNED_HOST_MESSAGE &&
                    !error.message.includes(privateCanary) &&
                    !error.message.includes(root)
            );
            assert.equal(runCalls, 0);
            assert.equal(fs.existsSync(dir), false, "invalid identity is rejected before creating the cert directory");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("certificate identity normalization is strict, canonical, and bounded before effects", async () => {
    const exactWildcard = `*.${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(59)}`;
    const oversizedWildcard = `${exactWildcard}d`;
    assert.equal(exactWildcard.length, 253);
    assert.equal(oversizedWildcard.length, 254);

    assert.deepEqual(normalizedCertificateHost(" BÜCHER.Example. "), {
        kind: "dns",
        value: "xn--bcher-kva.example"
    });
    assert.deepEqual(normalizedCertificateHost("2001:0DB8:0:0:0:0:0:1"), {
        kind: "ip",
        value: "2001:db8::1"
    });
    assert.deepEqual(normalizedCertificateHost("[2001:db8::1]"), {
        kind: "ip",
        value: "2001:db8::1"
    });
    assert.deepEqual(normalizedCertificateHost(exactWildcard), {
        kind: "wildcard",
        value: exactWildcard
    });

    const invalid = [
        "[127.0.0.1]",
        oversizedWildcard,
        "*.localhost",
        "bad_name.example",
        "-bad.example",
        "bad-.example",
        "two..dots.example",
        "example.test/path",
        "example.test\nsubjectAltName=DNS:injected.example"
    ];
    for (const value of invalid) assert.equal(normalizedCertificateHost(value), null, value);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-normalizer-effects-"));
    try {
        for (const [index, value] of invalid.entries()) {
            const dir = path.join(root, String(index));
            let runCalls = 0;
            const service = new CertificateService(dir, silent, {
                run: async () => {
                    runCalls += 1;
                }
            });
            await assert.rejects(
                () => service.ensureSelfSigned("Gator", [value]),
                (error: Error) => error.message === INVALID_SELF_SIGNED_HOST_MESSAGE,
                value
            );
            assert.equal(runCalls, 0, value);
            assert.equal(fs.existsSync(dir), false, value);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test(
    "equivalent IPv6 identities share one canonical adjacent policy operation",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-ipv6-policy-"));
        const canonical = "2001:db8::1";
        let runCalls = 0;
        try {
            const candidate = generateFixturePair(root, "ipv6-candidate", {
                commonName: "Gator",
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `IP:${canonical}`]
            });
            const service = new CertificateService(path.join(root, "certs"), silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    return writePairOutputs(args, candidate);
                }
            });
            const expanded = service.ensureSelfSigned("Gator", ["2001:0DB8:0:0:0:0:0:1"]);
            const bracketed = service.ensureSelfSigned("Gator", ["[2001:db8::1]"]);
            assert.strictEqual(bracketed, expanded);
            assert.deepEqual(await expanded, candidate);
            assert.equal(runCalls, 1);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("the complete self-signed SAN policy is bounded before filesystem or OpenSSL effects", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-san-policy-bound-"));
    const dir = path.join(root, "certs");
    const label = "a".repeat(63);
    const identities = Array.from({ length: 700 }, (_, index) => `host-${index}.${label}.${label}.${label}`);
    let runCalls = 0;
    try {
        const service = new CertificateService(dir, silent, {
            run: async () => {
                runCalls += 1;
                return { stdout: "", stderr: "" };
            }
        });
        await assert.rejects(
            () => service.ensureSelfSigned("Gator", identities),
            (error: Error) => error.message === INVALID_SELF_SIGNED_HOST_MESSAGE
        );
        assert.equal(runCalls, 0);
        assert.equal(fs.existsSync(dir), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test(
    "self-signed reuse requires current identity, self-signature, validity, and more than 30 days remaining",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-reuse-policy-"));
        const identity = "wanted.example.test";
        const sans = ["DNS:localhost", "IP:127.0.0.1", `DNS:${identity}`];
        try {
            const reusable = generateFixturePair(root, "reusable", { days: 825, subjectAltNames: sans });
            const tamperedSignature = tamperOnlyCertificateSignature(reusable);
            const wrongIdentity = generateFixturePair(root, "wrong-identity", {
                days: 825,
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", "DNS:other.example.test"]
            });
            const caIssued = generateCaIssuedFixture(root, "ca-issued", sans);
            const shortLived = generateFixturePair(root, "short-lived", { days: 1, subjectAltNames: sans });
            const renewalDue = generateFixturePair(root, "renewal-due", { days: 825, subjectAltNames: sans });
            const candidate = generateFixturePair(root, "replacement", { days: 2000, subjectAltNames: sans });
            const reusableCertificate = new X509Certificate(reusable.cert);
            const shortCertificate = new X509Certificate(shortLived.cert);
            const renewalCertificate = new X509Certificate(renewalDue.cert);
            const cases = [
                { name: "wrong-identity", material: wrongIdentity, now: Date.now(), replacement: true },
                { name: "ca-issued", material: caIssued, now: Date.now(), replacement: true },
                { name: "tampered-signature", material: tamperedSignature, now: Date.now(), replacement: true },
                {
                    name: "expired",
                    material: shortLived,
                    now: new Date(shortCertificate.validTo).getTime() + 1,
                    replacement: true
                },
                {
                    name: "renewal-boundary",
                    material: renewalDue,
                    now: new Date(renewalCertificate.validTo).getTime() - 30 * 24 * 60 * 60 * 1000,
                    replacement: true
                },
                {
                    name: "reusable",
                    material: reusable,
                    now: new Date(reusableCertificate.validTo).getTime() - 31 * 24 * 60 * 60 * 1000,
                    replacement: false
                }
            ];

            for (const fixture of cases) {
                const dir = path.join(root, `case-${fixture.name}`);
                fs.mkdirSync(dir);
                fs.writeFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), materialRecord(fixture.material), {
                    mode: 0o600
                });
                let runCalls = 0;
                const service = new CertificateService(dir, silent, {
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, candidate);
                    },
                    now: () => fixture.now
                });

                const material = await service.ensureSelfSigned(identity, [identity]);
                assert.deepEqual(material, fixture.replacement ? candidate : fixture.material, fixture.name);
                assert.equal(runCalls, fixture.replacement ? 1 : 0, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed validity accepts exact validFrom and more-than-30-days by one millisecond only",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-validity-boundaries-"));
        try {
            const pair = generateFixturePair(root, "boundary");
            const certificate = new X509Certificate(pair.cert);
            const validFrom = new Date(certificate.validFrom).getTime();
            const validTo = new Date(certificate.validTo).getTime();
            const renewalBoundary = validTo - 30 * 24 * 60 * 60 * 1000;
            const cases = [
                { name: "valid-from", now: validFrom, reusable: true },
                { name: "valid-to", now: validTo, reusable: false },
                { name: "exactly-30-days", now: renewalBoundary, reusable: false },
                { name: "30-days-plus-one-ms", now: renewalBoundary - 1, reusable: true }
            ];

            for (const fixture of cases) {
                const dir = path.join(root, fixture.name);
                fs.mkdirSync(dir);
                fs.writeFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), materialRecord(pair), { mode: 0o600 });
                let runCalls = 0;
                const service = new CertificateService(dir, silent, {
                    now: () => fixture.now,
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, pair);
                    }
                });

                if (fixture.reusable) assert.deepEqual(await service.ensureSelfSigned(), pair, fixture.name);
                else {
                    await assert.rejects(
                        () => service.ensureSelfSigned(),
                        (error: Error) => error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE,
                        fixture.name
                    );
                }
                assert.equal(runCalls, fixture.reusable ? 0 : 1, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed generation samples time after OpenSSL and again after the committed reread",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-generation-clock-"));
        try {
            const candidate = generateFixturePair(root, "clock-candidate");
            const certificate = new X509Certificate(candidate.cert);
            const validFrom = new Date(certificate.validFrom).getTime();
            const validTo = new Date(certificate.validTo).getTime();

            const acceptedDir = path.join(root, "accepted");
            const acceptedTimes = [validFrom - 1, validFrom, validFrom] as const;
            let acceptedClockCalls = 0;
            const accepted = new CertificateService(acceptedDir, silent, {
                run: async (_command, args) => writePairOutputs(args, candidate),
                now: () => acceptedTimes[Math.min(acceptedClockCalls++, acceptedTimes.length - 1)]!
            });
            assert.deepEqual(await accepted.ensureSelfSigned(), candidate);
            assert.equal(acceptedClockCalls, 3, "disk, generated candidate, and committed reread each sample time");

            const rejectedDir = path.join(root, "rejected");
            const rejectedTimes = [validFrom, validFrom, validTo] as const;
            let rejectedClockCalls = 0;
            const rejected = new CertificateService(rejectedDir, silent, {
                run: async (_command, args) => writePairOutputs(args, candidate),
                now: () => rejectedTimes[Math.min(rejectedClockCalls++, rejectedTimes.length - 1)]!
            });
            await assert.rejects(
                () => rejected.ensureSelfSigned(),
                (error: Error) => error.message === INVALID_PERSISTED_SELF_SIGNED_MATERIAL_MESSAGE
            );
            assert.equal(rejectedClockCalls, 3);
            assert.ok(fs.existsSync(path.join(rejectedDir, SELF_SIGNED_MATERIAL_FILE)));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "generated self-signed material must satisfy the same identity, self-signature, and time policy",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-candidate-policy-"));
        const identity = "wanted.example.test";
        const sans = ["DNS:localhost", "IP:127.0.0.1", `DNS:${identity}`];
        try {
            const wrongIdentity = generateFixturePair(root, "candidate-wrong-identity", {
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", "DNS:other.example.test"]
            });
            const caIssued = generateCaIssuedFixture(root, "candidate-ca-issued", sans);
            const tamperedSignature = tamperOnlyCertificateSignature(
                generateFixturePair(root, "candidate-tampered-signature", { days: 825, subjectAltNames: sans })
            );
            const renewalDue = generateFixturePair(root, "candidate-renewal-due", {
                days: 1,
                subjectAltNames: sans
            });
            const future = generateFixturePair(root, "candidate-future", { days: 825, subjectAltNames: sans });
            const futureCertificate = new X509Certificate(future.cert);
            const cases = [
                { name: "wrong-identity", material: wrongIdentity, now: Date.now() },
                { name: "ca-issued", material: caIssued, now: Date.now() },
                { name: "tampered-signature", material: tamperedSignature, now: Date.now() },
                { name: "renewal-due", material: renewalDue, now: Date.now() },
                { name: "not-yet-valid", material: future, now: new Date(futureCertificate.validFrom).getTime() - 1 }
            ];

            for (const fixture of cases) {
                const dir = path.join(root, `case-${fixture.name}`);
                let runCalls = 0;
                const service = new CertificateService(dir, silent, {
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, fixture.material);
                    },
                    now: () => fixture.now
                });
                await assert.rejects(
                    () => service.ensureSelfSigned(identity, [identity]),
                    (error: Error) => error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE,
                    fixture.name
                );
                assert.equal(runCalls, 1, fixture.name);
                assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed OpenSSL output accepts exactly one certificate and unencrypted private key in either order",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-combined-output-"));
        const pair = generateFixturePair(root, "combined-output", { commonName: "Gator" });
        const key = pair.key.trim();
        const cert = pair.cert.trim();
        try {
            for (const [name, stdout] of [
                ["key-cert", `\n${key}\n${cert}\n`],
                ["cert-key", `${cert}\n\n${key}\n`]
            ] as const) {
                const dir = path.join(root, name);
                let optionsSeen: unknown;
                const service = new CertificateService(dir, silent, {
                    run: async (_command, _args, options) => {
                        optionsSeen = options;
                        return { stdout, stderr: "RSA key generation progress" };
                    }
                });
                assert.deepEqual(await service.ensureSelfSigned(), pair, name);
                const boundedOptions = optionsSeen as Parameters<CertificateCommandRunner>[2];
                assert.equal(
                    boundedOptions.maxBuffer,
                    SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES,
                    `${name}: child output has a fixed byte bound`
                );
                assert.ok(
                    boundedOptions.timeout >= 1 && boundedOptions.timeout <= 30_000,
                    `${name}: child execution has a fixed time bound`
                );
                assert.equal(boundedOptions.killSignal, "SIGKILL", `${name}: timeout force-stops OpenSSL`);
                assert.equal(boundedOptions.signal.aborted, false, `${name}: a completed command is not aborted`);
            }

            const invalid = [
                { name: "duplicate-certificate", stdout: `${key}\n${cert}\n${cert}\n`, stderr: "" },
                { name: "duplicate-key", stdout: `${key}\n${key}\n${cert}\n`, stderr: "" },
                { name: "extra-text", stdout: `${key}\nPRIVATE_OUTPUT_CANARY\n${cert}\n`, stderr: "" },
                { name: "partial", stdout: cert, stderr: "" },
                { name: "encrypted", stdout: `${cert}\n-----BEGIN ENCRYPTED PRIVATE KEY-----\nAA==\n-----END ENCRYPTED PRIVATE KEY-----\n`, stderr: "" },
                { name: "missing-stderr", stdout: `${key}\n${cert}\n` },
                {
                    name: "oversized",
                    stdout: `${key}\n${cert}\n${" ".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES)}`,
                    stderr: ""
                }
            ];
            for (const fixture of invalid) {
                const dir = path.join(root, fixture.name);
                const service = new CertificateService(dir, silent, {
                    run: async () => fixture
                });
                await assert.rejects(
                    () => service.ensureSelfSigned(),
                    (error: Error) =>
                        error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE &&
                        !error.message.includes("PRIVATE_OUTPUT_CANARY") &&
                        !error.message.includes(root),
                    fixture.name
                );
                assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed identity coverage comes from SAN and never a localhost common-name fallback",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-san-only-policy-"));
        try {
            const commonNameOnly = generateFixturePair(root, "localhost", {
                subjectAltNames: ["IP:127.0.0.1"]
            });
            const replacement = generateFixturePair(root, "san-replacement");
            const reuseDir = path.join(root, "reuse");
            fs.mkdirSync(reuseDir);
            fs.writeFileSync(
                path.join(reuseDir, SELF_SIGNED_MATERIAL_FILE),
                materialRecord(commonNameOnly),
                { mode: 0o600 }
            );
            let replacementCalls = 0;
            const reuseService = new CertificateService(reuseDir, silent, {
                run: async (_command, args) => {
                    replacementCalls += 1;
                    return writePairOutputs(args, replacement);
                }
            });
            assert.deepEqual(await reuseService.ensureSelfSigned(), replacement);
            assert.equal(replacementCalls, 1, "CN fallback cannot make stored material reusable");

            const candidateDir = path.join(root, "candidate");
            const candidateService = new CertificateService(candidateDir, silent, {
                run: async (_command, args) => writePairOutputs(args, commonNameOnly)
            });
            await assert.rejects(
                () => candidateService.ensureSelfSigned(),
                (error: Error) => error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE
            );
            assert.equal(fs.existsSync(path.join(candidateDir, SELF_SIGNED_MATERIAL_FILE)), false);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed reuse requires the exact authoritative SAN set without wildcard broadening",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-exact-san-set-"));
        const exactIdentity = "api.example.test";
        const exactSans = ["DNS:localhost", "IP:127.0.0.1", `DNS:${exactIdentity}`];
        try {
            const exact = generateFixturePair(root, "exact", { commonName: "Gator", subjectAltNames: exactSans });
            const withClearedIdentity = generateFixturePair(root, "cleared", {
                commonName: "Gator",
                subjectAltNames: exactSans
            });
            const wildcard = generateFixturePair(root, "wildcard", {
                commonName: "Gator",
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", "DNS:*.example.test"]
            });
            const unexpectedType = generateFixturePair(root, "unexpected-san", {
                commonName: "Gator",
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", "URI:https://example.test/private"]
            });
            const replacementDefault = generateFixturePair(root, "replacement-default", {
                commonName: "Gator",
                subjectAltNames: ["DNS:localhost", "IP:127.0.0.1"]
            });
            const replacementExact = generateFixturePair(root, "replacement-exact", {
                commonName: "Gator",
                subjectAltNames: exactSans
            });
            const cases = [
                {
                    name: "exact",
                    stored: exact,
                    requested: [exactIdentity] as string[],
                    replacement: replacementExact,
                    rotates: false
                },
                {
                    name: "cleared-domain",
                    stored: withClearedIdentity,
                    requested: [] as string[],
                    replacement: replacementDefault,
                    rotates: true
                },
                {
                    name: "wildcard-does-not-authorize-exact",
                    stored: wildcard,
                    requested: [exactIdentity],
                    replacement: replacementExact,
                    rotates: true
                },
                {
                    name: "unexpected-san-type",
                    stored: unexpectedType,
                    requested: [] as string[],
                    replacement: replacementDefault,
                    rotates: true
                }
            ];

            for (const fixture of cases) {
                const dir = path.join(root, `case-${fixture.name}`);
                fs.mkdirSync(dir);
                fs.writeFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), materialRecord(fixture.stored), {
                    mode: 0o600
                });
                let runCalls = 0;
                const service = new CertificateService(dir, silent, {
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, fixture.replacement);
                    }
                });
                const material = await service.ensureSelfSigned("Gator", fixture.requested);
                assert.deepEqual(material, fixture.rotates ? fixture.replacement : fixture.stored, fixture.name);
                assert.equal(runCalls, fixture.rotates ? 1 : 0, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "real self-signed generation keeps CN fixed to Gator for a SAN identity longer than 64 characters",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-long-san-"));
        const identity = `${"a".repeat(63)}.example.test`;
        try {
            assert.ok(identity.length > 64);
            const material = await new CertificateService(path.join(root, "certs"), silent)
                .ensureSelfSigned(identity, [identity]);
            const certificate = new X509Certificate(material.cert);
            assert.match(certificate.subject, /(?:^|\n)CN=Gator(?:$|\n)/);
            assert.equal(certificate.checkHost(identity), identity);
            assert.match(certificate.subjectAltName ?? "", new RegExp(`DNS:${identity.replace(/\./g, "\\.")}`));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("ensureSelfSigned publishes one reusable owner-only material record", { concurrency: false, skip: hasOpenssl ? false : "openssl not available" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-"));
    const originalRenameSync = fs.renameSync;
    let materialRenames = 0;
    try {
        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
            if (path.basename(String(to)) === SELF_SIGNED_MATERIAL_FILE) materialRenames += 1;
            return originalRenameSync(from, to);
        }) as typeof fs.renameSync;
        const svc = new CertificateService(dir, silent);
        const m = await svc.ensureSelfSigned("Gator", ["example.com"]);
        assert.match(m.cert, /BEGIN CERTIFICATE/);
        assert.match(m.key, /PRIVATE KEY/);
        // Reused on subsequent calls for the same canonical identity.
        const m2 = await svc.ensureSelfSigned("Gator", ["example.com"]);
        assert.deepEqual(m2, m);
        assert.equal(materialRenames, 1, "one generation has one material commit boundary");
        const cleared = await svc.ensureSelfSigned();
        assert.notDeepEqual(cleared, m, "clearing the configured identity rotates away the old SAN authority");
        assert.equal(materialRenames, 2);
        assert.equal(permissionMode(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), 0o600);
        assert.equal(permissionMode(dir), 0o700);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
            version: 1,
            cert: cleared.cert,
            key: cleared.key
        });
        assert.equal(fs.existsSync(path.join(dir, "key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "cert.pem")), false);
    } finally {
        fs.renameSync = originalRenameSync;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "fresh and invalid-record self-signed generation never touches ACME-owned files",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        for (const existingRecord of ["absent", "invalid"] as const) {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), `bbd-cert-acme-no-touch-${existingRecord}-`));
            const dir = path.join(root, "certs");
            try {
                const candidate = generateFixturePair(root, "candidate");
                fs.mkdirSync(dir, { mode: 0o700 });
                const modes = [0o640, 0o600, 0o440, 0o400] as const;
                const snapshots = new Map<string, ReturnType<typeof fileSnapshot>>();
                for (const [index, fileName] of ACME_FILE_NAMES.entries()) {
                    const filePath = path.join(dir, fileName);
                    fs.writeFileSync(filePath, `PRIVATE_ACME_${index}_${fileName}`, { mode: modes[index] });
                    fs.chmodSync(filePath, modes[index]!);
                    snapshots.set(fileName, fileSnapshot(filePath));
                }
                if (existingRecord === "invalid") {
                    fs.writeFileSync(
                        path.join(dir, SELF_SIGNED_MATERIAL_FILE),
                        "{PRIVATE_INVALID_SELF_SIGNED_RECORD",
                        { mode: 0o600 }
                    );
                }
                const service = new CertificateService(dir, silent, {
                    run: async (_command, args) => writePairOutputs(args, candidate)
                });

                assert.deepEqual(await service.ensureSelfSigned(), candidate);
                for (const fileName of ACME_FILE_NAMES) {
                    assert.deepEqual(
                        fileSnapshot(path.join(dir, fileName)),
                        snapshots.get(fileName),
                        `${existingRecord}: ${fileName} keeps identity, bytes, and mode`
                    );
                }
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    }
);

test(
    "self-signed work coalesces one canonical identity and serializes a different identity FIFO",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-concurrent-"));
        const dir = path.join(root, "certs");
        const firstIdentity = "one.example.test";
        const secondIdentity = "two.example.test";
        const firstCandidate = generateFixturePair(root, "candidate-one", {
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${firstIdentity}`]
        });
        const secondCandidate = generateFixturePair(root, "candidate-two", {
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${secondIdentity}`]
        });
        const admitted = deferred();
        const release = deferred();
        let runCalls = 0;
        const run: CertificateCommandRunner = async (_command, args) => {
            runCalls += 1;
            if (runCalls === 1) {
                admitted.resolve();
                await release.promise;
            }
            return writePairOutputs(args, runCalls === 1 ? firstCandidate : secondCandidate);
        };

        try {
            const service = new CertificateService(dir, silent, { run });
            const first = service.ensureSelfSigned(firstIdentity.toUpperCase(), [`${firstIdentity}.`]);
            await admitted.promise;
            const sameIdentity = service.ensureSelfSigned(firstIdentity, [firstIdentity]);
            const differentIdentity = service.ensureSelfSigned(secondIdentity, [secondIdentity]);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(runCalls, 1, "a different identity waits behind the admitted generation");
            release.resolve();

            const [firstMaterial, sameMaterial, differentMaterial] = await Promise.all([
                first,
                sameIdentity,
                differentIdentity
            ]);
            assert.strictEqual(sameIdentity, first, "canonical-equivalent callers share the exact work promise");
            assert.notStrictEqual(differentIdentity, first, "a different identity owns distinct queued work");
            assert.equal(runCalls, 2, "the queued identity re-evaluates after the first generation commits");
            assert.deepEqual(sameMaterial, firstMaterial);
            assertMatchingPair(firstMaterial);
            assert.deepEqual(firstMaterial, firstCandidate);
            assert.deepEqual(differentMaterial, secondCandidate);
            assert.deepEqual(
                JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")),
                { version: 1, cert: secondCandidate.cert, key: secondCandidate.key },
                "the final FIFO owner publishes its complete generation"
            );
        } finally {
            release.resolve();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "self-signed coalescing is adjacent-tail only for FIFO A then B then A",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-adjacent-coalesce-"));
        const dir = path.join(root, "certs");
        const identities = ["a.example.test", "b.example.test", "a.example.test"] as const;
        const candidates = identities.map((identity, index) => generateFixturePair(root, `candidate-${index}`, {
            commonName: "Gator",
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${identity}`]
        }));
        const admitted = deferred();
        const release = deferred();
        let runCalls = 0;
        try {
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    const index = runCalls++;
                    if (index === 0) {
                        admitted.resolve();
                        await release.promise;
                    }
                    return writePairOutputs(args, candidates[index]!);
                }
            });
            const firstA = service.ensureSelfSigned(identities[0], [identities[0]]);
            await admitted.promise;
            const b = service.ensureSelfSigned(identities[1], [identities[1]]);
            const secondA = service.ensureSelfSigned(identities[2], [identities[2]]);
            assert.notStrictEqual(secondA, firstA, "an intervening identity owns the queue tail");
            release.resolve();

            const results = await Promise.all([firstA, b, secondA]);
            assert.deepEqual(results, candidates);
            assert.equal(runCalls, 3);
            assert.deepEqual(
                JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")),
                { version: 1, cert: candidates[2]!.cert, key: candidates[2]!.key }
            );
        } finally {
            release.resolve();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a failed alternating self-signed queue recovers each caller and publishes the final identity",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-alternating-recovery-"));
        const dir = path.join(root, "certs");
        const a = "a.example.test";
        const b = "b.example.test";
        const wrongA = generateFixturePair(root, "wrong-a", {
            commonName: "Gator",
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", "DNS:wrong.example.test"]
        });
        const candidateB = generateFixturePair(root, "candidate-b", {
            commonName: "Gator",
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${b}`]
        });
        const candidateA = generateFixturePair(root, "candidate-a", {
            commonName: "Gator",
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${a}`]
        });
        const candidates = [wrongA, candidateB, candidateA] as const;
        let runCalls = 0;
        try {
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => writePairOutputs(args, candidates[runCalls++]!)
            });
            const firstA = service.ensureSelfSigned(a, [a]);
            const middleB = service.ensureSelfSigned(b, [b]);
            const finalA = service.ensureSelfSigned(a, [a]);
            const results = await Promise.allSettled([firstA, middleB, finalA]);

            assert.equal(results[0]!.status, "rejected");
            assert.equal(results[1]!.status, "fulfilled");
            assert.equal(results[2]!.status, "fulfilled");
            if (results[1]!.status === "fulfilled") assert.deepEqual(results[1]!.value, candidateB);
            if (results[2]!.status === "fulfilled") assert.deepEqual(results[2]!.value, candidateA);
            assert.equal(runCalls, 3);
            assert.deepEqual(
                JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")),
                { version: 1, cert: candidateA.cert, key: candidateA.key }
            );
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "failed staged generation preserves mismatched final bytes and removes its private staging directory",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-stage-failure-"));
        const dir = path.join(root, "certs");
        const first = generateFixturePair(root, "first");
        const second = generateFixturePair(root, "second");
        const original = { key: first.key, cert: second.cert };
        const privateCanary = "PRIVATE_STAGED_OPENSSL_FAILURE /Users/alice/certs/key.pem";
        let runCalls = 0;
        try {
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "key.pem"), original.key);
            fs.writeFileSync(path.join(dir, "cert.pem"), original.cert);
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    if (args.includes("-addext")) throw addExtUnsupportedError(privateCanary);
                    throw new Error(privateCanary);
                }
            });

            await assert.rejects(() => service.ensureSelfSigned());
            assert.equal(runCalls, 2, "the SAN attempt and reviewed fallback both failed");
            assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), original.key);
            assert.equal(fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), original.cert);
            assert.deepEqual(
                fs.readdirSync(dir).filter(name => name.startsWith(".self-signed-")),
                [],
                "failed candidate staging leaves no private-key directory behind"
            );
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "fallback config staging replacement is preserved and no staged file ever contains a private key",
    { concurrency: false },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-stage-swap-cleanup-"));
        const dir = path.join(root, "certs");
        const parked = path.join(dir, ".captured-original-stage");
        const replacementCanary = "PUBLIC_REPLACEMENT_DIRECTORY_CANARY";
        let stagingPath = "";
        let runCalls = 0;
        try {
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    if (args.includes("-addext")) {
                        throw addExtUnsupportedError(
                            "SAN extension unavailable",
                            Buffer.from("req: Unrecognized flag: '-addext'\n"),
                            { code: "EINVAL" }
                        );
                    }
                    const configIndex = args.indexOf("-config");
                    assert.notEqual(configIndex, -1);
                    stagingPath = path.dirname(args[configIndex + 1]!);
                    fs.renameSync(stagingPath, parked);
                    fs.mkdirSync(stagingPath, { mode: 0o700 });
                    fs.writeFileSync(path.join(stagingPath, "replacement.txt"), replacementCanary, { mode: 0o600 });
                    throw new Error("fallback generation failed");
                }
            });

            await assert.rejects(() => service.ensureSelfSigned());
            assert.equal(runCalls, 2);
            assert.equal(
                fs.readFileSync(path.join(stagingPath, "replacement.txt"), "utf8"),
                replacementCanary,
                "cleanup never deletes the replacement directory"
            );
            assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);
            for (const directory of [parked, stagingPath]) {
                for (const name of fs.readdirSync(directory)) {
                    const child = path.join(directory, name);
                    if (fs.statSync(child).isFile()) assert.doesNotMatch(fs.readFileSync(child, "utf8"), /PRIVATE KEY/);
                }
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a failed self-signed FIFO owner does not poison the next identity",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-identity-fifo-recovery-"));
        const dir = path.join(root, "certs");
        const secondIdentity = "recovered.example.test";
        const recovered = generateFixturePair(root, "recovered", {
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${secondIdentity}`]
        });
        const privateCanary = "PRIVATE_FIRST_IDENTITY_FAILURE /Users/alice/key.pem";
        let runCalls = 0;
        try {
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    if (runCalls === 1) throw addExtUnsupportedError(privateCanary);
                    if (runCalls === 2) throw new Error(privateCanary);
                    return writePairOutputs(args, recovered);
                }
            });
            const failed = service.ensureSelfSigned("failed.example.test", ["failed.example.test"]);
            const next = service.ensureSelfSigned(secondIdentity, [secondIdentity]);
            const [failedResult, nextResult] = await Promise.allSettled([failed, next]);
            assert.notStrictEqual(next, failed, "different identities retain distinct caller outcomes");
            assert.equal(failedResult.status, "rejected");
            assert.equal(nextResult.status, "fulfilled");
            if (failedResult.status !== "rejected" || nextResult.status !== "fulfilled") return;
            assert.deepEqual(nextResult.value, recovered);
            assert.equal(runCalls, 3, "the next FIFO identity starts after both failed generation attempts");
            assert.ok(failedResult.reason instanceof Error);
            assert.equal(failedResult.reason.message, SELF_SIGNED_GENERATION_FAILED_MESSAGE);
            assert.doesNotMatch(failedResult.reason.message, /PRIVATE_FIRST_IDENTITY_FAILURE/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a mismatched candidate cannot commit and the same service can retry with a valid candidate",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-stage-invalid-"));
        const dir = path.join(root, "certs");
        const first = generateFixturePair(root, "first");
        const second = generateFixturePair(root, "second");
        const original = { key: first.key, cert: second.cert };
        let runCalls = 0;
        let produceValidCandidate = false;
        try {
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "key.pem"), original.key);
            fs.writeFileSync(path.join(dir, "cert.pem"), original.cert);
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    return writePairOutputs(args, produceValidCandidate ? first : { key: second.key, cert: first.cert });
                }
            });

            await assert.rejects(
                () => service.ensureSelfSigned(),
                (error: Error) => error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE
            );
            assert.equal(runCalls, 1);
            assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), original.key);
            assert.equal(fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), original.cert);
            assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(".self-signed-")), []);

            produceValidCandidate = true;
            const retried = await service.ensureSelfSigned();
            assert.equal(runCalls, 2, "a rejected generation does not poison the per-service admission slot");
            assert.deepEqual(retried, first);
            assertMatchingPair(retried);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                version: 1,
                cert: first.cert,
                key: first.key
            });
            assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), original.key);
            assert.equal(fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), original.cert);
            assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(".self-signed-")), []);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a complete validated candidate publishes one record and leaves unusable legacy bytes untouched",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-stage-success-"));
        const dir = path.join(root, "certs");
        const first = generateFixturePair(root, "first");
        const second = generateFixturePair(root, "second");
        const candidate = generateFixturePair(root, "candidate");
        let runCalls = 0;
        try {
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "key.pem"), first.key);
            fs.writeFileSync(path.join(dir, "cert.pem"), second.cert);
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    runCalls += 1;
                    return writePairOutputs(args, candidate);
                }
            });

            const material = await service.ensureSelfSigned();
            assert.equal(runCalls, 1);
            assert.deepEqual(material, candidate);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                version: 1,
                cert: candidate.cert,
                key: candidate.key
            });
            assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), first.key);
            assert.equal(fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), second.cert);
            assertMatchingPair(material);
            assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(".self-signed-")), []);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "ensureSelfSigned corrects loose app-owned PEM and directory permissions on reuse",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-permissions-"));
        const dir = path.join(parent, "certs");
        try {
            const pair = generateFixturePair(parent, "permission-fixture");
            fs.mkdirSync(dir, { mode: 0o755 });
            fs.writeFileSync(path.join(dir, "key.pem"), pair.key, { mode: 0o644 });
            fs.writeFileSync(path.join(dir, "cert.pem"), pair.cert, { mode: 0o644 });
            const svc = new CertificateService(dir, silent, {
                run: async () => {
                    throw new Error("OpenSSL must not run for a reusable pair");
                }
            });

            assert.deepEqual(await svc.ensureSelfSigned(), pair);
            assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
            assert.equal(fs.statSync(path.join(dir, "key.pem")).mode & 0o777, 0o600);
            assert.equal(fs.statSync(path.join(dir, "cert.pem")).mode & 0o777, 0o600);
            assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);
        } finally {
            fs.rmSync(parent, { recursive: true, force: true });
        }
    }
);

test(
    "an authoritative material record wins without inspecting hostile legacy names",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-record-precedence-"));
        const dir = path.join(root, "certs");
        const keyCanary = path.join(root, "legacy-key-canary.pem");
        const certCanary = path.join(root, "legacy-cert-canary.pem");
        let runCalls = 0;
        try {
            const active = generateFixturePair(root, "active");
            fs.mkdirSync(dir, { mode: 0o755 });
            fs.writeFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), materialRecord(active), { mode: 0o644 });
            fs.writeFileSync(keyCanary, "PRIVATE_LEGACY_KEY_CANARY", { mode: 0o644 });
            fs.writeFileSync(certCanary, "PRIVATE_LEGACY_CERT_CANARY", { mode: 0o644 });
            fs.symlinkSync(keyCanary, path.join(dir, "key.pem"));
            fs.linkSync(certCanary, path.join(dir, "cert.pem"));
            const service = new CertificateService(dir, silent, {
                run: async () => {
                    runCalls += 1;
                    throw new Error("OpenSSL must not run for an authoritative record");
                }
            });

            assert.deepEqual(await service.ensureSelfSigned(), active);
            assert.equal(runCalls, 0);
            assert.equal(permissionMode(dir), 0o700);
            assert.equal(permissionMode(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), 0o600);
            assert.equal(fs.readFileSync(keyCanary, "utf8"), "PRIVATE_LEGACY_KEY_CANARY");
            assert.equal(fs.readFileSync(certCanary, "utf8"), "PRIVATE_LEGACY_CERT_CANARY");
            assert.equal(permissionMode(keyCanary), 0o644);
            assert.equal(permissionMode(certCanary), 0o644);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "in-bound invalid records regenerate without falling back to a valid legacy pair",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-record-invalid-"));
        try {
            const legacy = generateFixturePair(root, "legacy");
            const first = generateFixturePair(root, "first");
            const second = generateFixturePair(root, "second");
            const candidate = generateFixturePair(root, "candidate");
            const privateCanary = "PRIVATE_SELF_SIGNED_RECORD_CANARY /Users/alice/certs/key.pem";
            const cases = [
                { name: "malformed", contents: `{${privateCanary}` },
                { name: "extra", contents: materialRecord(first, { extra: privateCanary }) },
                { name: "version", contents: materialRecord(first, { version: 2 }) },
                { name: "type", contents: materialRecord(first, { cert: 42 }) },
                { name: "missing", contents: JSON.stringify({ version: 1, cert: first.cert }) },
                { name: "mismatch", contents: materialRecord({ cert: first.cert, key: second.key }) }
            ];

            for (const fixture of cases) {
                const dir = path.join(root, fixture.name);
                fs.mkdirSync(dir);
                writeLegacyPair(dir, legacy);
                fs.writeFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), fixture.contents, { mode: 0o600 });
                const { logger, calls } = recordingLogger();
                let runCalls = 0;
                const service = new CertificateService(dir, logger, {
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, candidate);
                    }
                });

                assert.deepEqual(await service.ensureSelfSigned(), candidate, fixture.name);
                assert.equal(runCalls, 1, fixture.name);
                assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                    version: 1,
                    cert: candidate.cert,
                    key: candidate.key
                });
                assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), legacy.key, fixture.name);
                assert.equal(fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), legacy.cert, fixture.name);
                const logged = JSON.stringify(calls);
                assert.match(logged, /stored self-signed material record is invalid; outcome=regenerating/);
                assert.ok(!logged.includes(privateCanary), fixture.name);
                assert.ok(!logged.includes(root), fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "material-record and legacy reads enforce the exact private byte bounds before generation",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-record-bounds-"));
        try {
            const active = generateFixturePair(root, "active");
            const legacy = generateFixturePair(root, "legacy");
            const exactDir = path.join(root, "exact-record");
            fs.mkdirSync(exactDir);
            const serialized = materialRecord(active);
            assert.ok(Buffer.byteLength(serialized) < SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES);
            fs.writeFileSync(
                path.join(exactDir, SELF_SIGNED_MATERIAL_FILE),
                `${serialized}${" ".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES - Buffer.byteLength(serialized))}`,
                { mode: 0o600 }
            );
            const exactService = new CertificateService(exactDir, silent, {
                run: async () => {
                    throw new Error("an exact-bound valid record must be reusable");
                }
            });
            assert.deepEqual(await exactService.ensureSelfSigned(), active);

            for (const target of ["record", "legacy"] as const) {
                const dir = path.join(root, `oversized-${target}`);
                fs.mkdirSync(dir);
                writeLegacyPair(dir, legacy);
                if (target === "record") {
                    fs.writeFileSync(
                        path.join(dir, SELF_SIGNED_MATERIAL_FILE),
                        " ".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES + 1),
                        { mode: 0o600 }
                    );
                } else {
                    fs.writeFileSync(
                        path.join(dir, "cert.pem"),
                        " ".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES + 1),
                        { mode: 0o600 }
                    );
                }
                let runCalls = 0;
                const service = new CertificateService(dir, silent, {
                    run: async () => {
                        runCalls += 1;
                    }
                });
                await assert.rejects(() => service.ensureSelfSigned(), /file is too large/, target);
                assert.equal(runCalls, 0, `${target} overflow rejects before OpenSSL`);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "incomplete legacy material generates one record without migrating or deleting legacy bytes",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-legacy-incomplete-"));
        const dir = path.join(root, "certs");
        try {
            const legacy = generateFixturePair(root, "legacy");
            const candidate = generateFixturePair(root, "candidate");
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "key.pem"), legacy.key, { mode: 0o600 });
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => writePairOutputs(args, candidate)
            });

            assert.deepEqual(await service.ensureSelfSigned(), candidate);
            assert.equal(fs.readFileSync(path.join(dir, "key.pem"), "utf8"), legacy.key);
            assert.equal(fs.existsSync(path.join(dir, "cert.pem")), false);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                version: 1,
                cert: candidate.cert,
                key: candidate.key
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("authoritative material-record links fail closed before legacy fallback or generation", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    for (const linkKind of ["symlink", "hardlink"] as const) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), `bbd-cert-record-${linkKind}-`));
        const dir = path.join(root, "certs");
        const canaryPath = path.join(root, "outside-record.json");
        const canary = `PRIVATE_SELF_SIGNED_${linkKind.toUpperCase()}_CANARY`;
        let runCalls = 0;
        try {
            const legacy = generateFixturePair(root, "legacy");
            fs.mkdirSync(dir);
            writeLegacyPair(dir, legacy);
            fs.writeFileSync(canaryPath, canary, { mode: 0o644 });
            if (linkKind === "symlink") fs.symlinkSync(canaryPath, path.join(dir, SELF_SIGNED_MATERIAL_FILE));
            else fs.linkSync(canaryPath, path.join(dir, SELF_SIGNED_MATERIAL_FILE));
            const service = new CertificateService(dir, silent, {
                run: async () => {
                    runCalls += 1;
                }
            });

            await assert.rejects(() => service.ensureSelfSigned());
            assert.equal(runCalls, 0);
            assert.equal(fs.readFileSync(canaryPath, "utf8"), canary);
            assert.equal(permissionMode(canaryPath), 0o644);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
});

test("ensureSelfSigned rejects a substituted private-key symlink before OpenSSL can write", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-symlink-"));
    const dir = path.join(parent, "certs");
    const canary = path.join(parent, "outside-key.pem");
    let runCalls = 0;
    try {
        fs.mkdirSync(dir);
        fs.writeFileSync(canary, "DO-NOT-TOUCH");
        fs.symlinkSync(canary, path.join(dir, "key.pem"));
        const svc = new CertificateService(dir, silent, {
            run: async () => {
                runCalls += 1;
            }
        });

        await assert.rejects(
            () => svc.ensureSelfSigned(),
            (error: NodeJS.ErrnoException) =>
                error.code === "ELOOP" || /regular single-link file/.test(error.message)
        );
        assert.equal(runCalls, 0);
        assert.equal(fs.readFileSync(canary, "utf8"), "DO-NOT-TOUCH");
    } finally {
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test("legacy PEM hardlinks fail closed without touching their foreign inode", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    for (const fileName of ["key.pem", "cert.pem"] as const) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-legacy-hardlink-"));
        const dir = path.join(root, "certs");
        const canaryPath = path.join(root, `${fileName}.canary`);
        const canary = `PRIVATE_LEGACY_HARDLINK_${fileName}`;
        let runCalls = 0;
        try {
            const pair = generateFixturePair(root, "legacy");
            fs.mkdirSync(dir);
            const otherName = fileName === "key.pem" ? "cert.pem" : "key.pem";
            fs.writeFileSync(path.join(dir, otherName), otherName === "key.pem" ? pair.key : pair.cert, {
                mode: 0o600
            });
            fs.writeFileSync(canaryPath, canary, { mode: 0o644 });
            fs.linkSync(canaryPath, path.join(dir, fileName));
            const service = new CertificateService(dir, silent, {
                run: async () => {
                    runCalls += 1;
                }
            });

            await assert.rejects(() => service.ensureSelfSigned());
            assert.equal(runCalls, 0);
            assert.equal(fs.readFileSync(canaryPath, "utf8"), canary);
            assert.equal(permissionMode(canaryPath), 0o644);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
});

test(
    "an oversized matching candidate is rejected before material persistence",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-candidate-bound-"));
        const dir = path.join(root, "certs");
        try {
            const pair = generateFixturePair(root, "candidate");
            const privateCanary = "PRIVATE_OVERSIZED_SELF_SIGNED_RECORD";
            const oversized = {
                key: pair.key,
                cert: `${pair.cert}\n${privateCanary}${" ".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES)}`
            };
            assert.doesNotThrow(() => assertMatchingTlsPair(oversized), "the oversized fixture remains a matching pair");
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => writePairOutputs(args, oversized)
            });

            await assert.rejects(
                () => service.ensureSelfSigned(),
                (error: Error) =>
                    error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE &&
                    !error.message.includes(privateCanary) &&
                    !error.message.includes(root)
            );
            assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);
            assert.equal(fs.existsSync(path.join(dir, "key.pem")), false);
            assert.equal(fs.existsSync(path.join(dir, "cert.pem")), false);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "ambiguous material-record commits reject the caller and retry from one complete disk outcome",
    { concurrency: false, skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        for (const commitThenThrow of [false, true]) {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-record-commit-"));
            const dir = path.join(root, "certs");
            const originalRenameSync = fs.renameSync;
            const privateCanary = `PRIVATE_SELF_SIGNED_COMMIT_${commitThenThrow ? "POST" : "PRE"}`;
            let runCalls = 0;
            try {
                const candidate = generateFixturePair(root, "candidate");
                const { logger, calls } = recordingLogger();
                const service = new CertificateService(dir, logger, {
                    run: async (_command, args) => {
                        runCalls += 1;
                        return writePairOutputs(args, candidate);
                    }
                });
                fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
                    if (path.basename(String(to)) !== SELF_SIGNED_MATERIAL_FILE) {
                        return originalRenameSync(from, to);
                    }
                    if (commitThenThrow) originalRenameSync(from, to);
                    throw Object.assign(new Error(privateCanary), { code: "EIO" });
                }) as typeof fs.renameSync;

                await assert.rejects(
                    () => service.ensureSelfSigned(),
                    (error: Error) =>
                        error instanceof OwnerOnlyCommitOutcomeUnknownError &&
                        error.message === "Owner-only file commit outcome could not be confirmed." &&
                        !error.message.includes(privateCanary) &&
                        !error.message.includes(root)
                );
                assert.equal(
                    calls.some(call => call.message === "generated self-signed certificate"),
                    false,
                    "an ambiguous commit is never logged as success"
                );
                assert.equal(fs.existsSync(path.join(dir, "key.pem")), false);
                assert.equal(fs.existsSync(path.join(dir, "cert.pem")), false);

                fs.renameSync = originalRenameSync;
                const retried = await service.ensureSelfSigned();
                assert.deepEqual(retried, candidate);
                assert.equal(runCalls, commitThenThrow ? 1 : 2);
                assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                    version: 1,
                    cert: candidate.cert,
                    key: candidate.key
                });
            } finally {
                fs.renameSync = originalRenameSync;
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    }
);

test(
    "ensureSelfSigned rejects a different complete matching generation on committed reread",
    { concurrency: false, skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-record-reread-"));
        const dir = path.join(root, "certs");
        const originalRenameSync = fs.renameSync;
        try {
            const firstGeneration = generateFixturePair(root, "first-generation", { commonName: "Gator" });
            const secondGeneration = generateFixturePair(root, "second-generation", { commonName: "Gator" });
            const firstRecordBytes = Buffer.byteLength(materialRecord(firstGeneration));
            const secondRecordBytes = Buffer.byteLength(materialRecord(secondGeneration));
            const [candidate, shorterReplacement, candidateRecordBytes, replacementRecordBytes] =
                firstRecordBytes >= secondRecordBytes
                    ? [firstGeneration, secondGeneration, firstRecordBytes, secondRecordBytes]
                    : [secondGeneration, firstGeneration, secondRecordBytes, firstRecordBytes];
            const replacement = {
                ...shorterReplacement,
                // PEM readers ignore trailing ASCII whitespace. Padding only the shorter complete
                // generation makes the serialized records deterministically equal-sized without
                // changing either certificate/key identity or relying on another OpenSSL draw.
                cert: `${shorterReplacement.cert}${" ".repeat(candidateRecordBytes - replacementRecordBytes)}`
            };
            assert.doesNotThrow(() => assertMatchingTlsPair(candidate));
            assert.doesNotThrow(() => assertMatchingTlsPair(replacement));
            assert.notDeepEqual(replacement, candidate, "the replacement is a different complete generation");
            const replacementRecord = materialRecord(replacement);
            assert.equal(
                Buffer.byteLength(replacementRecord),
                Buffer.byteLength(materialRecord(candidate)),
                "same-sized fixture preserves the writer's inode/size checks"
            );
            const { logger, calls } = recordingLogger();
            const service = new CertificateService(dir, logger, {
                run: async (_command, args) => writePairOutputs(args, candidate)
            });
            fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
                const result = originalRenameSync(from, to);
                if (path.basename(String(to)) === SELF_SIGNED_MATERIAL_FILE) {
                    fs.writeFileSync(to, replacementRecord, { mode: 0o600 });
                }
                return result;
            }) as typeof fs.renameSync;

            await assert.rejects(
                () => service.ensureSelfSigned(),
                (error: Error) => error.message === "Persisted self-signed certificate material is invalid"
            );
            assert.equal(calls.some(call => call.message === "generated self-signed certificate"), false);
            assert.deepEqual(
                JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")),
                { version: 1, cert: replacement.cert, key: replacement.key },
                "the authoritative reread was a complete valid pair and differed only by generation"
            );
        } finally {
            fs.renameSync = originalRenameSync;
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a prepared certificate-directory identity swap rejects commit without touching the replacement",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-dir-swap-"));
        const dir = path.join(root, "certs");
        const parked = path.join(root, "parked");
        const replacement = path.join(root, "replacement");
        const canaryPath = path.join(replacement, SELF_SIGNED_MATERIAL_FILE);
        try {
            const candidate = generateFixturePair(root, "candidate");
            fs.mkdirSync(replacement, { mode: 0o700 });
            fs.writeFileSync(canaryPath, "PRIVATE_REPLACEMENT_RECORD_CANARY", { mode: 0o644 });
            const service = new CertificateService(dir, silent, {
                run: async (_command, args) => {
                    fs.renameSync(dir, parked);
                    fs.renameSync(replacement, dir);
                    const keyOutput = args[args.indexOf("-keyout") + 1]!;
                    if (keyOutput !== "/dev/stdout") {
                        const staging = path.join(dir, path.basename(path.dirname(keyOutput)));
                        fs.mkdirSync(staging, { mode: 0o700 });
                    }
                    return writePairOutputs(args, candidate);
                }
            });

            await assert.rejects(() => service.ensureSelfSigned(), /changed identity/);
            assert.equal(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8"), "PRIVATE_REPLACEMENT_RECORD_CANARY");
            assert.equal(permissionMode(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), 0o644);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "loadFrom reads a valid user-supplied cert/key pair",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert2-"));
        try {
            const pair = generateFixturePair(dir, "custom-fixture");
            const svc = new CertificateService(dir, silent);
            const m = svc.loadFrom(
                path.join(dir, "custom-fixture", "cert.pem"),
                path.join(dir, "custom-fixture", "key.pem")
            );
            assert.deepEqual(m, pair);
            assertMatchingPair(m);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("loadFrom throws when the cert or key file is missing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert3-"));
    try {
        fs.writeFileSync(path.join(dir, "k.pem"), "KEYDATA");
        const svc = new CertificateService(dir, silent);
        // Missing paths stay behind the same fixed, non-reflective material error.
        assert.throws(
            () => svc.loadFrom(path.join(dir, "missing.pem"), path.join(dir, "k.pem")),
            (error: Error) => error.message === "TLS certificate material could not be read safely"
        );
        // The key side uses the identical closed error contract.
        fs.writeFileSync(path.join(dir, "c.pem"), "CERTDATA");
        assert.throws(
            () => svc.loadFrom(path.join(dir, "c.pem"), path.join(dir, "missing.pem")),
            (error: Error) => error.message === "TLS certificate material could not be read safely"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the native certificate runner lets its SIGKILL timeout own physical settlement", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-native-timeout-"));
    const readyPath = path.join(root, "ready");
    const controller = new AbortController();
    let childPid: number | null = null;
    const childIsAlive = (): boolean => {
        if (childPid === null) return false;
        try {
            process.kill(childPid, 0);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
            throw error;
        }
    };
    const childSource = [
        'const fs = require("node:fs");',
        "process.on('SIGTERM', () => {});",
        `fs.writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));`,
        "setInterval(() => {}, 1_000);"
    ].join("\n");
    try {
        const outcome = nativeCertificateCommandRunner(process.execPath, ["--eval", childSource], {
            env: {},
            maxBuffer: 16 * 1024,
            timeout: 1_500,
            killSignal: "SIGKILL",
            signal: controller.signal
        }).then(
            () => ({ ok: true as const }),
            error => ({ ok: false as const, error })
        );
        await waitForPath(readyPath, 2_000);
        childPid = Number(fs.readFileSync(readyPath, "utf8"));
        assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
        controller.abort();
        const result = await outcome;
        assert.equal(result.ok, false, "the physical timeout rejects the command");
        if (!result.ok) {
            assert.ok(result.error instanceof Error);
            assert.equal((result.error as { killed?: unknown }).killed, true);
            assert.equal((result.error as { signal?: unknown }).signal, "SIGKILL");
        }
        assert.equal(childIsAlive(), false, "settlement means the SIGTERM-resistant child has closed");
    } finally {
        if (childIsAlive()) process.kill(childPid!, "SIGKILL");
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a runner result observed past the monotonic budget cannot launch CSR fallback or publish output", async () => {
    let commandCalls = 0;
    let csrDirectory = "";
    const service = new CertificateService(path.join(os.tmpdir(), "unused-blocked-csr-certs"), silent, {
        opensslTimeoutMs: 5,
        run: async (_command, args) => {
            commandCalls += 1;
            const blockedUntil = Date.now() + 20;
            while (Date.now() < blockedUntil) {
                // Model a native binding or injected runner that blocks the JavaScript event loop.
            }
            const output = args[args.indexOf("-out") + 1]!;
            csrDirectory = path.dirname(output);
            fs.writeFileSync(output, "temporary key bytes", { mode: 0o600 });
            return { stdout: "", stderr: "" };
        }
    });

    await assert.rejects(
        () => service.generateKeyAndCsr("blocked.example.test"),
        (error: Error) => error.message === CERTIFICATE_GENERATION_TIMEOUT_MESSAGE
    );
    assert.equal(commandCalls, 1, "an overdue first result cannot admit the SAN or fallback command");
    await nextTurn();
    assert.equal(fs.existsSync(csrDirectory), false);
});

test("CSR generation shares one bounded OpenSSL policy and defers cleanup until a timed-out runner settles", async () => {
    const privateCanary = "PRIVATE_LATE_CSR_OPENSSL_REJECTION /Users/alice/key.pem";
    const { logger, calls: logCalls } = recordingLogger();
    const commandOptions: Array<Parameters<CertificateCommandRunner>[2]> = [];
    let commandCalls = 0;
    let csrDirectory = "";
    let rejectLate!: (error: unknown) => void;
    const late = new Promise<unknown>((_resolve, reject) => {
        rejectLate = reject;
    });
    const run: CertificateCommandRunner = async (_command, args, options) => {
        commandCalls += 1;
        commandOptions.push(options);
        const outputIndex = args.indexOf("-out");
        assert.notEqual(outputIndex, -1);
        const output = args[outputIndex + 1]!;
        csrDirectory = path.dirname(output);
        if (args[0] === "genrsa") {
            fs.writeFileSync(output, "temporary key bytes", { mode: 0o600 });
            return { stdout: "", stderr: "" };
        }
        assert.ok(args.includes("-addext"), "the stalled request is the SAN-capable command");
        return await late;
    };

    const service = new CertificateService(path.join(os.tmpdir(), "unused-csr-certs"), logger, {
        run,
        opensslTimeoutMs: 25
    });
    const startedAt = Date.now();
    await assert.rejects(
        () => service.generateKeyAndCsr("timeout.example.test"),
        (error: Error) => error.message === CERTIFICATE_GENERATION_TIMEOUT_MESSAGE
    );

    assert.ok(Date.now() - startedAt < 1_000, "the logical deadline returns without the injected runner");
    assert.equal(commandCalls, 2, "a timed-out addext command never starts the common-name-only fallback");
    assert.equal(commandOptions.length, 2);
    assert.strictEqual(commandOptions[0]!.signal, commandOptions[1]!.signal, "one operation shares one signal");
    assert.equal(commandOptions[0]!.killSignal, "SIGKILL");
    assert.equal(commandOptions[1]!.killSignal, "SIGKILL");
    assert.equal(commandOptions[0]!.maxBuffer, SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES);
    assert.equal(commandOptions[1]!.maxBuffer, SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES);
    assert.ok(commandOptions[0]!.timeout <= 25 && commandOptions[0]!.timeout >= 1);
    assert.ok(commandOptions[1]!.timeout <= commandOptions[0]!.timeout);
    assert.equal(commandOptions[0]!.signal.aborted, true);
    assert.equal(fs.existsSync(csrDirectory), true, "physical ownership keeps the private root until settlement");
    assert.equal(logCalls.some(call => call.message.includes("fallback=common-name-only")), false);

    rejectLate(new Error(privateCanary));
    await nextTurn();
    await nextTurn();
    assert.equal(fs.existsSync(csrDirectory), false, "late rejection releases only the exact private CSR root");
    assert.equal(JSON.stringify(logCalls).includes(privateCanary), false);
});

test(
    "a timed-out self-signed primary cannot fall back or commit late and a fresh retry succeeds",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-timeout-primary-"));
        const dir = path.join(root, "certs");
        const identity = "timeout-primary.example.test";
        const candidate = generateFixturePair(root, "candidate", {
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${identity}`]
        });
        const { logger, calls: logCalls } = recordingLogger();
        let runCalls = 0;
        let capturedArgs: string[] = [];
        let firstOptions: Parameters<CertificateCommandRunner>[2] | undefined;
        let resolveLate!: (value: unknown) => void;
        const late = new Promise<unknown>(resolve => {
            resolveLate = resolve;
        });
        try {
            const service = new CertificateService(dir, logger, {
                opensslTimeoutMs: 25,
                run: async (_command, args, options) => {
                    runCalls += 1;
                    if (runCalls === 1) {
                        capturedArgs = [...args];
                        firstOptions = options;
                        return await late;
                    }
                    return writePairOutputs(args, candidate);
                }
            });

            await assert.rejects(
                () => service.ensureSelfSigned(identity, [identity]),
                (error: Error) => error.message === CERTIFICATE_GENERATION_TIMEOUT_MESSAGE
            );
            assert.equal(runCalls, 1, "the primary timeout cannot enter the config fallback");
            assert.equal(firstOptions?.killSignal, "SIGKILL");
            assert.equal(firstOptions?.maxBuffer, SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES);
            assert.equal(firstOptions?.signal.aborted, true);
            assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);
            assert.equal(logCalls.some(call => call.message === "generated self-signed certificate"), false);

            resolveLate(writePairOutputs(capturedArgs, candidate));
            await nextTurn();
            await nextTurn();
            assert.equal(
                fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)),
                false,
                "late primary output has no commit authority"
            );

            const retried = await service.ensureSelfSigned(identity, [identity]);
            assert.equal(runCalls, 2, "the timeout-neutral FIFO admits one fresh explicit retry");
            assert.deepEqual(retried, candidate);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE), "utf8")), {
                version: 1,
                cert: candidate.cert,
                key: candidate.key
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a timed-out self-signed fallback retains its config and FIFO ownership until settlement",
    { skip: hasOpenssl ? false : "openssl not available" },
    async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-timeout-fallback-"));
        const dir = path.join(root, "certs");
        const identity = "timeout-fallback.example.test";
        const candidate = generateFixturePair(root, "candidate", {
            subjectAltNames: ["DNS:localhost", "IP:127.0.0.1", `DNS:${identity}`]
        });
        const opensslTimeoutMs = 30_000;
        // Admit the fallback before advancing its deadline. A tiny real-time budget can expire
        // during config staging under whole-suite load and would test the pre-launch timeout path.
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const commandOptions: Array<Parameters<CertificateCommandRunner>[2]> = [];
        let runCalls = 0;
        let fallbackArgs: string[] = [];
        let configPath = "";
        let resolveLate!: (value: unknown) => void;
        const late = new Promise<unknown>(resolve => {
            resolveLate = resolve;
        });
        try {
            const service = new CertificateService(dir, silent, {
                opensslTimeoutMs,
                run: async (_command, args, options) => {
                    runCalls += 1;
                    commandOptions.push(options);
                    if (runCalls === 1) {
                        throw addExtUnsupportedError(
                            "addext unavailable",
                            'openssl req: Unsupported option "-addext".\n',
                            { code: "EINVAL", errno: 22 }
                        );
                    }
                    if (runCalls === 2) {
                        fallbackArgs = [...args];
                        const configIndex = args.indexOf("-config");
                        assert.notEqual(configIndex, -1);
                        configPath = args[configIndex + 1]!;
                        return await late;
                    }
                    return writePairOutputs(args, candidate);
                }
            });

            const timedOut = assert.rejects(
                () => service.ensureSelfSigned(identity, [identity]),
                (error: Error) => error.message === CERTIFICATE_GENERATION_TIMEOUT_MESSAGE
            );
            await nextTurn();
            await nextTurn();
            assert.equal(runCalls, 2, "the controlled deadline starts the pending fallback first");
            t.mock.timers.tick(opensslTimeoutMs);
            await timedOut;
            assert.equal(runCalls, 2);
            assert.strictEqual(commandOptions[0]!.signal, commandOptions[1]!.signal);
            assert.ok(commandOptions[1]!.timeout <= commandOptions[0]!.timeout);
            assert.equal(commandOptions[1]!.signal.aborted, true);
            assert.equal(fs.existsSync(configPath), true, "pending physical work retains its exact config inode");
            assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);

            let retrySettled = false;
            const retry = service.ensureSelfSigned(identity, [identity]).then(
                material => {
                    retrySettled = true;
                    return material;
                },
                error => {
                    retrySettled = true;
                    throw error;
                }
            );
            await nextTurn();
            await nextTurn();
            assert.equal(runCalls, 2, "a retry cannot overlap the physically pending fallback");
            assert.equal(retrySettled, false);

            resolveLate(writePairOutputs(fallbackArgs, candidate));
            const retried = await retry;
            assert.equal(fs.existsSync(configPath), false);
            assert.equal(fs.existsSync(path.dirname(configPath)), false);
            assert.equal(runCalls, 3);
            assert.deepEqual(retried, candidate);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("OpenSSL SAN fallbacks keep private command and error data out of logs", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-log-"));
    const fallbackIdentity = "fallback.example.test";
    const privateCanaries = [
        "private.example.test?token=certificate-secret",
        "/Users/alice/private/certificate.pem",
        "password=certificate-password",
        "Bearer certificate-token",
        "violet certificate failure prose"
    ];
    const { logger, calls } = recordingLogger();
    const selfSignedFallbackCalls: string[][] = [];
    let fallbackConfig = "";
    let fallbackConfigMode = 0;
    let fallbackConfigPath = "";
    const run: CertificateCommandRunner = async (command, args, options) => {
        if (args.includes("-x509") && args.includes("-addext")) {
            throw addExtUnsupportedError(privateCanaries.join(" | "), undefined, { code: "EINVAL", errno: 22 });
        }
        if (args.includes("-x509")) {
            selfSignedFallbackCalls.push([...args]);
            const configIndex = args.indexOf("-config");
            assert.notEqual(configIndex, -1);
            fallbackConfigPath = args[configIndex + 1]!;
            fallbackConfig = fs.readFileSync(fallbackConfigPath, "utf8");
            fallbackConfigMode = permissionMode(fallbackConfigPath);
            const stdout = execFileSync(command, args, {
                encoding: "utf8",
                env: options.env,
                maxBuffer: SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES
            });
            return { stdout, stderr: "" };
        }
        if (args.includes("-addext")) {
            throw addExtUnsupportedError(privateCanaries.join(" | "), undefined, { code: "EINVAL", errno: 22 });
        }
        const outIndex = args.indexOf("-out");
        const keyOutIndex = args.indexOf("-keyout");
        if (keyOutIndex >= 0) fs.writeFileSync(args[keyOutIndex + 1]!, "-----BEGIN PRIVATE KEY-----\nkey\n");
        if (outIndex >= 0) {
            const output = args[outIndex + 1]!;
            const contents =
                args[0] === "genrsa"
                    ? "-----BEGIN PRIVATE KEY-----\nkey\n"
                    : args.includes("-outform")
                      ? Buffer.from([0, 127, 128, 255])
                      : "-----BEGIN CERTIFICATE-----\ncert\n";
            fs.writeFileSync(output, contents);
        }
    };

    try {
        const service = new CertificateService(dir, logger, { run });
        const csr = await service.generateKeyAndCsr(privateCanaries[0]!, [privateCanaries[1]!]);
        assert.match(csr.keyPem, /PRIVATE KEY/);
        assert.equal(csr.csrDerB64Url, "AH-A_w");

        const material = await service.ensureSelfSigned(fallbackIdentity, [fallbackIdentity]);
        assert.match(material.cert, /BEGIN CERTIFICATE/);
        assert.match(material.key, /PRIVATE KEY/);
        const certificate = new X509Certificate(material.cert);
        assert.match(certificate.subject, /(?:^|\n)CN=Gator(?:$|\n)/);
        assert.equal(certificate.checkHost(fallbackIdentity), fallbackIdentity);
        assert.equal(
            certificate.subjectAltName,
            `DNS:localhost, IP Address:127.0.0.1, DNS:${fallbackIdentity}`,
            "the fallback config creates the exact authoritative SAN set"
        );
        assert.ok(
            selfSignedFallbackCalls[0]?.includes("-config"),
            "fallback uses a bounded owner-only OpenSSL config"
        );
        assert.ok(
            selfSignedFallbackCalls[0]?.includes("-extensions"),
            "fallback still requests the SAN extension"
        );
        assert.equal(selfSignedFallbackCalls[0]?.[selfSignedFallbackCalls[0]!.indexOf("-keyout") + 1], "/dev/stdout");
        assert.equal(selfSignedFallbackCalls[0]?.[selfSignedFallbackCalls[0]!.indexOf("-out") + 1], "/dev/stdout");
        assert.equal(
            fallbackConfig,
            `[req]\ndistinguished_name=gator_dn\n[gator_dn]\n[gator_san]\nsubjectAltName=DNS:localhost,IP:127.0.0.1,DNS:${fallbackIdentity}\n`
        );
        assert.equal(fallbackConfigMode, 0o600);
        assert.equal(fs.existsSync(fallbackConfigPath), false);
        assert.equal(fs.existsSync(path.dirname(fallbackConfigPath)), false);

        assert.ok(calls.some(call => call.message.includes("CSR SAN extension unavailable")));
        assert.ok(calls.some(call => call.message.includes("self-signed certificate SAN extension unavailable")));
        assert.ok(calls.every(call => call.args.length === 0), "every logger call receives one reviewed string");
        const reachedLogger = JSON.stringify(calls);
        for (const canary of privateCanaries) assert.ok(!reachedLogger.includes(canary), `log leaked ${canary}`);
        assert.match(reachedLogger, /code=EINVAL errno=22/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("unclassified OpenSSL failures cannot enter either SAN compatibility fallback", async () => {
    const privateCanary = "PRIVATE_UNCLASSIFIED_OPENSSL_ERROR /Users/alice/certs/key.pem";
    let hostileStderrGetterCalls = 0;
    const failures: Array<[string, () => unknown]> = [
        ["missing executable", () => Object.assign(new Error(privateCanary), { code: "ENOENT" })],
        ["permission denied", () => Object.assign(new Error(privateCanary), { code: "EACCES" })],
        [
            "message-only invalid argument",
            () => Object.assign(new Error("req: Unknown option: -addext"), { code: "EINVAL" })
        ],
        [
            "stdout-only diagnostic",
            () => Object.assign(new Error(privateCanary), { stdout: "req: Unknown option: -addext\n" })
        ],
        [
            "private near match",
            () => Object.assign(new Error(privateCanary), { stderr: `req: Unknown option: -addext ${privateCanary}\n` })
        ],
        [
            "oversized stderr",
            () => Object.assign(new Error(privateCanary), {
                stderr: `${"x".repeat(SELF_SIGNED_MATERIAL_RECORD_MAX_BYTES)}\nreq: Unknown option: -addext\n`
            })
        ],
        [
            "malformed stderr",
            () => Object.assign(new Error(privateCanary), {
                stderr: Buffer.concat([Buffer.from("req: Unknown option: -addext\n"), Buffer.from([0xff])])
            })
        ],
        [
            "signal failure",
            () => Object.assign(new Error(privateCanary), { signal: "SIGTERM", stderr: "process stopped near -addext\n" })
        ],
        [
            "hostile stderr getter",
            () => Object.defineProperty(new Error(privateCanary), "stderr", {
                get: () => {
                    hostileStderrGetterCalls += 1;
                    throw new Error("hostile stderr getter");
                }
            })
        ]
    ];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-addext-classifier-"));
    try {
        for (const [index, [name, failure]] of failures.entries()) {
            const csrLogs = recordingLogger();
            let csrCalls = 0;
            let csrDirectory = "";
            const csrService = new CertificateService(path.join(root, `csr-${index}`), csrLogs.logger, {
                run: async (_command, args) => {
                    csrCalls += 1;
                    if (args[0] === "genrsa") {
                        const output = args[args.indexOf("-out") + 1]!;
                        csrDirectory = path.dirname(output);
                        fs.writeFileSync(output, "temporary key bytes", { mode: 0o600 });
                        return { stdout: "", stderr: "" };
                    }
                    throw failure();
                }
            });
            await assert.rejects(
                () => csrService.generateKeyAndCsr("classified.example.test"),
                (error: Error) => error.message === CSR_GENERATION_FAILED_MESSAGE,
                name
            );
            assert.equal(csrCalls, 2, `${name}: only key generation and the SAN-capable CSR run`);
            assert.equal(fs.existsSync(csrDirectory), false, `${name}: private CSR staging is removed`);
            assert.equal(csrLogs.calls.some(call => call.message.includes("fallback=")), false, name);
            assert.equal(JSON.stringify(csrLogs.calls).includes(privateCanary), false, name);

            const selfSignedLogs = recordingLogger();
            const selfSignedDir = path.join(root, `self-${index}`);
            let selfSignedCalls = 0;
            const selfSignedService = new CertificateService(selfSignedDir, selfSignedLogs.logger, {
                run: async () => {
                    selfSignedCalls += 1;
                    throw failure();
                }
            });
            await assert.rejects(
                () => selfSignedService.ensureSelfSigned(),
                (error: Error) => error.message === SELF_SIGNED_GENERATION_FAILED_MESSAGE,
                name
            );
            assert.equal(selfSignedCalls, 1, `${name}: self-signed fallback is not launched`);
            assert.equal(fs.existsSync(path.join(selfSignedDir, SELF_SIGNED_MATERIAL_FILE)), false, name);
            assert.equal(selfSignedLogs.calls.some(call => call.message.includes("fallback=")), false, name);
            assert.equal(JSON.stringify(selfSignedLogs.calls).includes(privateCanary), false, name);
        }
        assert.equal(hostileStderrGetterCalls, 0, "classification never invokes an untrusted stderr accessor");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("fallback output is validated before any self-signed material commit", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cert-fallback-invalid-output-"));
    const dir = path.join(root, "certs");
    let runCalls = 0;
    try {
        const service = new CertificateService(dir, silent, {
            run: async () => {
                runCalls += 1;
                if (runCalls === 1) throw addExtUnsupportedError("addext unavailable", undefined, { code: "EINVAL" });
                return {
                    stdout: "-----BEGIN CERTIFICATE-----\nPRIVATE_BAD_FALLBACK_OUTPUT\n-----END CERTIFICATE-----\n",
                    stderr: "PRIVATE_FALLBACK_STDERR"
                };
            }
        });
        await assert.rejects(
            () => service.ensureSelfSigned(),
            (error: Error) =>
                error.message === INVALID_GENERATED_SELF_SIGNED_MESSAGE &&
                !error.message.includes("PRIVATE_BAD_FALLBACK_OUTPUT") &&
                !error.message.includes("PRIVATE_FALLBACK_STDERR")
        );
        assert.equal(runCalls, 2);
        assert.equal(fs.existsSync(path.join(dir, SELF_SIGNED_MATERIAL_FILE)), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("hostFromServerAddress extracts the bare hostname", () => {
    assert.equal(hostFromServerAddress("https://gator.example.com:1235"), "gator.example.com");
    assert.equal(hostFromServerAddress("https://[::1]:1235"), "::1");
    assert.equal(hostFromServerAddress("not a url"), undefined);
    assert.equal(hostFromServerAddress(""), undefined);
});

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fingerprintReport } from "./fingerprint";
import {
  assertOwnerOnlyDirectory,
  ensureOwnerOnlyDirectory,
  ownerOnlyFileSize,
  ownerOnlyFileStats,
  readOwnerOnlyFileBuffer,
  removeOwnerOnlyFile,
  writeOwnerOnlyFileAtomic,
  writeOwnerOnlyFileExclusive,
  type OwnerOnlyDirectory,
} from "../core/ownerOnlyFs";

/**
 * Fingerprints uploaded client error reports and writes them to disk, categorized. Each unique
 * fingerprint (Sentry-style issue) has one sampled JSONL generation named by `index.json`; legacy
 * indexes without a generation still resolve `<fingerprint>.jsonl`. A sampled update is staged as
 * a fresh immutable file before the atomic index commit publishes its name. Every filesystem call
 * is guarded — a disk error must never throw into the request handler (the same contract as the
 * server's on-disk log sink).
 *
 * Clients are expected to redact before upload, but the server treats every field as untrusted and
 * applies its own conservative credential/URL/path scrub before fingerprinting or persistence.
 */

export interface IngestReport {
  level: string;
  message: string;
  stack?: string;
  tag?: string;
  /** Client capture time (epoch ms). */
  timestamp: number;
  meta?: string;
}

export interface ClientContext {
  appVersion?: string;
  platform?: string;
  osVersion?: string;
  deviceModel?: string;
}

interface IndexEntry {
  count: number;
  firstSeen: number;
  lastSeen: number;
  level: string;
  title: string;
  topFrame: string;
  tag?: string;
  /** Server receipt time used for retention; client timestamps are not trusted for deletion. */
  lastReceivedAt?: number;
  /** Exact immutable sample generation. Missing selects the legacy `<fingerprint>.jsonl` file. */
  sampleFile?: string;
}

interface IndexFile {
  updatedAt: number;
  total: number;
  categories: Record<string, IndexEntry>;
}

/** Hard byte cap for each per-fingerprint sample file. */
const MAX_BYTES_PER_FILE = 1024 * 1024;
/** Bound index growth — evict the least-recently-seen fingerprints past this many. */
const MAX_CATEGORIES = 2000;
/** Bound index reads even when a corrupted or raced file bypasses normal category-count limits. */
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
/** Bound categorized report data even when every upload has a different fingerprint. */
const MAX_TOTAL_CATEGORY_BYTES = 32 * 1024 * 1024;
/** Reports are diagnostic cache data, not a permanent archive. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Keep enough early examples to diagnose a new issue without retaining a hot loop verbatim. */
const PERSIST_FIRST_OCCURRENCES = 10;
/** After the early examples, persist only each 100th aggregate occurrence. */
const PERSIST_EVERY_OCCURRENCES = 100;
/** Run retention/quota cleanup even when no client submits another report. */
const MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
const MANIFESTED_SAMPLE_FILE_RE = /^v1-([0-9a-f]{16})-([0-9a-f]{64})-([0-9a-f]{32})\.jsonl$/;

export interface ErrorReportMaintenanceScheduler {
  setInterval(callback: () => void, intervalMs: number): object;
  clearInterval(handle: object): void;
}

export interface ErrorReportStoreOptions {
  now?: () => number;
  maxBytesPerFile?: number;
  maxCategories?: number;
  maxTotalBytes?: number;
  retentionMs?: number;
  /** Persist occurrences 1..N for each fingerprint (default: 10). */
  persistFirstOccurrences?: number;
  /** After the initial samples, persist each Nth aggregate occurrence (default: 100). */
  persistEveryOccurrences?: number;
  maintenanceIntervalMs?: number;
  /** Injectable timer seam for deterministic lifecycle tests. */
  maintenanceScheduler?: ErrorReportMaintenanceScheduler;
  /** Injectable wrapper around the final index commit for deterministic failure tests. */
  indexWriter?: (commit: () => void) => void;
}

export interface ErrorReportPurgeResult {
  filesRemoved: number;
  bytesRemoved: number;
  /** True only when both report directories were available and every retained file was removed. */
  complete: boolean;
}

const DEFAULT_MAINTENANCE_SCHEDULER: ErrorReportMaintenanceScheduler = {
  setInterval(callback, intervalMs) {
    const handle = setInterval(callback, intervalMs);
    handle.unref();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

// A key that contains one of these words anywhere is secret, for example my_password.
const SECRET_KEY_WORD =
  "(?:password|passwd|pwd|token|secret|cookie|authorization|credential|private[-_]?key|api[-_]?key|__secure-)";
// Google sign-in cookie names, which count only as a whole key.
const EXACT_SECRET_KEY = "(?:sid|hsid|ssid|osid|apisid|sapisid)";
// These labels mirror the main logger's structured private-content denylist. This remains defense
// in depth: producers must not put an unlabeled message body into an error report because arbitrary
// prose cannot be reliably distinguished from diagnostic text.
const PRIVATE_CONTENT_KEY_FRAGMENT =
  "(?:private[-_]?message|message[-_]?content|message[-_]?text|attachment[-_]?path|file[-_]?path|data[-_]?base64|attributed[-_]?body|message|text|body|content|caption|payload|data)";
// A key is either a whole run of key characters that contains a secret word, or one exact cookie or
// private-content name. The lookbehind starts the first form only at the start of a run, and the
// lookahead finds the word once, so a long run is read a fixed number of times instead of once per
// position (the old pattern took about 0.6 s on 20,000 characters of "a-a-a-"). Every key the old
// pattern found is still found, and a secret word inside a longer key (x__secure-foo) now is too.
const SECRET_ASSIGNMENT_RE = new RegExp(
  `((?:"|')?(?:(?<![a-z0-9_-])(?=[a-z0-9_-]*?${SECRET_KEY_WORD})[a-z0-9_-]+|\\b(?:${EXACT_SECRET_KEY}|${PRIVATE_CONTENT_KEY_FRAGMENT}))\\b(?:"|')?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`,
  "gi"
);
// PEM labels are standardized uppercase. A missing or mismatched END marker consumes the rest of
// this already schema-bounded field so a truncated private key fails closed instead of persisting.
const PEM_PRIVATE_KEY_RE = new RegExp(
  "-----BEGIN ((?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\\s\\S]*?(?:-----END \\1-----|$)",
  "g"
);
// Restrict standalone-token detection to the normal compact-JWT shape: JSON-looking base64url
// header and payload segments plus a nontrivial signature. The prefix capture preserves adjacent
// diagnostic punctuation without using a lookbehind assertion.
const COMPACT_JWT_RE =
  /(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{16,}(?=$|[^A-Za-z0-9_-])/g;
// Keep runtime report storage aligned with the repository's commit-time scanner for credentials
// whose public prefix and exact length make them identifiable without guessing from entropy.
const PREFIXED_CREDENTIAL_RE =
  /(^|[^A-Za-z0-9_])(?:(?:AKIA|ASIA)[0-9A-Z]{16}(?=$|[^A-Za-z0-9_])|gh[pousr]_[A-Za-z0-9]{36,}(?=$|[^A-Za-z0-9_])|AIza[0-9A-Za-z_-]{35}(?=$|[^0-9A-Za-z_-])|xox[abprs]-[0-9A-Za-z-]{10,}(?=$|[^0-9A-Za-z-]))/g;
// Netscape cookie jars separate the cookie name and value with a tab rather than '='. Mirror the
// incident-driven commit scanner's exact Google auth-cookie names and minimum value length.
// The separator is "spaces, then '='" or "spaces up to the first tab" ([^\S\t] is any space except
// a tab). A plain \s*[=\t] let either part take a tab, so a run of tabs was split every possible
// way (1 s on 20,000 characters).
const GOOGLE_AUTH_COOKIE_RE =
  /(\b(?:__Secure-[13]PSID(?:TS|CC)?|SAPISID|APISID|HSID|SSID|SID|OSID|NID)(?:\s*=|[^\S\t]*\t)\s*["']?)[A-Za-z0-9_./+-]{20,}/g;
const AUTHORIZATION_RE = /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]+/gi;
const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;
const EMAIL_CHARACTER = "[A-Z0-9._%+-]";
const EMAIL_DOMAIN = "@[A-Z0-9.-]+\\.[A-Z]{2,}\\b";
// An address starts where a run of address characters starts, and needs a letter, digit or
// underscore before its '@' (in a fresh run, the old leading \b could start a match only there).
// Starting only there means a long run is read a fixed number of times instead of once per
// position; the old pattern took about 0.6 s on 20,000 characters of "a-a-a-". The repeated tail
// takes an address glued straight onto the previous one (a@b.cc+d@e.ff) into the same match, as
// the old pattern did with its next match, so no address it redacted can now slip through.
// '_' is left out of the leading symbols on purpose: \w already matches it, and with '_' in both
// a run of '_' could be split between them every possible way (0.6 s on 20,000 characters).
const EMAIL_RE = new RegExp(
  `(?<!${EMAIL_CHARACTER})[.%+-]*\\w${EMAIL_CHARACTER}*${EMAIL_DOMAIN}(?:${EMAIL_CHARACTER}+${EMAIL_DOMAIN})*`,
  "gi"
);
const UNIX_PRIVATE_PATH_RE =
  /(?:file:\/\/)?\/(?:Users|home|Volumes|private|var|tmp)\/[^\s"'`]+/g;
const WINDOWS_PRIVATE_PATH_RE = /\b[A-Z]:\\(?:[^\\\s"'`]+\\)*[^\\\s"'`]*/gi;

/** Best-effort defense in depth for the client-controlled diagnostic text retained on disk. */
function redactDiagnosticText(value: string): string {
  return value
    .replace(PEM_PRIVATE_KEY_RE, "[redacted-private-key]")
    .replace(COMPACT_JWT_RE, "$1[redacted-jwt]")
    .replace(PREFIXED_CREDENTIAL_RE, "$1[redacted-credential]")
    .replace(GOOGLE_AUTH_COOKIE_RE, "$1[redacted-google-cookie]")
    .replace(URL_RE, "[redacted-url]")
    .replace(AUTHORIZATION_RE, "[redacted-authorization]")
    .replace(SECRET_ASSIGNMENT_RE, "$1[redacted]")
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(UNIX_PRIVATE_PATH_RE, "[redacted-path]")
    .replace(WINDOWS_PRIVATE_PATH_RE, "[redacted-path]");
}

function redactOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : redactDiagnosticText(value);
}

function redactReport(report: IngestReport): IngestReport {
  return {
    ...report,
    level: redactDiagnosticText(report.level),
    message: redactDiagnosticText(report.message),
    stack: redactOptional(report.stack),
    tag: redactOptional(report.tag),
    meta: redactOptional(report.meta),
  };
}

function redactContext(ctx: ClientContext): ClientContext {
  return {
    appVersion: redactOptional(ctx.appVersion),
    platform: redactOptional(ctx.platform),
    osVersion: redactOptional(ctx.osVersion),
    deviceModel: redactOptional(ctx.deviceModel),
  };
}

function emptyIndex(): IndexFile {
  return { updatedAt: 0, total: 0, categories: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function legacySampleFileName(fingerprint: string): string {
  return `${safeName(fingerprint)}.jsonl`;
}

function asciiCaseFold(value: string): string {
  return value.replace(/[A-Z]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) + 0x20)
  );
}

function manifestedSampleDigest(
  fingerprint: string,
  fileName: string
): string | null {
  const match = MANIFESTED_SAMPLE_FILE_RE.exec(fileName);
  if (!match || match[1] !== fingerprint.toLowerCase()) return null;
  return match[2] ?? null;
}

function activeSampleFileName(
  fingerprint: string,
  entry: IndexEntry
): string {
  return entry.sampleFile ?? legacySampleFileName(fingerprint);
}

function parseIndex(value: unknown): IndexFile | null {
  if (!isRecord(value) || !isRecord(value.categories)) return null;
  if (
    !Number.isFinite(value.updatedAt) ||
    !Number.isSafeInteger(value.total) ||
    Number(value.total) < 0
  ) {
    return null;
  }

  const updatedAt = Number(value.updatedAt);
  const categories: Record<string, IndexEntry> = Object.create(null);
  const caseFoldedFingerprints = new Set<string>();
  const caseFoldedSampleFiles = new Set<string>();
  for (const [fingerprint, candidate] of Object.entries(value.categories)) {
    if (!/^[a-f0-9]{16}$/i.test(fingerprint) || !isRecord(candidate))
      return null;
    if (
      !Number.isSafeInteger(candidate.count) ||
      Number(candidate.count) < 0 ||
      !Number.isFinite(candidate.firstSeen) ||
      !Number.isFinite(candidate.lastSeen) ||
      typeof candidate.level !== "string" ||
      typeof candidate.title !== "string" ||
      typeof candidate.topFrame !== "string" ||
      (candidate.tag !== undefined && typeof candidate.tag !== "string")
    ) {
      return null;
    }

    const foldedFingerprint = asciiCaseFold(fingerprint);
    if (caseFoldedFingerprints.has(foldedFingerprint)) return null;
    caseFoldedFingerprints.add(foldedFingerprint);

    const hasSampleFile = Object.hasOwn(candidate, "sampleFile");
    if (
      hasSampleFile &&
      (typeof candidate.sampleFile !== "string" ||
        manifestedSampleDigest(fingerprint, candidate.sampleFile) === null)
    ) {
      return null;
    }

    const sampleFile = hasSampleFile
      ? (candidate.sampleFile as string)
      : legacySampleFileName(fingerprint);
    const foldedSampleFile = asciiCaseFold(sampleFile);
    if (caseFoldedSampleFiles.has(foldedSampleFile)) return null;
    caseFoldedSampleFiles.add(foldedSampleFile);

    categories[fingerprint] = {
      count: Number(candidate.count),
      firstSeen: Number(candidate.firstSeen),
      lastSeen: Number(candidate.lastSeen),
      level: candidate.level,
      title: candidate.title,
      topFrame: candidate.topFrame,
      tag: candidate.tag,
      lastReceivedAt: Number.isFinite(candidate.lastReceivedAt)
        ? Number(candidate.lastReceivedAt)
        : updatedAt,
      ...(hasSampleFile ? { sampleFile } : {}),
    };
  }

  return { updatedAt, total: Number(value.total), categories };
}

/** Return the newest newline-terminated records that fit, preserving their original bytes/order. */
function newestCompleteJsonlTail(contents: Buffer, maxBytes: number): Buffer {
  if (contents.length === 0 || maxBytes <= 0) return Buffer.alloc(0);

  const lastLineFeed = contents.lastIndexOf(0x0a);
  if (lastLineFeed < 0) return Buffer.alloc(0);

  const records: Buffer[] = [];
  let retainedBytes = 0;
  let recordEnd = lastLineFeed + 1;
  while (recordEnd > 0) {
    const previousLineFeed = contents.lastIndexOf(0x0a, recordEnd - 2);
    const recordStart = previousLineFeed + 1;
    const record = contents.subarray(recordStart, recordEnd);
    recordEnd = recordStart;

    // Empty lines carry no report. Stop at the first nonempty record that would break the newest
    // contiguous suffix instead of reaching past it for an older sample.
    if (record.length === 1) continue;
    if (record.length > maxBytes - retainedBytes) break;
    records.push(record);
    retainedBytes += record.length;
  }

  records.reverse();
  return Buffer.concat(records, retainedBytes);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/** Visit one directory entry at a time while preserving the first scan/callback failure. */
function visitOwnerOnlyDirectoryEntries(
  directory: OwnerOnlyDirectory,
  visit: (entry: fs.Dirent) => void
): void {
  assertOwnerOnlyDirectory(directory);
  const opened = fs.opendirSync(directory.path);
  let primaryFailure = false;
  try {
    while (true) {
      const entry = opened.readSync();
      if (entry === null) return;
      visit(entry);
    }
  } catch (error) {
    primaryFailure = true;
    throw error;
  } finally {
    try {
      opened.closeSync();
    } catch (error) {
      // A close failure is primary only when scanning and the callback both succeeded.
      // eslint-disable-next-line no-unsafe-finally
      if (!primaryFailure) throw error;
    }
  }
}

export class ErrorReportStore {
  private readonly dir: OwnerOnlyDirectory | null;
  private readonly categoriesDir: OwnerOnlyDirectory | null;
  private readonly now: () => number;
  private readonly maxBytesPerFile: number;
  private readonly maxCategories: number;
  private readonly maxTotalBytes: number;
  private readonly retentionMs: number;
  private readonly persistFirstOccurrences: number;
  private readonly persistEveryOccurrences: number;
  private readonly maintenanceIntervalMs: number;
  private readonly maintenanceScheduler: ErrorReportMaintenanceScheduler;
  private readonly indexWriter: (commit: () => void) => void;
  private maintenanceTimer: object | null = null;
  private maintenancePassFailed = false;

  constructor(dir: string, opts: ErrorReportStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxBytesPerFile = positiveLimit(
      opts.maxBytesPerFile,
      MAX_BYTES_PER_FILE
    );
    this.maxCategories = positiveLimit(opts.maxCategories, MAX_CATEGORIES);
    this.maxTotalBytes = positiveLimit(
      opts.maxTotalBytes,
      MAX_TOTAL_CATEGORY_BYTES
    );
    this.retentionMs = positiveLimit(opts.retentionMs, RETENTION_MS);
    this.persistFirstOccurrences = positiveLimit(
      opts.persistFirstOccurrences,
      PERSIST_FIRST_OCCURRENCES
    );
    this.persistEveryOccurrences = positiveLimit(
      opts.persistEveryOccurrences,
      PERSIST_EVERY_OCCURRENCES
    );
    this.maintenanceIntervalMs = positiveLimit(
      opts.maintenanceIntervalMs,
      MAINTENANCE_INTERVAL_MS
    );
    this.maintenanceScheduler =
      opts.maintenanceScheduler ?? DEFAULT_MAINTENANCE_SCHEDULER;
    this.indexWriter = opts.indexWriter ?? ((commit) => commit());
    let preparedDir: OwnerOnlyDirectory | null;
    let preparedCategories: OwnerOnlyDirectory | null;
    try {
      preparedDir = ensureOwnerOnlyDirectory(dir);
      preparedCategories = ensureOwnerOnlyDirectory(
        `${preparedDir.path}/categories`
      );
      this.correctExistingFiles(preparedDir, preparedCategories);
    } catch {
      // The store's documented contract is best-effort. An unsafe path disables persistence;
      // requests still complete and ingest() reports zero rather than touching a symlink.
      preparedDir = null;
      preparedCategories = null;
    }
    this.dir = preparedDir;
    this.categoriesDir = preparedCategories;
  }

  /** Startup migration for pre-hardening 0644 files. Unexpected entries fail closed. */
  private correctExistingFiles(
    dir: OwnerOnlyDirectory,
    categories: OwnerOnlyDirectory
  ): void {
    visitOwnerOnlyDirectoryEntries(dir, (entry) => {
      if (entry.name === "categories") {
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          throw new Error("error-report categories path is unsafe");
        }
        return;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("error-report directory contains an unsafe entry");
      }
      ownerOnlyFileSize(dir, entry.name);
    });
    visitOwnerOnlyDirectoryEntries(categories, (entry) => {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error(
          "error-report categories directory contains an unsafe entry"
        );
      }
      ownerOnlyFileSize(categories, entry.name);
    });
  }

  /**
   * Fingerprint + accept a batch. Returns how many reports reached the aggregate index. A bounded,
   * deterministic sample generation is published for occurrences 1..N, then each Mth aggregate
   * occurrence. Best-effort: a disk error yields a lower count (or 0) rather than throwing.
   */
  ingest(reports: IngestReport[], ctx: ClientContext = {}): number {
    if (reports.length === 0) return 0;
    if (!this.dir || !this.categoriesDir) return 0;
    const index = this.readIndex();
    if (!index) return 0;
    // The index just read is the only committed manifest. Remove only files it does not name
    // before applying any in-memory retention or quota decision.
    this.removeUnindexedCategoryFiles(index);
    const receivedAt = this.now();
    this.pruneExpired(index, receivedAt);
    const safeContext = redactContext(ctx);
    const categoryKeysByFold = new Map<string, string>();
    for (const fingerprint of Object.keys(index.categories)) {
      categoryKeysByFold.set(fingerprint.toLowerCase(), fingerprint);
    }
    let accepted = 0;
    for (const untrustedReport of reports) {
      try {
        const r = redactReport(untrustedReport);
        const fp = fingerprintReport(r);
        const categoryFingerprint =
          categoryKeysByFold.get(fp.fingerprint.toLowerCase()) ??
          fp.fingerprint;
        const existingEntry = index.categories[categoryFingerprint];
        const occurrence = (existingEntry?.count ?? 0) + 1;
        let sampleFile: string | undefined;
        if (this.shouldPersistOccurrence(
          categoryFingerprint,
          existingEntry,
          occurrence
        )) {
          const line = JSON.stringify({
            fingerprint: fp.fingerprint,
            level: r.level,
            message: r.message,
            normalizedMessage: fp.normalizedMessage,
            topFrame: fp.topFrame,
            stack: r.stack,
            tag: r.tag,
            meta: r.meta,
            timestamp: r.timestamp,
            receivedAt,
            client: safeContext,
          });
          sampleFile = this.stageSampleLine(
            categoryFingerprint,
            existingEntry
              ? activeSampleFileName(categoryFingerprint, existingEntry)
              : null,
            line
          );
        }
        this.bump(
          index,
          categoryFingerprint,
          fp.title,
          fp.topFrame,
          r,
          receivedAt,
          sampleFile
        );
        categoryKeysByFold.set(
          categoryFingerprint.toLowerCase(),
          categoryFingerprint
        );
        accepted += 1;
      } catch {
        // skip a single malformed report; keep ingesting the rest
      }
    }
    index.total += accepted;
    index.updatedAt = receivedAt;
    this.pruneIndex(index);
    this.enforceTotalBytes(index);
    if (!this.writeIndexAtomic(index)) return 0;
    // Only a proven index commit revokes the old generation names. Cleanup failure merely leaves
    // retryable orphans and cannot invalidate the committed manifest.
    this.removeUnindexedCategoryFiles(index);
    return accepted;
  }

  /**
   * Start the idle maintenance backstop. The first pass runs immediately, then a single unref'ed
   * interval owns later work. Both scheduler and filesystem failures stay best-effort/no-throw.
   */
  startMaintenance(): void {
    if (this.maintenanceTimer !== null) return;
    this.runMaintenance();
    try {
      this.maintenanceTimer = this.maintenanceScheduler.setInterval(
        () => this.runMaintenance(),
        this.maintenanceIntervalMs
      );
    } catch {
      this.maintenanceTimer = null;
    }
  }

  /** Stop the maintenance timer. Idempotent and safe during partial startup/rollback. */
  stopMaintenance(): void {
    if (this.maintenanceTimer === null) return;
    const timer = this.maintenanceTimer;
    this.maintenanceTimer = null;
    try {
      this.maintenanceScheduler.clearInterval(timer);
    } catch {
      // Shutdown must continue even if an injected/host timer implementation fails.
    }
  }

  /** Prepared storage, logical scheduler ownership, and the latest top-level maintenance outcome. */
  maintenanceState():
    | "storage-unavailable"
    | "scheduling-inactive"
    | "maintenance-failed"
    | "scheduling-active" {
    if (this.dir === null || this.categoriesDir === null) {
      return "storage-unavailable";
    }
    if (this.maintenanceTimer === null) return "scheduling-inactive";
    return this.maintenancePassFailed
      ? "maintenance-failed"
      : "scheduling-active";
  }

  /** Run retention, orphan, category-count, and byte-quota cleanup without requiring ingestion. */
  runMaintenance(): void {
    if (!this.dir || !this.categoriesDir) return;
    let topLevelPassSucceeded = false;
    try {
      const index = this.readIndex();
      if (!index) return;
      this.removeUnindexedCategoryFiles(index);
      const maintainedAt = this.now();
      this.pruneExpired(index, maintainedAt);
      this.pruneIndex(index);
      this.enforceTotalBytes(index);
      index.updatedAt = maintainedAt;
      if (this.writeIndexAtomic(index)) {
        topLevelPassSucceeded = true;
        this.removeUnindexedCategoryFiles(index);
      }
    } catch {
      // The timer is a best-effort backstop; one failed pass retries on the next interval.
    } finally {
      // Individual orphan removals are intentionally best effort and do not prove or disprove the
      // top-level index pass. Clear this only after a later index read/update/commit succeeds.
      this.maintenancePassFailed = !topLevelPassSucceeded;
    }
  }

  /** Remove every app-owned persisted report while keeping the prepared directories reusable. */
  purge(): ErrorReportPurgeResult {
    if (!this.dir || !this.categoriesDir) {
      return { filesRemoved: 0, bytesRemoved: 0, complete: false };
    }

    let filesRemoved = 0;
    let bytesRemoved = 0;
    let complete = true;

    const purgeFiles = (
      directory: OwnerOnlyDirectory,
      skip: ReadonlySet<string> = new Set()
    ): void => {
      while (true) {
        let removedThisPass = 0;
        try {
          visitOwnerOnlyDirectoryEntries(directory, (entry) => {
            if (skip.has(entry.name)) return;
            // Never open a FIFO/socket/device during a destructive cleanup. A replacement link or
            // unexpected directory is retained and makes the result honestly incomplete.
            if (!entry.isFile() || entry.isSymbolicLink()) {
              complete = false;
              return;
            }
            try {
              const stats = ownerOnlyFileStats(directory, entry.name);
              if (!stats) return;
              if (!removeOwnerOnlyFile(directory, entry.name)) return;
              filesRemoved += 1;
              removedThisPass += 1;
              bytesRemoved += Number(stats.size);
            } catch {
              complete = false;
            }
          });
        } catch {
          complete = false;
          return;
        }

        let hasRemainingEntry = false;
        try {
          visitOwnerOnlyDirectoryEntries(directory, (entry) => {
            if (!skip.has(entry.name)) hasRemainingEntry = true;
          });
        } catch {
          complete = false;
          return;
        }
        if (!hasRemainingEntry) return;
        if (removedThisPass === 0) {
          complete = false;
          return;
        }
      }
    };

    // Delete category samples before the index so a partial result never claims that samples were
    // removed merely because their rollup disappeared. The maintenance timer can safely recreate
    // an empty index after a successful purge.
    purgeFiles(this.categoriesDir);
    purgeFiles(this.dir, new Set(["categories"]));
    return { filesRemoved, bytesRemoved, complete };
  }

  private shouldPersistOccurrence(
    fingerprint: string,
    entry: IndexEntry | undefined,
    occurrence: number
  ): boolean {
    if (
      occurrence <= this.persistFirstOccurrences ||
      occurrence % this.persistEveryOccurrences === 0
    ) {
      return true;
    }
    if (!this.categoriesDir)
      throw new Error("error-report store is unavailable");
    // An unindexed file is an orphan, never an authority to continue a prior sample stream.
    if (!entry) return true;
    // If a category file disappeared, recreate it on this occurrence instead of retaining an
    // index-only category forever. The owner-only helper also makes a swapped link/hardlink fail
    // the whole occurrence rather than treating an unsafe path as a reason to skip persistence.
    return (
      ownerOnlyFileSize(
        this.categoriesDir,
        activeSampleFileName(fingerprint, entry)
      ) === null
    );
  }

  private stageSampleLine(
    fingerprint: string,
    sourceFile: string | null,
    line: string
  ): string {
    if (!this.categoriesDir)
      throw new Error("error-report store is unavailable");
    const incoming = Buffer.from(`${line}\n`, "utf8");
    if (incoming.length > this.maxBytesPerFile) {
      throw new Error("error-report sample exceeds category byte limit");
    }

    let existing: Buffer = Buffer.alloc(0);
    if (sourceFile !== null) {
      const existingBytes = ownerOnlyFileSize(
        this.categoriesDir,
        sourceFile
      );
      // Never unbounded-read an oversized legacy or raced file. A bounded incoming record is the
      // only sample retained when the old contents cannot be safely established within the cap.
      if (existingBytes !== null && existingBytes <= this.maxBytesPerFile) {
        let captured: Buffer | null;
        try {
          captured = readOwnerOnlyFileBuffer(
            this.categoriesDir,
            sourceFile,
            this.maxBytesPerFile
          );
        } catch {
          captured = null;
        }
        if (captured !== null) {
          const expectedDigest = manifestedSampleDigest(
            fingerprint,
            sourceFile
          );
          if (
            expectedDigest !== null &&
            createHash("sha256").update(captured).digest("hex") !==
              expectedDigest
          ) {
            throw new Error("error-report sample generation digest mismatch");
          }
          existing = captured;
        }
      }
    }

    const retained =
      existing.length <= this.maxBytesPerFile - incoming.length
        ? existing
        : newestCompleteJsonlTail(
            existing,
            this.maxBytesPerFile - incoming.length
          );
    const replacement = Buffer.concat(
      [retained, incoming],
      retained.length + incoming.length
    );
    if (replacement.length > this.maxBytesPerFile) {
      throw new Error("error-report category byte limit invariant failed");
    }
    if (!/^[a-f0-9]{16}$/i.test(fingerprint)) {
      throw new Error("error-report fingerprint is invalid");
    }
    const digest = createHash("sha256")
      .update(replacement)
      .digest("hex");
    const generation = randomUUID().replaceAll("-", "");
    const fileName = `v1-${fingerprint.toLowerCase()}-${digest}-${generation}.jsonl`;
    if (manifestedSampleDigest(fingerprint, fileName) !== digest) {
      throw new Error("error-report sample generation name invariant failed");
    }
    writeOwnerOnlyFileExclusive(
      this.categoriesDir,
      fileName,
      replacement
    );
    return fileName;
  }

  private bump(
    index: IndexFile,
    fingerprint: string,
    title: string,
    frame: string,
    r: IngestReport,
    receivedAt: number,
    sampleFile: string | undefined
  ): void {
    const ts = Number.isFinite(r.timestamp) ? r.timestamp : receivedAt;
    const e = index.categories[fingerprint];
    if (e) {
      e.count += 1;
      e.lastSeen = Math.max(e.lastSeen, ts);
      e.firstSeen = Math.min(e.firstSeen, ts);
      if (sampleFile !== undefined) e.sampleFile = sampleFile;
    } else {
      if (sampleFile === undefined) {
        throw new Error("new error-report category has no sample generation");
      }
      index.categories[fingerprint] = {
        count: 1,
        firstSeen: ts,
        lastSeen: ts,
        level: r.level,
        title,
        topFrame: frame,
        tag: r.tag,
        lastReceivedAt: receivedAt,
        sampleFile,
      };
    }
    if (e) e.lastReceivedAt = receivedAt;
  }

  private readIndex(): IndexFile | null {
    if (!this.dir) return null;
    // Classify before opening: opening a FIFO read-only can block before descriptor validation.
    // The owner-only reader still verifies the descriptor after this check, so a link/hardlink or
    // directory swap fails closed instead of being followed. This mirrors orphan cleanup's FIFO
    // guard and keeps a pre-existing same-user replacement from stalling scheduled maintenance.
    try {
      const stats = fs.lstatSync(path.join(this.dir.path, "index.json"));
      if (!stats.isFile() || stats.isSymbolicLink()) return null;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) return null;
    }

    let contents: Buffer | null;
    try {
      contents = readOwnerOnlyFileBuffer(
        this.dir,
        "index.json",
        MAX_INDEX_BYTES
      );
    } catch {
      // Unsafe/unreadable is not the same as absent/corrupt. Keep every category untouched and
      // retry later rather than rebuilding an empty index and deleting valid data as orphans.
      return null;
    }
    if (contents === null) return emptyIndex();
    try {
      const parsed = parseIndex(
        JSON.parse(contents.toString("utf8")) as unknown
      );
      if (parsed) return parsed;
    } catch {
      // Syntactically corrupt JSON is explicitly recoverable: start fresh on the next write.
    }
    return emptyIndex();
  }

  private pruneIndex(index: IndexFile): void {
    const keys = Object.keys(index.categories);
    if (keys.length <= this.maxCategories) return;
    const byOldest = keys.sort(
      (a, b) =>
        this.receivedAt(index.categories[a]!) -
        this.receivedAt(index.categories[b]!)
    );
    for (const fingerprint of byOldest.slice(
      0,
      keys.length - this.maxCategories
    )) {
      this.removeCategoryReference(index, fingerprint);
    }
  }

  private pruneExpired(index: IndexFile, receivedAt: number): void {
    const cutoff = receivedAt - this.retentionMs;
    for (const [fingerprint, entry] of Object.entries(index.categories)) {
      let effectiveReceivedAt = this.receivedAt(entry);
      // A wall-clock rollback must not let a future-dated receipt evade retention or win
      // oldest-first quota ordering indefinitely. Conservatively grant one fresh window.
      if (Number.isFinite(receivedAt) && effectiveReceivedAt > receivedAt) {
        entry.lastReceivedAt = receivedAt;
        effectiveReceivedAt = receivedAt;
      }
      if (effectiveReceivedAt < cutoff)
        this.removeCategoryReference(index, fingerprint);
    }
  }

  private receivedAt(entry: IndexEntry): number {
    return Number.isFinite(entry.lastReceivedAt) ? entry.lastReceivedAt! : 0;
  }

  /** Remove files not named by the exact committed index snapshot supplied by the caller. */
  private removeUnindexedCategoryFiles(index: IndexFile): void {
    if (!this.categoriesDir) return;
    const categoriesDir = this.categoriesDir;
    try {
      const referencedFiles = new Set<string>();
      const referencedFilesByFold = new Map<string, string>();
      for (const [fingerprint, category] of Object.entries(
        index.categories
      )) {
        const fileName = activeSampleFileName(fingerprint, category);
        referencedFiles.add(fileName);
        referencedFilesByFold.set(asciiCaseFold(fileName), fileName);
      }
      visitOwnerOnlyDirectoryEntries(categoriesDir, (entry) => {
        // Do not ask the file helper to open a FIFO/socket/device: a FIFO opened read-only can
        // block the request forever before its type is rejected. Unsafe non-files stay untouched.
        if (!entry.isFile() || entry.isSymbolicLink()) return;
        if (referencedFiles.has(entry.name)) return;
        const caseFoldedReference = referencedFilesByFold.get(
          asciiCaseFold(entry.name)
        );
        if (caseFoldedReference !== undefined) {
          try {
            const referencedStats = ownerOnlyFileStats(
              categoriesDir,
              caseFoldedReference
            );
            const candidateStats = ownerOnlyFileStats(
              categoriesDir,
              entry.name
            );
            if (
              referencedStats !== null &&
              candidateStats !== null &&
              referencedStats.dev === candidateStats.dev &&
              referencedStats.ino === candidateStats.ino
            ) {
              return;
            }
          } catch {
            // An ambiguous case-only path is left untouched rather than risking deletion of the
            // live inode on a case-insensitive volume.
            return;
          }
        }
        try {
          removeOwnerOnlyFile(categoriesDir, entry.name);
        } catch {
          // An unsafe entry is left untouched. The owner-only helper will never follow it.
        }
      });
    } catch {
      // Best-effort store: cleanup failure must not escape into the request handler.
    }
  }

  private removeCategoryReference(index: IndexFile, fingerprint: string): boolean {
    if (!this.categoriesDir) return false;
    const entry = index.categories[fingerprint];
    if (!entry) return true;
    try {
      // Prove the currently referenced path is absent or a safe owner-only regular file, but do
      // not unlink it until an index commit has durably revoked the reference.
      ownerOnlyFileSize(
        this.categoriesDir,
        activeSampleFileName(fingerprint, entry)
      );
      delete index.categories[fingerprint];
      return true;
    } catch {
      // Keep the index entry when its active path cannot be safely classified.
      return false;
    }
  }

  private enforceTotalBytes(index: IndexFile): void {
    if (!this.categoriesDir) return;
    const sizes = new Map<string, number>();
    let total = 0;
    for (const fingerprint of Object.keys(index.categories)) {
      try {
        const entry = index.categories[fingerprint]!;
        const size = ownerOnlyFileSize(
          this.categoriesDir,
          activeSampleFileName(fingerprint, entry)
        );
        if (size === null) {
          delete index.categories[fingerprint];
          continue;
        }
        sizes.set(fingerprint, size);
        total += size;
      } catch {
        // An unsafe file remains indexed so later writes keep failing closed.
      }
    }
    if (total <= this.maxTotalBytes) return;
    const byOldest = [...sizes.keys()].sort(
      (a, b) =>
        this.receivedAt(index.categories[a]!) -
        this.receivedAt(index.categories[b]!)
    );
    for (const fingerprint of byOldest) {
      if (total <= this.maxTotalBytes) break;
      const size = sizes.get(fingerprint) ?? 0;
      if (this.removeCategoryReference(index, fingerprint)) total -= size;
    }
  }

  private writeIndexAtomic(index: IndexFile): boolean {
    const dir = this.dir;
    if (!dir) return false;
    let committed = false;
    try {
      this.indexWriter(() => {
        writeOwnerOnlyFileAtomic(
          dir,
          "index.json",
          JSON.stringify(index, null, 2)
        );
        committed = true;
      });
      return committed;
    } catch {
      // best-effort — a failed index write never breaks ingestion
      return false;
    }
  }
}

/** Fingerprints are hex by construction; strip anything else as defense-in-depth against traversal. */
function safeName(fingerprint: string): string {
  const clean = fingerprint.replace(/[^a-z0-9]/gi, "");
  return clean.length > 0 ? clean : "unknown";
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

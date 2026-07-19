import fs from "node:fs";
import path from "node:path";
import { fingerprintReport } from "./fingerprint";

/**
 * Fingerprints uploaded client error reports and writes them to disk, categorized. Each unique
 * fingerprint (Sentry-style issue) is an append-only `categories/<fingerprint>.jsonl` file; a single
 * `index.json` rollup carries per-fingerprint counts + first/last-seen for a quick overview. The
 * index is rewritten atomically (tmp + rename, like RcsMediaCache); the per-issue files stay
 * append-only. Every filesystem call is guarded — a disk error must never throw into the request
 * handler (the same contract as the server's on-disk log sink).
 *
 * Everything written here is ALREADY redacted client-side before upload, so no secrets land on disk.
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
}

interface IndexFile {
    updatedAt: number;
    total: number;
    categories: Record<string, IndexEntry>;
}

/** Rotate a per-fingerprint file once it passes this size (keep the newest half). */
const MAX_BYTES_PER_FILE = 1024 * 1024;
/** Bound index growth — evict the least-recently-seen fingerprints past this many. */
const MAX_CATEGORIES = 2000;

export class ErrorReportStore {
    private readonly dir: string;
    private readonly categoriesDir: string;
    private readonly indexFile: string;
    private readonly now: () => number;

    constructor(dir: string, opts?: { now?: () => number }) {
        this.dir = dir;
        this.categoriesDir = path.join(dir, "categories");
        this.indexFile = path.join(dir, "index.json");
        this.now = opts?.now ?? Date.now;
    }

    /**
     * Fingerprint + persist a batch. Returns how many were written. Best-effort: a disk error yields
     * a lower count (or 0) rather than throwing.
     */
    ingest(reports: IngestReport[], ctx: ClientContext = {}): number {
        if (reports.length === 0) return 0;
        try {
            fs.mkdirSync(this.categoriesDir, { recursive: true });
        } catch {
            return 0; // can't create the dir → nothing to do (guarded, never throws)
        }
        const index = this.readIndex();
        const receivedAt = this.now();
        let written = 0;
        for (const r of reports) {
            try {
                const fp = fingerprintReport(r);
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
                    client: ctx
                });
                this.appendLine(fp.fingerprint, line);
                this.bump(index, fp.fingerprint, fp.title, fp.topFrame, r, receivedAt);
                written += 1;
            } catch {
                // skip a single malformed report; keep ingesting the rest
            }
        }
        index.total += written;
        index.updatedAt = receivedAt;
        this.pruneIndex(index);
        this.writeIndexAtomic(index);
        return written;
    }

    private appendLine(fingerprint: string, line: string): void {
        const file = path.join(this.categoriesDir, `${safeName(fingerprint)}.jsonl`);
        try {
            const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
            if (size > MAX_BYTES_PER_FILE) {
                // Trim to the newest half so a hot error can't grow the file unbounded.
                const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
                const kept = lines.slice(-Math.floor(lines.length / 2));
                fs.writeFileSync(file, kept.length ? `${kept.join("\n")}\n` : "");
            }
        } catch {
            // trim failure is harmless — the append below still records the report
        }
        fs.appendFileSync(file, `${line}\n`);
    }

    private bump(
        index: IndexFile,
        fingerprint: string,
        title: string,
        frame: string,
        r: IngestReport,
        receivedAt: number
    ): void {
        const ts = Number.isFinite(r.timestamp) ? r.timestamp : receivedAt;
        const e = index.categories[fingerprint];
        if (e) {
            e.count += 1;
            e.lastSeen = Math.max(e.lastSeen, ts);
            e.firstSeen = Math.min(e.firstSeen, ts);
        } else {
            index.categories[fingerprint] = {
                count: 1,
                firstSeen: ts,
                lastSeen: ts,
                level: r.level,
                title,
                topFrame: frame,
                tag: r.tag
            };
        }
    }

    private readIndex(): IndexFile {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.indexFile, "utf8")) as unknown;
            if (parsed && typeof parsed === "object" && "categories" in parsed) {
                return parsed as IndexFile;
            }
        } catch {
            // missing / corrupt → start fresh
        }
        return { updatedAt: 0, total: 0, categories: {} };
    }

    private pruneIndex(index: IndexFile): void {
        const keys = Object.keys(index.categories);
        if (keys.length <= MAX_CATEGORIES) return;
        const byOldest = keys.sort(
            (a, b) => index.categories[a]!.lastSeen - index.categories[b]!.lastSeen
        );
        for (const k of byOldest.slice(0, keys.length - MAX_CATEGORIES)) delete index.categories[k];
    }

    private writeIndexAtomic(index: IndexFile): void {
        try {
            const tmp = `${this.indexFile}.${process.pid}.${this.now()}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(index, null, 2));
            fs.renameSync(tmp, this.indexFile);
        } catch {
            // best-effort — a failed index write never breaks ingestion
        }
    }
}

/** Fingerprints are hex by construction; strip anything else as defense-in-depth against traversal. */
function safeName(fingerprint: string): string {
    const clean = fingerprint.replace(/[^a-z0-9]/gi, "");
    return clean.length > 0 ? clean : "unknown";
}

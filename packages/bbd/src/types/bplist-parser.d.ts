// bplist-parser 0.5.0 ships its own types, whose results default to `any`. TypeScript uses this
// declaration instead, which keeps every result `unknown`, so each caller must check what it reads.
// Integers beyond ±2^53 come back as `bigint`.
declare module "bplist-parser" {
    export function parseBuffer<T = unknown>(buffer: Buffer): T[];
}

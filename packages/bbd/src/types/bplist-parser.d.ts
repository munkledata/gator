// bplist-parser ships no types. Minimal ambient declaration for the bits we use.
declare module "bplist-parser" {
    export function parseBuffer<T = unknown>(buffer: Buffer): T[];
    export function parseFile<T = unknown>(file: string): Promise<T[]>;
}

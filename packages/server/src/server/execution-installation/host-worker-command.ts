import { createHash } from "node:crypto";
import { totalmem } from "node:os";

const MIB = 1024 * 1024;
const MAX_WORKER_HEAP_MB = 12288;

/**
 * SHA-256 digests of the only two commands the production supervisor starts a Host worker with:
 * bare, or with the one heap limit it computes for this computer (a quarter of the available
 * memory, capped at 12 GiB; see scripts/worker-heap-limit.ts). Both name the exact entry.
 */
export function hostWorkerArgumentDigests(node: string, entry: string): string[] {
  const memory = Math.min(totalmem(), process.constrainedMemory?.() || Infinity);
  const heapMb = Math.min(MAX_WORKER_HEAP_MB, Math.floor(memory / 4 / MIB));
  return [
    [node, entry],
    [node, `--max-old-space-size=${heapMb}`, entry],
  ].map((args) => createHash("sha256").update(JSON.stringify(args)).digest("hex"));
}

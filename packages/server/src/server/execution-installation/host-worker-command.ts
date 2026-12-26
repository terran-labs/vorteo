import { createHash } from "node:crypto";
import { totalmem } from "node:os";

const MIB = 1024 * 1024;
const MAX_WORKER_HEAP_MB = 12288;

function argumentsDigest(...args: string[]): string {
  return createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

/**
 * SHA-256 digests of the only two commands the production supervisor starts a Host worker with:
 * bare, or with the one heap limit it computes for this computer (a quarter of the available
 * memory, capped at 12 GiB; see scripts/worker-heap-limit.ts). Both name the exact entry.
 */
export function hostWorkerArgumentDigests(node: string, entry: string): string[] {
  const memory = Math.min(totalmem(), process.constrainedMemory?.() || Infinity);
  const heapMb = Math.min(MAX_WORKER_HEAP_MB, Math.floor(memory / 4 / MIB));
  return [
    argumentsDigest(node, entry),
    argumentsDigest(node, `--max-old-space-size=${heapMb}`, entry),
  ];
}

/**
 * Whether a digest saved in an earlier record names a Host worker command. The limit was computed
 * then, possibly by another release or on another computer, so any limit up to the cap counts.
 */
export function isRecordedHostWorkerDigest(digest: string, node: string, entry: string): boolean {
  if (digest === argumentsDigest(node, entry)) return true;
  for (let heapMb = 1; heapMb <= MAX_WORKER_HEAP_MB; heapMb += 1)
    if (digest === argumentsDigest(node, `--max-old-space-size=${heapMb}`, entry)) return true;
  return false;
}

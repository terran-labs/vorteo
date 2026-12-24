import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function defaultLiveCheckout() {
  const own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  if (path.basename(own) === "source" && path.basename(path.dirname(own)) === "live") return own;
  return (
    process.env.VORTEO_LIVE_CHECKOUT ?? path.join(os.homedir(), "vorteo", "host", "live", "source")
  );
}

/**
 * This machine's private commit rules, kept beside the live checkout because the rules themselves
 * name what must stay out of Git. Null when the machine has none. See docs/publication-hygiene.md.
 */
export function readCommitCheck(liveRoot = path.dirname(defaultLiveCheckout())) {
  const file = path.join(liveRoot, "commit-check.json");
  if (!existsSync(file)) return null;
  try {
    const {
      authorEmail,
      privatePatterns,
      exactPatterns = [],
    } = JSON.parse(readFileSync(file, "utf8"));
    if (!/^[^\s<>@]+@[^\s<>@]+$/.test(authorEmail)) throw new Error("authorEmail");
    if (!Array.isArray(privatePatterns) || privatePatterns.length === 0)
      throw new Error("privatePatterns");
    if (!Array.isArray(exactPatterns)) throw new Error("exactPatterns");
    const compile = (flags) => (pattern) => {
      if (typeof pattern !== "string" || !pattern.trim()) throw new Error("pattern");
      return new RegExp(pattern, flags);
    };
    return {
      authorEmail,
      privatePatterns: [...privatePatterns.map(compile("i")), ...exactPatterns.map(compile(""))],
    };
  } catch {
    // A parse error can quote the private text.
    throw new Error("commit-check.json beside the live checkout is not valid.");
  }
}

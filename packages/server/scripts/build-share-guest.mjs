// Bundles the guest's reading page for the share gateway: one script and one style
// sheet, with no dependency at run time. The gateway reads both once at start and
// serves them as fixed bytes (src/server/sharing/gateway/gateway-process.ts).
//
// Usage: node scripts/build-share-guest.mjs [--outdir <dir>]
// Default output: dist/server/share-guest/

import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceDir = path.join(packageRoot, "src/server/sharing/gateway/guest");

export const SHARE_GUEST_SCRIPT = "guest.js";
export const SHARE_GUEST_STYLE = "guest.css";

export async function buildShareGuest({ outDir }) {
  await mkdir(outDir, { recursive: true });
  await build({
    entryPoints: [path.join(sourceDir, "guest-client.ts")],
    bundle: true,
    // A classic script: the page's policy names this one file and nothing else loads.
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    outfile: path.join(outDir, SHARE_GUEST_SCRIPT),
    logLevel: "warning",
  });
  await copyFile(path.join(sourceDir, SHARE_GUEST_STYLE), path.join(outDir, SHARE_GUEST_STYLE));
}

function readOutDir(argv) {
  const index = argv.indexOf("--outdir");
  if (index === -1) return path.join(packageRoot, "dist/server/share-guest");
  const value = argv[index + 1];
  if (!value) throw new Error("--outdir requires a directory");
  return path.resolve(value);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await buildShareGuest({ outDir: readOutDir(process.argv.slice(2)) });
}

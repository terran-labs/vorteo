import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallationType } from "@getpaseo/protocol/installation-type";
import { z } from "zod";

/** The installer and Lab updates write this at the release root; only a Lab build has `lab`. */
const RELEASE_MARKER = ".installer-release.json";
const LabMarkerSchema = z.object({ lab: z.object({}) });
/** From the built module's folder, `packages/server/dist/server/server`, up to the release root. */
const MAX_LEVELS = 6;

/**
 * Whether the running release was built as a Lab, from its own marker. Anything else, including a
 * source checkout without a marker and a marker that cannot be read, counts as Stable.
 */
export async function detectReleaseInstallationType(
  moduleUrl: string = import.meta.url,
): Promise<InstallationType> {
  const marker = await readReleaseMarker(moduleUrl);
  return LabMarkerSchema.safeParse(marker).success ? "lab" : "stable";
}

/** The nearest release marker above the module, or null when there is none or it is unreadable. */
async function readReleaseMarker(moduleUrl: string): Promise<unknown> {
  try {
    let directory = path.dirname(await realpath(fileURLToPath(moduleUrl)));
    for (let level = 0; level < MAX_LEVELS; level += 1) {
      const text = await readFile(path.join(directory, RELEASE_MARKER), "utf8").catch(
        ignoreMissing,
      );
      if (text !== null) return JSON.parse(text);
      directory = path.dirname(directory);
    }
  } catch {
    // The daemon must start whatever this file holds; Stable keeps the full checks.
  }
  return null;
}

function ignoreMissing(error: unknown): null {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
  throw error;
}

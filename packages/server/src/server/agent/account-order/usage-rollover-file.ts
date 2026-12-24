import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  UNSET_USAGE_ROLLOVER,
  UsageRolloverSchema,
  type UsageRollover,
} from "@getpaseo/protocol/installation-settings";
import { writePrivateFileAtomicSync } from "../../private-files.js";

/**
 * COMPAT(usageRollover): added 2026-12-19. The daemon's "When a thread runs out of usage" choice
 * lives beside config.json, never inside it: a daemon from before the setting validates
 * config.json strictly and would refuse to start with an unknown key. It never reads this file,
 * so a rollback needs no preparation. (The same pattern as paid-usage.json, paid-usage-file.ts.)
 *
 * KNOWN-LIMITATION(usage-rollover-per-daemon): the choice is saved on each daemon, by the owner's
 * app, and the installation coordinator neither stores nor shares it, so an installation with
 * several daemons sets it on each; accepted because the coordinator's shared settings need a
 * paired file and reader opt-in of their own for every new key, and the default (next model on,
 * gateways never) is the owner's choice on every daemon meanwhile; to close: add the key to the
 * shared installation settings and project it, as "When a plan runs out" is.
 */
export const USAGE_ROLLOVER_FILE = "usage-rollover.json";

/** What an unreadable file means: nothing moves beyond the next account, and never onto a gateway. */
const UNREADABLE: UsageRollover = {
  nextModel: false,
  gateways: "never",
  extraUsageMustBeOff: true,
};

/**
 * The stored choice. Missing (a fresh install, an upgrade): the default. Unreadable (damaged, or
 * written by a later version): the cautious reading, until the owner saves a choice again.
 */
export async function readUsageRolloverFile(
  paseoHome: string,
  warn?: (message: string) => void,
): Promise<UsageRollover> {
  const file = path.join(paseoHome, USAGE_ROLLOVER_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return structuredClone(UNSET_USAGE_ROLLOVER);
    return unreadable(file, error, warn);
  }
  try {
    const parsed = UsageRolloverSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : unreadable(file, parsed.error, warn);
  } catch (error) {
    return unreadable(file, error, warn);
  }
}

function unreadable(
  file: string,
  error: unknown,
  warn: ((message: string) => void) | undefined,
): UsageRollover {
  const cause = error instanceof Error ? error.name : "invalid";
  (warn ?? ((message: string) => process.stderr.write(`${message}\n`)))(
    `${file} could not be read (${cause}). Until the owner saves "When a thread runs out of usage" again, a stopped thread keeps its model, never moves onto a gateway, and moves only onto an account whose reading says extra usage is off.`,
  );
  return { ...UNREADABLE };
}

/** Written synchronously inside the config store's write, before the live config changes. */
export function writeUsageRolloverFile(paseoHome: string, rollover: UsageRollover): void {
  const valid = UsageRolloverSchema.parse(rollover);
  writePrivateFileAtomicSync(
    path.join(paseoHome, USAGE_ROLLOVER_FILE),
    `${JSON.stringify(
      {
        nextModel: valid.nextModel,
        gateways: valid.gateways,
        extraUsageMustBeOff: valid.extraUsageMustBeOff === true,
      },
      null,
      2,
    )}\n`,
  );
}

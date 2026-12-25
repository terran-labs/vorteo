import { realpath, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { worktreeAdminDir } from "../../utils/worktree.js";

/**
 * In Git's folder for a worktree. Its time says when the Host last saw a terminal in the worktree,
 * which the Host itself forgets once the terminal is closed.
 */
export const TERMINAL_USE_FILE = "vorteo-terminal-used";

/** Notes that a terminal is or was in this folder now. Does nothing outside a worktree. */
export async function noteTerminalUse(folder: string, now: number): Promise<void> {
  let current = await realpath(folder).catch(() => folder);
  for (;;) {
    const adminDir = await worktreeAdminDir(current);
    if (adminDir) {
      const file = join(adminDir, TERMINAL_USE_FILE);
      await writeFile(file, "");
      await utimes(file, now / 1000, now / 1000);
      return;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

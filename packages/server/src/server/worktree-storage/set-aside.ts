import { lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { runGitCommand } from "../../utils/run-git-command.js";
import {
  forgetMissingWorktreeEntry,
  lockVorteoWorktree,
  pathExists,
  removeDirectoryWithRetries,
  worktreeAdminDir,
} from "../../utils/worktree.js";
import { writeFileAtomic, writeJsonFileAtomic } from "../atomic-file.js";

// Deletes a worktree so that a refusal or a crash at any moment loses nothing. The folder first
// moves aside, where nobody finds it by its usual path, for a last check; a refusal moves it back.
// Vorteo's lock stays on until the folder is gone, so no prune forgets the worktree meanwhile. The
// Host notes the one removal under way in a file of its own, and finishes or undoes it after a
// crash. The branch always stays.

const ASIDE_SUFFIX = ".vorteo-removing";
/** Deleting an install of 100,000 files takes minutes on a busy disk. */
const DELETE_TIMEOUT_MS = 15 * 60_000;

const RemovalSchema = z.object({
  /** A checkout of the repository that stays. */
  repository: z.string(),
  path: z.string(),
  aside: z.string(),
  /** The file in which Git keeps the worktree's place, and what it said at first. */
  linkFile: z.string(),
  link: z.string(),
  asideSince: z.number(),
  /** The last check passed. Part of the folder may be gone already. */
  decided: z.boolean(),
});

export type Removal = z.infer<typeof RemovalSchema>;

export interface Removals {
  /** Moves a worktree aside for its last check. End with `putBack` or `finish`. */
  setAside(repository: string, path: string): Promise<Removal>;
  putBack(removal: Removal): Promise<void>;
  /** Deletes the folder and Git's entry for it. */
  finish(removal: Removal): Promise<void>;
  /** Finishes or undoes a removal that was cut off. Fails while its note cannot be read. */
  recover(): Promise<void>;
}

export function openRemovals(paseoHome: string, logger: Pick<Logger, "info" | "warn">): Removals {
  const note = join(paseoHome, "worktree-removal.json");

  async function setAside(repository: string, path: string): Promise<Removal> {
    const adminDir = await worktreeAdminDir(path);
    if (!adminDir) throw new Error("Git's folder for this worktree was not found");
    const aside = path + ASIDE_SUFFIX;
    if (await pathExists(aside)) throw new Error(`${aside} is in the way`);
    await lockVorteoWorktree(repository, path);
    const linkFile = join(adminDir, "gitdir");
    const removal: Removal = {
      repository,
      path,
      aside,
      linkFile,
      link: await readFile(linkFile, "utf8"),
      asideSince: Date.now(),
      decided: false,
    };
    await writeJsonFileAtomic(note, removal);
    try {
      await rename(path, aside);
      await writeFileAtomic(linkFile, linkAside(removal));
    } catch (error) {
      await putBack(removal);
      throw error;
    }
    return removal;
  }

  async function putBack(removal: Removal): Promise<void> {
    const { path, aside, linkFile, link } = removal;
    const moved = await pathExists(aside);
    const taken = moved && (await pathExists(path));
    if (moved && !taken) await rename(aside, path);
    // Also when nothing moved now: a crash may have come between the move back and this.
    if (await pathExists(linkFile))
      await writeFileAtomic(linkFile, taken ? linkAside(removal) : link);
    if (taken)
      logger.warn({ path, aside }, "A worktree stays set aside, because its folder is taken");
    await rm(note, { force: true });
  }

  async function finish(removal: Removal): Promise<void> {
    await writeJsonFileAtomic(note, { ...removal, decided: true });
    await deleteAside(removal);
  }

  async function deleteAside({ repository, aside }: Removal): Promise<void> {
    // Twice, because it is locked. Deleting directly and dropping Git's entry afterwards finishes
    // what Git refuses once part of the folder is gone.
    await runGitCommand(["worktree", "remove", "--force", "--force", aside], {
      cwd: repository,
      timeout: DELETE_TIMEOUT_MS,
    }).catch(() => undefined);
    await removeDirectoryWithRetries(aside);
    await forgetMissingWorktreeEntry(repository, aside, { includeLocked: true });
    await rm(note, { force: true });
  }

  async function recover(): Promise<void> {
    const removal = await readNote(note);
    if (!removal) return;
    const { path, aside } = removal;
    if (!removal.decided) {
      await putBack(removal);
      logger.info({ path }, "Undid the removal of a worktree that was cut off");
    } else if ((await pathExists(aside)) && (await hasChangedSince(aside, removal.asideSince))) {
      await rm(note, { force: true });
      logger.warn({ path, aside }, "Kept what is left of a worktree, because files in it changed");
    } else {
      await deleteAside(removal);
      logger.info({ path }, "Finished the removal of a worktree that was cut off");
    }
  }

  return { setAside, putBack, finish, recover };
}

async function readNote(note: string): Promise<Removal | null> {
  const text = await readFile(note, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return text === null ? null : RemovalSchema.parse(JSON.parse(text));
}

/** Git's note of the place, with only the folder's own name replaced. */
function linkAside({ link, aside }: Removal): string {
  return `${join(dirname(dirname(link.trim())), basename(aside), ".git")}\n`;
}

/** Whether a file below this folder was made or changed after a moment. Deleting others is not. */
async function hasChangedSince(folder: string, moment: number): Promise<boolean> {
  const pending = [folder];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if ((await lstat(path)).ctimeMs > moment) return true;
    }
  }
  return false;
}

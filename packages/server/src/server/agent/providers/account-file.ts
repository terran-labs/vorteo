import { constants, promises as fs } from "node:fs";

/** A hand-written account file is a few kilobytes; a larger one is not read. */
export const ACCOUNT_FILE_MAX_BYTES = 1024 * 1024;

/**
 * The text of a settings file in an account's own home, which the daemon reads only to tell
 * which service the account talks to. "missing" when there is none; null when it is not a
 * regular file of bounded size, so that it cannot stall the daemon or fill its memory.
 */
export async function readAccountFile(file: string): Promise<string | "missing" | null> {
  let handle: fs.FileHandle;
  try {
    // Opened without blocking and judged by the handle: a pipe put in the file's place neither
    // holds the open nor is read. A link is followed, as the provider follows it.
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(stats.size, ACCOUNT_FILE_MAX_BYTES) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    // A full buffer means the file is over the bound, or grew while it was read.
    return length === buffer.length ? null : buffer.toString("utf8", 0, length);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

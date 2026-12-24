import type { TidyUndo } from "@/folders-view/model/tidy";
import { undoTidy, type TidyRunPorts } from "./tidy-run";

export interface UndoLastTidyPorts extends Pick<
  TidyRunPorts,
  | "effects"
  | "waitForAnswer"
  | "isStored"
  | "currentTitle"
  | "takesPlace"
  | "readState"
  | "newEditId"
  | "whenSetupSettled"
  | "dropUndo"
  | "runs"
> {
  /** The record the last tidy kept, if any. */
  readKept: () => TidyUndo | null;
}

/**
 * Settings' "Undo last tidy", by the runner's own Undo rule: once nothing else is settling and no
 * set-up holds edits, it puts the kept record back, waits for the Host's answer, and drops the
 * record only while it is still this one, every folder is stored again and every name is back. A
 * refused or partial restore, or a name a daemon would not take, keeps the record, so the owner can
 * try again: folders already back are left as they are, and only what is missing is redone.
 */
export async function undoLastTidy(
  ports: UndoLastTidyPorts,
): Promise<"done" | "nothing" | "failed"> {
  const record = ports.readKept();
  if (record === null || ports.runs.active() > 0) return "nothing";
  ports.runs.begin();
  try {
    await ports.whenSetupSettled();
    const answer = ports.waitForAnswer();
    let undone: Awaited<ReturnType<typeof undoTidy>>;
    try {
      undone = await undoTidy({
        state: ports.readState(),
        undo: record,
        currentTitle: ports.currentTitle,
        takesPlace: ports.takesPlace,
        editId: ports.newEditId(),
        effects: ports.effects,
      });
    } catch (error) {
      answer.stop();
      console.error("[FolderSidebar] undo of the last tidy failed", error);
      return "failed";
    }
    const namesBack = undone.titleFailures.length === 0;
    if (undone.restored === 0) {
      answer.stop();
      if (!namesBack) return "failed";
      ports.dropUndo(record.at);
      return "done";
    }
    const answered = await answer.acknowledged;
    if (!answered || !record.folders.every(({ folder }) => ports.isStored(folder.id))) {
      return "failed";
    }
    if (!namesBack) return "failed";
    ports.dropUndo(record.at);
    return "done";
  } finally {
    ports.runs.end();
  }
}

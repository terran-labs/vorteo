import { planTidyUndo, type TidyPlan, type TidyUndo } from "@/folders-view/model/tidy";
import {
  treeThreadEntry,
  type ThreadRef,
  type TreePatch,
  type TreeState,
} from "@/folders-view/model/tree-wire";

export const TIDY_UNDO_MS = 30_000;

export interface TidyEffects {
  commit: (patch: TreePatch) => void;
  /** Rejects when the thread's daemon is not online or refuses the title. */
  setTitle: (thread: ThreadRef, title: string) => Promise<void>;
}

/** What the sidebar queue reports once the committed patches are sent. */
export interface TidyAnswer {
  /** Resolves once the Host has answered the committed patches. */
  answered: Promise<void>;
  /** Whether a folder is still stored after the answer, as it is when the Host kept it. */
  isStored: (folderId: string) => boolean;
  /** False once the owner has undone the tidy; no title is written after that. */
  stillWanted: () => boolean;
  /** The thread's title now, so a title the owner changed meanwhile is never overwritten. */
  currentTitle: (thread: ThreadRef) => string | null;
}

export interface TidyOutcome {
  folded: number;
  kept: number;
  titleFailures: ThreadRef[];
  /** The record Undo puts back: the folds the Host took. */
  undo: TidyUndo;
}

/** Commits each patch in turn, one commit each, so the sidebar queue keeps their order. */
export function commitTidyPatches(
  patches: readonly TreePatch[],
  commit: TidyEffects["commit"],
): void {
  for (const patch of patches) commit(patch);
}

async function writeTitles(
  titles: TidyPlan["titles"],
  setTitle: TidyEffects["setTitle"],
  stillWanted: () => boolean,
): Promise<ThreadRef[]> {
  const failures: ThreadRef[] = [];
  for (const { thread, title } of titles) {
    if (!stillWanted()) break;
    try {
      await setTitle(thread, title);
    } catch {
      failures.push(thread);
    }
  }
  return failures;
}

/**
 * After the Host has answered a tidy: a fold it refused leaves its folder stored. Those folders
 * are counted as kept and leave the undo record, because nothing of theirs changed.
 */
export function settleTidyUndo(
  undo: TidyUndo,
  stillStored: (folderId: string) => boolean,
): { kept: number; undo: TidyUndo } {
  const folders = undo.folders.filter(({ folder }) => !stillStored(folder.id));
  return { kept: undo.folders.length - folders.length, undo: { at: undo.at, folders } };
}

/** The titles of the threads whose folders the Host folded. A kept fold renames nothing. */
export function titlesForTakenFolds(
  titles: TidyPlan["titles"],
  taken: TidyUndo,
): TidyPlan["titles"] {
  const threads = new Set(
    taken.folders.map(({ thread }) => treeThreadEntry(thread.serverId, thread.threadId)),
  );
  return titles.filter(({ thread }) =>
    threads.has(treeThreadEntry(thread.serverId, thread.threadId)),
  );
}

/** The titles whose thread still has the title it had when the tidy was planned. */
function titlesStillAsPlanned(
  titles: TidyPlan["titles"],
  undo: TidyUndo,
  currentTitle: (thread: ThreadRef) => string | null,
): TidyPlan["titles"] {
  const previous = new Map(
    undo.folders.flatMap(({ thread, title }) =>
      title === null ? [] : [[treeThreadEntry(thread.serverId, thread.threadId), title.previous]],
    ),
  );
  return titles.filter(({ thread }) => {
    const entry = treeThreadEntry(thread.serverId, thread.threadId);
    return !previous.has(entry) || previous.get(entry) === currentTitle(thread);
  });
}

/** Waits for the Host's answer to the committed patches, then names only the folds it took. */
export async function finishTidy(
  plan: TidyPlan,
  answer: TidyAnswer,
  setTitle: TidyEffects["setTitle"],
): Promise<TidyOutcome> {
  if (plan.patches.length > 0) await answer.answered;
  const settled = settleTidyUndo(plan.undo, answer.isStored);
  const titles = titlesStillAsPlanned(
    titlesForTakenFolds(plan.titles, settled.undo),
    plan.undo,
    answer.currentTitle,
  );
  const titleFailures = await writeTitles(titles, setTitle, answer.stillWanted);
  return {
    folded: settled.undo.folders.length,
    kept: settled.kept,
    titleFailures,
    undo: settled.undo,
  };
}

/** Folds first, then, once the Host has answered, writes the titles of the folds it took. */
export function applyTidy(
  plan: TidyPlan,
  effects: TidyEffects,
  answer: TidyAnswer,
): Promise<TidyOutcome> {
  commitTidyPatches(plan.patches, effects.commit);
  return finishTidy(plan, answer, effects.setTitle);
}

/** Puts the folders back and the titles the model says may return. */
export async function undoTidy(input: {
  state: TreeState;
  undo: TidyUndo;
  currentTitle: (thread: ThreadRef) => string | null;
  takesPlace: (thread: ThreadRef) => boolean;
  editId: string;
  effects: TidyEffects;
}): Promise<{ restored: number; titleFailures: ThreadRef[] }> {
  const { patches, titles } = planTidyUndo({
    state: input.state,
    undo: input.undo,
    currentTitle: input.currentTitle,
    takesPlace: input.takesPlace,
    editId: input.editId,
  });
  commitTidyPatches(patches, input.effects.commit);
  const titleFailures = await writeTitles(titles, input.effects.setTitle, () => true);
  return { restored: patches[0]?.restoreFolders?.length ?? 0, titleFailures };
}

/** What a tidy run tells the owner, beside its own toast. */
export type TidyMessage =
  | { kind: "save-failed" }
  | { kind: "undo-failed" }
  | { kind: "names-failed" }
  | { kind: "report"; kept: number; namesFailed: boolean };

/** The tidy's own toast, with its one Undo. */
export interface TidyToast {
  dismiss: () => void;
  /** Whether this toast is still on screen; another toast may have replaced it. */
  isShown: () => boolean;
  /** Shows the Host's answer inside the toast. */
  report: (kept: number, namesFailed: boolean) => void;
}

export interface TidyRunPorts {
  effects: TidyEffects;
  /** Starts waiting for the Host's answer; call it before committing. */
  waitForAnswer: () => { acknowledged: Promise<boolean>; stop: () => void };
  isStored: (folderId: string) => boolean;
  currentTitle: (thread: ThreadRef) => string | null;
  /** Whether the thread is shown now and not pinned (`planTidyUndo`). */
  takesPlace: (thread: ThreadRef) => boolean;
  readState: () => TreeState;
  newEditId: () => string;
  /** Resolves once no set-up holds the sidebar's edits. */
  whenSetupSettled: () => Promise<void>;
  /** Keeps the record a later "Undo last tidy" uses; an empty record keeps nothing. */
  keepUndo: (undo: TidyUndo) => void;
  /** Drops the kept record, but only while it is still the one made at `at`. */
  dropUndo: (at: string) => void;
  showDone: (at: string, onUndo: () => void) => TidyToast;
  notify: (message: TidyMessage) => void;
  /** The tidies and Undos settling now, shared by every runner, so no other tidy starts meanwhile. */
  runs: TidyRuns;
}

/** One count for the whole app: two lists, or a runner made again, still share it. */
export interface TidyRuns {
  active: () => number;
  begin: () => void;
  end: () => void;
}

export interface TidyRunner {
  /** "busy" when another tidy or Undo has not settled yet; nothing is sent then. */
  run: (plan: TidyPlan) => Promise<"done" | "busy">;
}

/**
 * One tidy at a time, with its Undo. Titles wait for the Host's answer and are written only for
 * the folds it took and only where the owner has not renamed the thread meanwhile. An Undo waits
 * for that answer and any title write on its way, then for a set-up to finish, and puts back the
 * titles this run wrote. The kept record is dropped only once the Host has answered the restore.
 */
export function createTidyRunner(ports: TidyRunPorts): TidyRunner {
  const { begin, end } = ports.runs;

  async function settleAnswer(
    plan: TidyPlan,
    answer: ReturnType<TidyRunPorts["waitForAnswer"]>,
    progress: { undone: boolean; written: Map<string, string> },
  ): Promise<TidyOutcome | null> {
    if (plan.patches.length > 0 && !(await answer.acknowledged)) return null;
    async function setTitle(thread: ThreadRef, title: string): Promise<void> {
      await ports.effects.setTitle(thread, title);
      progress.written.set(treeThreadEntry(thread.serverId, thread.threadId), title);
    }
    return finishTidy(
      plan,
      {
        answered: Promise.resolve(),
        isStored: ports.isStored,
        stillWanted: () => !progress.undone,
        currentTitle: ports.currentTitle,
      },
      setTitle,
    );
  }

  async function undo(
    plan: TidyPlan,
    settling: Promise<TidyOutcome | null>,
    written: ReadonlyMap<string, string>,
  ): Promise<void> {
    begin();
    try {
      const outcome = await settling;
      const record = outcome?.undo ?? plan.undo;
      await ports.whenSetupSettled();
      // A title this run wrote may not have reached the thread list yet; it is the tidied one.
      function titleAfterTidy(thread: ThreadRef): string | null {
        const shown = ports.currentTitle(thread);
        const wrote = written.get(treeThreadEntry(thread.serverId, thread.threadId));
        const previous = record.folders.find(
          (entry) =>
            entry.thread.serverId === thread.serverId && entry.thread.threadId === thread.threadId,
        )?.title?.previous;
        return wrote !== undefined && shown === previous ? wrote : shown;
      }
      const answer = ports.waitForAnswer();
      let undone: Awaited<ReturnType<typeof undoTidy>>;
      try {
        undone = await undoTidy({
          state: ports.readState(),
          undo: record,
          currentTitle: titleAfterTidy,
          takesPlace: ports.takesPlace,
          editId: ports.newEditId(),
          effects: ports.effects,
        });
      } catch {
        answer.stop();
        ports.notify({ kind: "undo-failed" });
        return;
      }
      // A name a daemon would not take keeps the record, so "Undo last tidy" can finish it.
      const namesBack = undone.titleFailures.length === 0;
      if (!namesBack) ports.notify({ kind: "names-failed" });
      if (undone.restored === 0) {
        answer.stop();
        if (namesBack) ports.dropUndo(record.at);
        return;
      }
      const restored = await answer.acknowledged;
      const allStored = record.folders.every(({ folder }) => ports.isStored(folder.id));
      if (restored && allStored && namesBack) ports.dropUndo(record.at);
    } finally {
      end();
    }
  }

  async function run(plan: TidyPlan): Promise<"done" | "busy"> {
    if (ports.runs.active() > 0) return "busy";
    begin();
    try {
      const answer = ports.waitForAnswer();
      try {
        commitTidyPatches(plan.patches, ports.effects.commit);
      } catch {
        answer.stop();
        ports.notify({ kind: "save-failed" });
        return "done";
      }
      if (plan.patches.length === 0) answer.stop();
      if (plan.undo.folders.length === 0 && plan.titles.length === 0) {
        answer.stop();
        return "done";
      }
      ports.keepUndo(plan.undo);
      const state = { undone: false, written: new Map<string, string>() };
      let settling: Promise<TidyOutcome | null> = Promise.resolve(null);
      let undoing: Promise<void> | null = null;
      const toast = ports.showDone(plan.undo.at, () => {
        if (undoing !== null) return;
        state.undone = true;
        toast.dismiss();
        undoing = undo(plan, settling, state.written);
      });
      settling = settleAnswer(plan, answer, state);
      const outcome = await settling;
      if (state.undone || outcome === null) return "done";
      ports.keepUndo(outcome.undo);
      const namesFailed = outcome.titleFailures.length > 0;
      if (outcome.folded === 0) {
        // Nothing was folded, so nothing can be undone: the Undo toast goes.
        toast.dismiss();
        ports.notify({ kind: "report", kept: outcome.kept, namesFailed });
        return "done";
      }
      if (outcome.kept === 0 && !namesFailed) return "done";
      if (toast.isShown()) toast.report(outcome.kept, namesFailed);
      else ports.notify({ kind: "report", kept: outcome.kept, namesFailed });
      return "done";
    } finally {
      end();
    }
  }

  return { run };
}

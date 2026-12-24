import {
  QUESTION_ANSWER_MAX_ATTACHMENTS,
  questionFingerprint,
  type AgentQuestion,
} from "@getpaseo/protocol/agent-questions";
import { useCallback, useId, useRef } from "react";
import { create } from "zustand";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { deleteAttachments } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { hostQuestionLists } from "./held-answers";

const EMPTY_ATTACHMENTS: AttachmentMetadata[] = [];
const draftRetainers = new Map<string, () => void>();

function retainDraftAttachment(draftKey: string, attachmentId: string): void {
  const key = `${draftKey}:${attachmentId}`;
  if (draftRetainers.has(key)) return;
  draftRetainers.set(key, retainAttachmentForGarbageCollection(attachmentId));
}

function releaseDraftAttachment(draftKey: string, attachmentId: string): void {
  const key = `${draftKey}:${attachmentId}`;
  const release = draftRetainers.get(key);
  if (!release) return;
  draftRetainers.delete(key);
  release();
}

function disposeDraftAttachments(
  draftKey: string,
  attachments: readonly AttachmentMetadata[] | undefined,
): void {
  if (!attachments?.length) return;
  for (const attachment of attachments) {
    releaseDraftAttachment(draftKey, attachment.id);
  }
  void deleteAttachments(attachments);
}

/**
 * Unsent answers, shared by every card that shows the same question. The left sidebar and the
 * thread's own card show one question twice; typing, notes, Other answers and selections in
 * either appear in the other. Drafts live in memory, keyed by `questionDraftKey` (host, asking
 * thread, time, id and version), so questions from different threads and hosts never collide.
 */

/**
 * The one open answer box: a note on one option, the Other answer, or the note on a tick-box
 * selection. Each box sits with what it belongs to, so the owner never has to guess.
 */
export type DraftComposer =
  | { kind: "note"; optionId: string }
  | { kind: "other" }
  | { kind: "selection" }
  | null;

export function sameComposer(left: DraftComposer, right: DraftComposer): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind === "note" && right.kind === "note") return left.optionId === right.optionId;
  return left.kind === right.kind;
}

interface TextField {
  value: string;
  /** Which card wrote it last; `*` means everyone must take it, as after Reset. */
  writer: string;
  version: number;
}

export interface QuestionDraft {
  /** Free-text answer, tied to the recommendation it started from. */
  text?: TextField & { basis: string };
  selected?: string[];
  composer?: DraftComposer;
  composerText?: TextField;
  /** The card that opened the box; only it takes the cursor. */
  composerOpener?: string;
  /** Unsent local photos attached to this question's reply. */
  attachments?: AttachmentMetadata[];
}

interface DraftStore {
  drafts: Record<string, QuestionDraft>;
  update: (draftKey: string, change: (draft: QuestionDraft) => QuestionDraft) => void;
}

export const useQuestionDraftStore = create<DraftStore>((set) => ({
  drafts: {},
  update: (draftKey, change) => {
    watchQuestionThreads();
    set((state) => ({
      drafts: { ...state.drafts, [draftKey]: change(state.drafts[draftKey] ?? {}) },
    }));
  },
}));

export const EVERY_CARD = "*";

/**
 * A draft belongs to one version of one question on one thread of one host. Agents may reuse a
 * question id on another thread, so the asking thread and time are part of the key; a question
 * rewritten while the owner composes starts a fresh draft, so nothing chosen for the earlier
 * wording is sent as the answer to the new one.
 */
export function questionDraftKey(serverId: string | undefined, question: AgentQuestion): string {
  return [
    serverId ?? "",
    question.askedBy,
    question.askedAt,
    question.id,
    questionFingerprint(question),
  ].join("|");
}

type QuestionThread = Pick<Agent, "questions" | "triageQuestions" | "archivedAt">;

/** The thread each draft's question was last seen open on; only that thread's record prunes it. */
const draftThreads = new Map<string, string>();
let unwatchQuestionThreads: (() => void) | null = null;

/** An answer still on its way keeps its draft, so a refusal gives back what was typed. */
function openDraftKeys(serverId: string, agentId: string, thread: QuestionThread): string[] {
  if (thread.archivedAt) return [];
  const { questions, triageQuestions } = hostQuestionLists(serverId, agentId, thread);
  return [...(questions ?? []), ...(triageQuestions ?? [])]
    .filter((question) => question.status === "open")
    .map((question) => questionDraftKey(serverId, question));
}

/**
 * Drops the drafts, and deletes the photos, of questions a host's threads no longer hold open:
 * rewritten, answered elsewhere, withdrawn, or on an archived thread. A draft is pruned only by
 * its own thread's record, so a thread that is missing (still loading, or its host offline) keeps
 * its drafts. `previous` is the host's earlier thread list, which names the thread of a draft
 * whose question vanished in this same change.
 */
export function pruneQuestionDrafts(
  serverId: string,
  threads: ReadonlyMap<string, QuestionThread>,
  previous?: ReadonlyMap<string, QuestionThread>,
): void {
  const drafts = useQuestionDraftStore.getState().drafts;
  const prefix = `${serverId}|`;
  if (!Object.keys(drafts).some((key) => key.startsWith(prefix))) return;
  const open = new Set<string>();
  const remember = (list: ReadonlyMap<string, QuestionThread>, keep?: Set<string>) => {
    for (const [agentId, thread] of list) {
      for (const key of openDraftKeys(serverId, agentId, thread)) {
        keep?.add(key);
        if (key in drafts) draftThreads.set(key, agentId);
      }
    }
  };
  if (previous) remember(previous);
  remember(threads, open);
  const stale = Object.keys(drafts).filter((key) => {
    if (!key.startsWith(prefix) || open.has(key)) return false;
    const agentId = draftThreads.get(key);
    return agentId !== undefined && threads.has(agentId);
  });
  if (stale.length === 0) return;
  for (const key of stale) {
    draftThreads.delete(key);
    disposeDraftAttachments(key, drafts[key]?.attachments);
  }
  useQuestionDraftStore.setState((state) => {
    const next = { ...state.drafts };
    for (const key of stale) delete next[key];
    return { drafts: next };
  });
}

/** Prunes drafts whenever any host's thread list changes; started by the first draft. */
function watchQuestionThreads(): void {
  if (unwatchQuestionThreads) return;
  unwatchQuestionThreads = useSessionStore.subscribe((state, prior) => {
    for (const [serverId, session] of Object.entries(state.sessions)) {
      const before = prior.sessions[serverId]?.agents;
      if (session.agents !== before) pruneQuestionDrafts(serverId, session.agents, before);
    }
  });
}

/** Releases and deletes any unsent draft images for a question after a successful answer. */
export function clearQuestionDraftAttachments(draftKey: string): void {
  const current = useQuestionDraftStore.getState().drafts[draftKey]?.attachments;
  if (!current?.length) return;
  useQuestionDraftStore
    .getState()
    .update(draftKey, (draft) => ({ ...draft, attachments: undefined }));
  disposeDraftAttachments(draftKey, current);
}

/** Adds saved photos to a draft, retaining them; photos past the per-answer limit are deleted. */
export function addQuestionDraftAttachments(
  draftKey: string,
  incoming: readonly AttachmentMetadata[],
): void {
  if (incoming.length === 0) return;
  let overflow: AttachmentMetadata[] = [];
  useQuestionDraftStore.getState().update(draftKey, (current) => {
    const existing = current.attachments ?? [];
    const existingIds = new Set(existing.map((item) => item.id));
    const unique = incoming.filter((item) => !existingIds.has(item.id));
    const room = Math.max(0, QUESTION_ANSWER_MAX_ATTACHMENTS - existing.length);
    const accepted = unique.slice(0, room);
    overflow = unique.slice(room);
    for (const item of accepted) {
      retainDraftAttachment(draftKey, item.id);
    }
    if (accepted.length === 0) return current;
    return { ...current, attachments: [...existing, ...accepted] };
  });
  if (overflow.length > 0) {
    void deleteAttachments(overflow);
  }
}

function nextField(previous: TextField | undefined, value: string, writer: string): TextField {
  return { value, writer, version: (previous?.version ?? 0) + 1 };
}

/**
 * A field's reset key changes only when another card, or a Reset, wrote the text. The card the
 * owner is typing in never resets itself, so the caret never jumps.
 */
function useForeignVersion(field: TextField | undefined, me: string): number {
  const foreign = useRef(field?.version ?? 0);
  if (field && field.writer !== me) foreign.current = field.version;
  return foreign.current;
}

export function useQuestionDraft(draftKey: string, recommended: string) {
  const me = useId();
  const draft = useQuestionDraftStore((state) => state.drafts[draftKey]) ?? {};
  const update = useQuestionDraftStore((state) => state.update);
  // A revised recommendation replaces the draft, so the owner never accepts a stale default.
  const text = draft.text?.basis === recommended ? draft.text : undefined;
  const textVersion = useForeignVersion(text, me);
  const composerVersion = useForeignVersion(draft.composerText, me);

  const setText = useCallback(
    (value: string, writer: string = me) =>
      update(draftKey, (current) => {
        const previous = current.text?.basis === recommended ? current.text : undefined;
        if (writer === me && previous?.value === value) return current;
        return { ...current, text: { ...nextField(previous, value, writer), basis: recommended } };
      }),
    [me, draftKey, recommended, update],
  );
  const setSelected = useCallback(
    (change: (current: string[] | undefined) => string[]) =>
      update(draftKey, (current) => ({ ...current, selected: change(current.selected) })),
    [draftKey, update],
  );
  const setComposer = useCallback(
    (change: (current: DraftComposer) => DraftComposer) => {
      let clearedAttachments: AttachmentMetadata[] | undefined;
      update(draftKey, (current) => {
        const composer = change(current.composer ?? null);
        if (sameComposer(composer, current.composer ?? null)) return current;
        // Moving to another box keeps the words and photos added so far; closing clears them everywhere.
        if (composer === null && current.attachments?.length) {
          clearedAttachments = current.attachments;
        }
        return {
          ...current,
          composer,
          composerOpener: me,
          ...(composer === null
            ? {
                composerText: nextField(current.composerText, "", EVERY_CARD),
                attachments: undefined,
              }
            : {}),
        };
      });
      if (clearedAttachments?.length) {
        disposeDraftAttachments(draftKey, clearedAttachments);
      }
    },
    [me, draftKey, update],
  );
  const setComposerText = useCallback(
    (value: string) =>
      update(draftKey, (current) =>
        current.composerText?.value === value
          ? current
          : { ...current, composerText: nextField(current.composerText, value, me) },
      ),
    [me, draftKey, update],
  );
  const addAttachments = useCallback(
    (incoming: readonly AttachmentMetadata[]) => addQuestionDraftAttachments(draftKey, incoming),
    [draftKey],
  );
  const removeAttachment = useCallback(
    (attachmentId: string) => {
      let removed: AttachmentMetadata | undefined;
      update(draftKey, (current) => {
        const existing = current.attachments ?? [];
        removed = existing.find((item) => item.id === attachmentId);
        if (!removed) return current;
        const remaining = existing.filter((item) => item.id !== attachmentId);
        return { ...current, attachments: remaining.length > 0 ? remaining : undefined };
      });
      if (removed) {
        disposeDraftAttachments(draftKey, [removed]);
      }
    },
    [draftKey, update],
  );
  const clearAttachments = useCallback(() => {
    clearQuestionDraftAttachments(draftKey);
  }, [draftKey]);

  const composer = draft.composer ?? null;
  return {
    text: text?.value ?? recommended,
    textResetKey: `${recommended}:${textVersion}`,
    setText,
    selected: draft.selected,
    setSelected,
    composer,
    setComposer,
    composerText: draft.composerText?.value ?? "",
    composerOpenedHere: draft.composerOpener === me,
    composerResetKey: `${composerKey(composer)}:${composerVersion}`,
    setComposerText,
    attachments: draft.attachments ?? EMPTY_ATTACHMENTS,
    addAttachments,
    removeAttachment,
    clearAttachments,
  };
}

function composerKey(composer: DraftComposer): string {
  if (composer === null) return "none";
  return composer.kind === "note" ? `note:${composer.optionId}` : composer.kind;
}

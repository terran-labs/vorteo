import { z } from "zod";
import type { FlowChat, KeyedStorage, Lock } from "@/graph-flows/model/flow-storage";
import { readValidatedJson } from "@/storage/validated-storage";

export interface FlowThread {
  agentId: string;
  workspaceId: string;
}

/**
 * A first message, kept until the next one. It names the thread before the Host makes it, and the
 * Host makes a thread with one id only once, so sending again under that id cannot start a second.
 */
const currentAttempt = z.object({
  threadId: z.uuid(),
  /** Every wording sent under this id. The Host took one of them. */
  texts: z.array(z.string()),
  at: z.number(),
  /** Its thread is known and was made the flow's chat. */
  settled: z.boolean(),
});
type Attempt = z.infer<typeof currentAttempt>;

// COMPAT(flowChatAttemptText): the page of 2026-12-24 kept one wording and only open attempts;
// remove after 2027-01-24.
const attemptSchema = currentAttempt.or(
  z
    .object({ threadId: z.uuid(), text: z.string(), at: z.number() })
    .transform(({ text, ...rest }): Attempt => ({ ...rest, texts: [text], settled: false })),
);

/** What a chat's decisions rest on. */
export interface ChatPlace {
  storage: KeyedStorage;
  /** `read` and `remember` take the flow's own lock inside this one, under another name. */
  lock: Lock;
  read(): Promise<FlowChat>;
  remember(uid: string, threadId: string): Promise<unknown>;
  /** The thread, when the Host has it and it is the owner's to use. */
  find(threadId: string): Promise<FlowThread | null>;
}

export interface FlowChatState {
  thread: FlowThread | null;
  /** The thread this device remembers, whether or not it can be used. */
  remembered: string | null;
  /** This device started a chat that it can no longer use. */
  lost: boolean;
  /** A first message that may not have reached the Host. */
  unsent: string | null;
}

export type ChatStart =
  /** Start a thread with this id, and no other. */
  | { kind: "new"; threadId: string }
  /** The flow got a chat meanwhile. `delivered` when it began with these very words. */
  | { kind: "existing"; thread: FlowThread; delivered: boolean };

/** What came of a first message the Host answered. */
export type Answer = "made" | "refused" | "other-words";

/** A Host makes a thread within seconds. After this long without one, it never will. */
const GIVE_UP_MS = 10 * 60_000;
const sending = new Set<string>();

/** The client may repeat a message by itself for as long as this runs, so it is not given up. */
export async function whileSending<Result>(
  threadId: string,
  send: () => Promise<Result>,
): Promise<Result> {
  sending.add(threadId);
  try {
    return await send();
  } finally {
    sending.delete(threadId);
  }
}

/**
 * Which thread is a flow's chat, and when a message may start another. Every answer is found and
 * stored in one turn, so a page that recovers a thread and a Send at that moment agree on it.
 */
export function flowChat(place: ChatPlace, name: string) {
  const inTurn = <Result>(work: () => Promise<Result>) => place.lock(`flow-chat:${name}`, work);
  // The uid is the flow's own on this device, never its name or its id.
  const key = (uid: string) => `flow-chat-attempt:${uid}`;
  const read = (uid: string) => readValidatedJson(place.storage, key(uid), attemptSchema);
  const write = (uid: string, attempt: Attempt) =>
    place.storage.setItem(key(uid), JSON.stringify(attempt));

  /** Whether an unanswered message made its thread after all. That thread is then the chat. */
  const settle = async (uid: string): Promise<Attempt | null> => {
    const attempt = await read(uid);
    if (!attempt || attempt.settled) return attempt;
    if (await place.find(attempt.threadId)) {
      await place.remember(uid, attempt.threadId);
      const settled = { ...attempt, settled: true };
      await write(uid, settled);
      return settled;
    }
    if (sending.has(attempt.threadId) || Date.now() - attempt.at <= GIVE_UP_MS) return attempt;
    await place.storage.removeItem(key(uid));
    return null;
  };

  return {
    state: () =>
      inTurn(async (): Promise<FlowChatState> => {
        const attempt = await settle((await place.read()).uid);
        const { threadId: remembered } = await place.read();
        const thread = remembered === null ? null : await place.find(remembered);
        return {
          thread,
          remembered,
          lost: remembered !== null && thread === null,
          unsent: attempt && !attempt.settled ? (attempt.texts.at(-1) ?? null) : null,
        };
      }),

    /**
     * Decides where a first message goes. `replaces` is the chat the owner had before them when
     * they wrote it: only that one, or none, makes way for a new thread.
     */
    start: (text: string, replaces: string | null) =>
      inTurn(async (): Promise<ChatStart> => {
        const { uid } = await place.read();
        const attempt = await settle(uid);
        const { threadId: remembered } = await place.read();
        const thread =
          remembered === null || remembered === replaces ? null : await place.find(remembered);
        if (thread) {
          // With two wordings nobody knows which one arrived. Twice is better than not at all.
          const delivered =
            attempt?.threadId === remembered &&
            attempt.texts.length === 1 &&
            attempt.texts[0] === text;
          return { kind: "existing", thread, delivered };
        }
        const open = attempt?.settled ? null : attempt;
        const threadId = open?.threadId ?? crypto.randomUUID();
        const texts = [...new Set([...(open?.texts ?? []), text])];
        await write(uid, { threadId, texts, at: Date.now(), settled: false });
        return { kind: "new", threadId };
      }),

    /** Takes in the Host's answer. Null when there is no thread to show for the message. */
    finish: (threadId: string, text: string, answer: Answer) =>
      inTurn(async (): Promise<FlowThread | null> => {
        const { uid } = await place.read();
        const attempt = await read(uid);
        const open = attempt?.threadId === threadId && !attempt.settled ? attempt : null;
        if (open && answer === "other-words") {
          await write(uid, { ...open, texts: open.texts.filter((sent) => sent !== text) });
        }
        // Looked up rather than taken from the answer: a thread can exist though its start failed.
        const thread = await place.find(threadId);
        if (thread) await settle(uid);
        // The Host is done with this id and made nothing, so the next message is a new one.
        else if (open && answer === "refused") await place.storage.removeItem(key(uid));
        return thread;
      }),
  };
}

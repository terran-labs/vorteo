import { z } from "zod";
import AsyncStorage from "@/storage/app-storage";
import { readValidatedJson } from "@/storage/validated-storage";

const attemptSchema = z.object({ threadId: z.uuid(), text: z.string(), at: z.number() });

/**
 * A first message the Host has not answered for. It names the thread before the Host makes it,
 * and the Host makes a thread with one id only once, so sending again cannot start a second.
 */
export type Attempt = z.infer<typeof attemptSchema>;

/** A Host makes a thread within seconds. After this long without one, it never will. */
const GIVE_UP_MS = 10 * 60_000;

function attemptKey(uid: string): string {
  return `flow-chat-attempt:${uid}`;
}

/** `uid` is the flow's own on this device, never its name or its id. */
export function readAttempt(uid: string): Promise<Attempt | null> {
  return readValidatedJson(AsyncStorage, attemptKey(uid), attemptSchema);
}

export function isGivenUp(attempt: Attempt): boolean {
  return Date.now() - attempt.at > GIVE_UP_MS;
}

/** Stored before anything is sent. An attempt still open goes on under its own id. */
export async function openAttempt(uid: string, text: string): Promise<Attempt> {
  const open = await readAttempt(uid);
  const attempt = {
    threadId: open?.threadId ?? crypto.randomUUID(),
    text,
    at: open?.at ?? Date.now(),
  };
  await AsyncStorage.setItem(attemptKey(uid), JSON.stringify(attempt));
  return attempt;
}

export async function closeAttempt(uid: string): Promise<void> {
  await AsyncStorage.removeItem(attemptKey(uid));
}

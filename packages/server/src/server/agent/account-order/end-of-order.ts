import type { Logger } from "pino";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { EndOfOrderListener, PassedOverReason } from "./owner-send.js";

/**
 * What happens when every account in the owner's order is out: the thread waits for the first
 * account to come back and says until when, once per wait. Nothing asks the owner, whatever the
 * stored `afterLast` says; a stored "ask" is read as "wait" and never rewritten.
 *
 * KNOWN-LIMITATION(account-order-no-end-question): the owner cannot choose another account at
 * the end of the order; accepted because every account the mover would not take automatically
 * may bill per use or cannot be measured, and choosing one needs a caution and a quota recheck
 * at the moment of the move; to close: the paid-usage work adds that choice with both.
 */

/**
 * The question an earlier build asked at the end of the order. A daemon on this release never
 * answers it, so it withdraws any it finds open at start.
 */
const OLDER_QUESTION_TEXT = "Every account in your order is out. What should the held threads do?";
const OLDER_WAIT_OPTION = "wait";
const OLDER_USE_PREFIX = "use:";

/** Memo entries kept before the oldest are forgotten; a forgotten entry only repeats a line. */
const MAX_EXPLAINED = 1_000;

export interface EndOfOrderPorts {
  /** Records a line in the thread's journal, whether or not the thread is loaded. */
  journal(agentId: string, text: string): Promise<void>;
  /** The thread's account now; a judgement made before a move no longer applies. */
  currentProvider(agentId: string): Promise<string | null>;
  /** Every open question on every thread. */
  listOpenQuestions(): Promise<Array<{ agentId: string; question: AgentQuestion }>>;
  withdraw(agentId: string, questionId: string): Promise<void>;
  /** The owner's time zone, or null to use the daemon's own with its name shown. */
  timeZone(): string | null;
  logger: Logger;
}

/** Why an account the order chose no longer takes the thread's turns, from its newest reading. */
function billingReason({
  account,
  cause,
}: NonNullable<Parameters<EndOfOrderListener["noteWaiting"]>[0]["billing"]>): string {
  const rest = "and no other account in your order has usage left";
  if (cause === "plan")
    return `${account}'s reading now shows a plan other than Pro or Max, ${rest}`;
  if (cause === "extra-usage") return `${account}'s extra usage is now on, ${rest}`;
  return `${account} would now bill per use, ${rest}`;
}

/** Why an account did not take the thread, as the wait line says it. */
const PASSED_OVER: Record<PassedOverReason, string> = {
  "not-ready": "not signed in or not ready",
  model: "does not offer this model",
  "billing-unknown": "its reading shows no plan",
  "extra-usage": "extra usage is on",
  plan: "not a Pro or Max plan",
  "no-fresh-reading": "no fresh usage reading",
  out: "out",
  floor: "at its floor",
  "left-earlier": "left earlier, not back yet",
};

export class EndOfOrderWaits implements EndOfOrderListener {
  /** Threads already told about their current wait, keyed by thread and expected return. */
  private readonly explained = new Set<string>();

  constructor(private readonly ports: EndOfOrderPorts) {}

  async noteWaiting(input: Parameters<EndOfOrderListener["noteWaiting"]>[0]): Promise<void> {
    if ((await this.ports.currentProvider(input.agentId)) !== input.provider) return;
    const memo = `${input.agentId}:${input.earliestResetAt ?? "unknown"}:${input.modelOnlyElsewhere}:${input.billing?.cause ?? ""}:${input.floor?.pct ?? ""}`;
    if (this.explained.has(memo)) return;
    if (this.explained.size >= MAX_EXPLAINED) this.explained.clear();
    this.explained.add(memo);
    await this.ports.journal(input.agentId, this.waitLine(input));
  }

  /** Withdraws end-of-order questions an earlier build left open; nothing here answers them. */
  async withdrawOlderQuestions(): Promise<void> {
    for (const { agentId, question } of await this.ports.listOpenQuestions()) {
      if (!isOlderEndOfOrderQuestion(question)) continue;
      try {
        await this.ports.withdraw(agentId, question.id);
      } catch (error) {
        this.ports.logger.warn(
          { agentId, errorName: error instanceof Error ? error.name : "unknown" },
          "Could not withdraw an earlier account-order question",
        );
      }
    }
  }

  private waitLine(input: Parameters<EndOfOrderListener["noteWaiting"]>[0]): string {
    const until = input.earliestResetAt
      ? `Continues at ${formatReturn(input.earliestResetAt, this.ports.timeZone())}.`
      : "Continues when an account in your order has usage again.";
    if (input.billing) return `Waiting: ${billingReason(input.billing)}. ${until}`;
    const accounts = (input.passedOver ?? [])
      .map(({ account, reason }) => `${account}: ${PASSED_OVER[reason]}`)
      .join("; ");
    const others = accounts ? ` (${accounts}.)` : "";
    // Not a usage limit: the connection has usage left, which the owner keeps back.
    if (input.floor)
      return `Waiting at ${input.floor.account}'s floor: the last ${input.floor.pct}% is kept back from automatic work, and no other account in your order has room. A message you send or queue here still goes out, with anything waiting ahead of it. ${until}${others}`;
    const why = input.modelOnlyElsewhere
      ? `no other account in your order offers ${input.modelLabel}`
      : "every account in your order is out";
    return `Waiting: ${why}. ${until}${others}`;
  }
}

/** "Sun 4:00 PM" in the owner's zone; with the daemon's zone, its name follows. */
export function formatReturn(iso: string, timeZone: string | null): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : { timeZoneName: "short" }),
  }).format(new Date(iso));
}

/**
 * The earlier build's question: its exact text, a Wait option first and only "use:" options
 * after it. A question carries no other mark of its asker.
 */
function isOlderEndOfOrderQuestion(question: AgentQuestion): boolean {
  const input = question.input;
  if (question.question !== OLDER_QUESTION_TEXT || input?.kind !== "choice") return false;
  const [first, ...rest] = input.options;
  return first?.id === OLDER_WAIT_OPTION && rest.every(({ id }) => id.startsWith(OLDER_USE_PREFIX));
}

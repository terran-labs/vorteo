import { describe, expect, it } from "vitest";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { StoredAgentRecord } from "../agent-storage.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { EndOfOrderWaits } from "./end-of-order.js";
import {
  createAccountOrderTurnPreparer,
  hasAccountOrderCandidate,
  type AccountOrderTurnOptions,
} from "./owner-send.js";
import { readSharedAccountOrder } from "./shared-order.js";

const NOW = Date.parse("2026-12-10T20:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const MODEL = "claude-opus-5-5";
const BACK_AT = "2026-12-13T00:00:00.000Z";

function connected(label: string, order: number) {
  return {
    extends: "claude",
    label,
    order,
    env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: `/tmp/fixture/${label}` },
  };
}

function question(id: string, text: string, optionIds: string[]): AgentQuestion {
  return {
    id,
    question: text,
    status: "open",
    input: {
      kind: "choice",
      allowOther: false,
      options: optionIds.map((optionId) => ({ id: optionId, label: optionId })),
    },
  } as unknown as AgentQuestion;
}

/**
 * Home and Studio both out; an earlier build stored "Ask me" for the end of the order. The
 * thread is stopped at Home's limit unless `stopped` is false.
 */
function fixture({
  stopped = true,
  studioLacksLevel = false,
}: { stopped?: boolean; studioLacksLevel?: boolean } = {}) {
  const journal: { agentId: string; text: string }[] = [];
  const withdrawn: { agentId: string; id: string }[] = [];
  const open = [
    {
      agentId: "held",
      question: question(
        "11111111-1111-4111-8111-111111111111",
        "Every account in your order is out. What should the held threads do?",
        ["wait", "use:claude-spare"],
      ),
    },
    {
      agentId: "other",
      question: question("22222222-2222-4222-8222-222222222222", "Ship the release?", ["wait"]),
    },
  ];
  const waits = new EndOfOrderWaits({
    journal: async (agentId, text) => {
      journal.push({ agentId, text });
    },
    currentProvider: async () => "claude-home",
    listOpenQuestions: async () => open,
    withdraw: async (agentId, id) => {
      withdrawn.push({ agentId, id });
    },
    timeZone: () => "America/Los_Angeles",
    logger: createTestLogger(),
  });
  const config = {
    accountOrderMoves: { enabled: true, afterLast: "ask" },
    providers: { "claude-home": connected("Home", 0), "claude-studio": connected("Studio", 0.01) },
  } as unknown as MutableDaemonConfig;
  const reading = (providerId: string, remainingPct = 0) => ({
    providerId,
    displayName: providerId,
    status: "available" as const,
    planLabel: "Max 20x",
    fetchedAt: at(-1),
    windows: [
      { id: "weekly", label: "Weekly", remainingPct, resetsAt: BACK_AT },
      { id: "five_hour", label: "Session", remainingPct: 100, resetsAt: BACK_AT },
    ],
    details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
  });
  const options = {
    store: { read: async () => readSharedAccountOrder(config) },
    endOfOrder: waits,
    getSettings: () => config,
    readUsage: () => ({
      fetchedAt: at(-1),
      providers: [reading("claude-home"), reading("claude-studio", studioLacksLevel ? 50 : 0)],
    }),
    readProviders: async () =>
      ["claude-home", "claude-studio"].map((provider) => ({
        provider,
        enabled: true,
        status: "ready",
        models: [
          {
            id: MODEL,
            label: "Fixture Opus",
            thinkingOptions:
              studioLacksLevel && provider === "claude-home" ? [{ id: "max", label: "Max" }] : [],
          },
        ],
      })),
    switchDependencies: {
      agentManager: { isAccountQuotaAllowed: async () => ({ allowed: true }) },
      logger: createTestLogger(),
    },
    now: () => NOW,
  } as unknown as AccountOrderTurnOptions;
  const record = {
    id: "held",
    provider: "claude-home",
    cwd: "/tmp/fixture/workspace",
    config: {
      model: MODEL,
      ...(studioLacksLevel ? { thinkingOptionId: "max" } : {}),
      ...(stopped ? { usageLimitHold: { stoppedAt: at(-5), resetsAt: BACK_AT, attempts: 0 } } : {}),
    },
  } as unknown as StoredAgentRecord;
  return { waits, options, record, journal, withdrawn };
}

describe("when every account in the order is out", () => {
  it("asks nothing, even with Ask me stored: the thread waits and says until when, once", async () => {
    const { options, record, journal } = fixture();
    expect(await hasAccountOrderCandidate(options, record)).toBe(false);
    expect(await hasAccountOrderCandidate(options, record)).toBe(false);
    expect(journal).toEqual([
      {
        agentId: "held",
        text: "Waiting: every account in your order is out. Continues at Sat 4:00 PM. (Studio: out.)",
      },
    ]);
  });

  it("names the level when the only account with room lacks it for the thread's model", async () => {
    const { options, record, journal } = fixture({ studioLacksLevel: true });
    expect(await hasAccountOrderCandidate(options, record)).toBe(false);
    expect(journal).toEqual([
      {
        agentId: "held",
        text: "Waiting: no other account in your order offers Fixture Opus at Max. Continues at Sat 4:00 PM. (Studio: does not offer this model.)",
      },
    ]);
  });

  it("lets the owner's own send on a held thread go out as an override, with no Waiting line", async () => {
    const { options, record, journal } = fixture();
    const live = {
      ...record,
      lifecycle: "idle",
      pendingPermissions: new Map(),
      runtimeInfo: { model: MODEL },
      profileSwitches: [],
    };
    const prepare = createAccountOrderTurnPreparer({
      ...options,
      switchDependencies: {
        ...options.switchDependencies,
        agentManager: {
          ...options.switchDependencies.agentManager,
          getAgent: () => live,
          hasInFlightRun: () => false,
        },
      },
    } as unknown as AccountOrderTurnOptions);
    await prepare("held");
    // Nothing moved and nothing claims the thread waits; the send then dispatches on its own
    // account exactly as without the order, which releases the stop as on main.
    expect(journal).toEqual([]);
    expect(live.provider).toBe("claude-home");
  });

  it("tells a thread with no recorded stop nothing: its send goes out as without the order", async () => {
    const { options, record, journal } = fixture({ stopped: false });
    expect(await hasAccountOrderCandidate(options, record)).toBe(false);
    expect(journal).toEqual([]);
  });

  it.each([
    { left: "and it was reset since", leftAt: at(-60), used: 0, moves: true },
    { left: "a moment ago", leftAt: at(-5), used: 0, moves: false },
    { left: "and it is nearly used up", leftAt: at(-60), used: 95, moves: false },
  ])("lets a thread return early to an account it left $left: $moves", async (row) => {
    const { options, record } = fixture();
    const usage = options.readUsage();
    const studio = usage?.providers.find(({ providerId }) => providerId === "claude-studio");
    if (!studio?.windows[0]) throw new Error("The fixture has no Studio reading");
    studio.windows[0].remainingPct = 100 - row.used;
    const switched = (from: string, to: string, switchedAt: string, reason: "auto" | "manual") => ({
      switchedAt,
      ...(reason === "auto" ? { accountOrderReturnAfter: BACK_AT } : {}),
      marker: { reason, from: { provider: from }, to: { provider: to } },
    });
    const left = switched("claude-studio", "claude-home", row.leftAt, "auto");
    const judge = (thread: object) =>
      hasAccountOrderCandidate({ ...options, readUsage: () => usage }, {
        ...record,
        ...thread,
      } as unknown as StoredAgentRecord);
    expect(await judge({ profileSwitches: [left] })).toBe(row.moves);
    // Put back by hand on Home, which it had left; once Home refuses it, the order takes over.
    const leftHome = switched("claude-home", "claude-studio", at(-60), "auto");
    const putBack = switched("claude-studio", "claude-home", at(-30), "manual");
    expect(await judge({ profileSwitches: [leftHome, putBack] })).toBe(row.used < 99);
    const running = { ...record.config, usageLimitHold: undefined };
    expect(await judge({ profileSwitches: [leftHome, putBack], config: running })).toBe(false);
  });

  it("withdraws an end-of-order question an earlier build left open, and only that one", async () => {
    const { waits, withdrawn } = fixture();
    await waits.withdrawOlderQuestions();
    expect(withdrawn).toEqual([{ agentId: "held", id: "11111111-1111-4111-8111-111111111111" }]);
  });
});

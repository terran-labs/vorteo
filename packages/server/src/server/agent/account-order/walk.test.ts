import type { AccountOrder } from "@getpaseo/protocol/account-order";
import type { ProviderUsageWindow } from "@getpaseo/protocol/messages";
import { expect, test } from "vitest";
import { accountCooldowns, type ThreadView } from "./owner-send.js";
import { decideMove, type RowFacts } from "./walk.js";

const NOW = Date.parse("2026-12-09T18:00:00Z");
const MODEL = "claude-test-opus";
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function window(remainingPct: number, resetMinutes = 120): ProviderUsageWindow {
  return { id: "weekly", label: "Weekly", remainingPct, resetsAt: at(resetMinutes) };
}

function account(ref: string, remainingPct: number, overrides: Partial<RowFacts> = {}): RowFacts {
  return {
    ref,
    providerId: ref,
    providerType: "claude",
    ready: true,
    exactModel: MODEL,
    route: "subscription",
    usage: { fetchedAt: at(-1), windows: [window(remainingPct)] },
    stop: null,
    ...overrides,
  };
}

function select(
  rows: readonly RowFacts[],
  options: {
    ordered?: readonly string[];
    providerId?: string;
    providerType?: string;
    enabled?: boolean;
    leftUntil?: ReadonlyMap<string, number>;
    chosenByOrder?: boolean;
    movesBeforeRefusal?: boolean;
  } = {},
) {
  const order: AccountOrder = {
    version: 1,
    enabled: options.enabled ?? true,
    rows: (options.ordered ?? rows.map(({ ref }) => ref)).map((ref) => ({ account: ref })),
    afterLast: "ask",
  };
  return decideMove({
    order,
    rows,
    thread: {
      providerId: options.providerId ?? "home",
      providerType: options.providerType ?? "claude",
      model: MODEL,
      leftUntil: options.leftUntil ?? new Map(),
      ...(options.chosenByOrder ? { chosenByOrder: true } : {}),
      ...(options.movesBeforeRefusal === undefined
        ? {}
        : { movesBeforeRefusal: options.movesBeforeRefusal }),
    },
    nowMs: NOW,
  });
}

test("a family whose move starts a new session moves only after its provider refused the thread", () => {
  const next = account("next", 80);
  // A reading at 0% is not a refusal: an account allowed past its plan keeps running.
  expect(select([account("home", 0), next], { movesBeforeRefusal: false })).toEqual({
    kind: "stay",
    reason: "not-refused",
  });
  const refused = account("home", 0, { stop: { resetsAt: at(120) } });
  expect(select([refused, next], { movesBeforeRefusal: false })).toMatchObject({
    kind: "move",
    toProviderId: "next",
    why: "out",
  });
});

test("moves at 1% on the binding window and follows the stored order", () => {
  const session = { ...window(1), id: "session", label: "Session" };
  const home = account("home", 80, {
    usage: { fetchedAt: at(-1), windows: [window(80), session] },
  });
  expect(
    select([home, account("third", 90), account("second", 30)], {
      ordered: ["home", "second", "third"],
    }),
  ).toEqual({
    kind: "move",
    fromRow: 0,
    toRow: 1,
    toProviderId: "second",
    model: MODEL,
    why: "below",
    binding: { windowId: "session", label: "Session", remainingPct: 1, resetsAt: at(120) },
    fromResetsAt: at(120),
  });
  const forecast = { ...window(1.01), runsOutAt: at(1) };
  expect(
    select([
      account("home", 1.01, { usage: { fetchedAt: at(-1), windows: [forecast] } }),
      account("second", 90),
    ]),
  ).toEqual({ kind: "stay", reason: "room" });
});

test("waits for a reset at 15 minutes only when all limited windows recover", () => {
  const imminent = { ...window(0, 15), id: "session", label: "Session" };
  const studio = account("studio", 80);
  const home = account("home", 0, {
    usage: { fetchedAt: at(-1), windows: [imminent, window(20)] },
  });
  expect(select([home, studio])).toEqual({ kind: "stay", reason: "resets-soon" });
  expect(
    select([{ ...home, usage: { fetchedAt: at(-1), windows: [imminent, window(1)] } }, studio]),
  ).toMatchObject({ kind: "move", why: "out", toProviderId: "studio", fromResetsAt: at(120) });
});

test("ignores stale current measurements while retaining an explicit quota stop", () => {
  const home = account("home", 0, { usage: { fetchedAt: at(-6), windows: [window(0)] } });
  const studio = account("studio", 80);
  expect(select([home, studio])).toEqual({ kind: "stay", reason: "unmeasured" });
  expect(select([{ ...home, stop: { resetsAt: at(90) } }, studio])).toMatchObject({
    kind: "move",
    why: "out",
    toProviderId: "studio",
    fromResetsAt: at(90),
  });
});

test("a measurement from before a known natural reset cannot force a move", () => {
  const home = account("home", 0, { usage: { fetchedAt: at(-2), windows: [window(0, -1)] } });
  expect(select([home, account("studio", 80)])).toEqual({
    kind: "stay",
    reason: "unmeasured",
  });
});

test("keeps Google/Antigravity readings fresh across its 5-minute poll floor", () => {
  const home = account("home", 0, {
    providerType: "antigravity",
    stop: { resetsAt: at(60) },
    usage: { fetchedAt: at(-6), windows: [window(0, 60)] },
  });
  const backup = account("backup", 80, {
    providerType: "antigravity",
    usage: { fetchedAt: at(-6), windows: [window(80, 60)] },
  });
  expect(
    select([home, backup], {
      providerType: "antigravity",
      movesBeforeRefusal: false,
    }),
  ).toMatchObject({ kind: "move", toProviderId: "backup" });
});

test("skips excluded, incompatible, paid and unmeasured destinations", () => {
  const rows = [
    account("home", 1),
    account("unlisted", 90),
    account("disabled", 90, { ready: false }),
    account("other", 90, { providerType: "codex" }),
    account("wrong-model", 90, { exactModel: "claude-test-sonnet" }),
    account("paid", 90, { route: "manual" }),
    account("unmetered", 90, { usage: null }),
    account("stale", 90, { usage: { fetchedAt: at(-6), windows: [window(90)] } }),
    account("empty-reading", 90, { usage: { fetchedAt: at(-1), windows: [] } }),
    account("also-low", 1),
    account("studio", 30),
  ];
  expect(
    select(rows, { ordered: rows.filter(({ ref }) => ref !== "unlisted").map(({ ref }) => ref) }),
  ).toMatchObject({ kind: "move", toProviderId: "studio" });
});

test("keeps a thread on an account outside the order or while the order is off", () => {
  const rows = [account("home", 1), account("studio", 80)];
  expect(select(rows, { ordered: ["studio"] })).toEqual({ kind: "stay", reason: "left-out" });
  expect(select(rows, { enabled: false })).toEqual({ kind: "stay", reason: "order-off" });
});

test("does not return to a recently left account before its reset", () => {
  const rows = [account("home", 80), account("studio", 1)];
  const options = { providerId: "studio" };
  expect(select(rows, { ...options, leftUntil: new Map([["home", NOW + 1]]) })).toEqual({
    kind: "stay",
    reason: "no-room",
  });
  expect(select(rows, { ...options, leftUntil: new Map([["home", NOW]]) })).toMatchObject({
    kind: "move",
    toProviderId: "home",
  });
});

test("waits when exhausted and considers reset times only for eligible rows", () => {
  expect(
    select([
      account("home", 0),
      account("paid", 0, { route: "manual", stop: { resetsAt: at(5) } }),
      account("studio", 0, { usage: null, stop: { resetsAt: at(45) } }),
    ]),
  ).toEqual({ kind: "wait", earliestResetAt: at(45) });
});

test.each(
  (
    [
      {
        name: "moves on from an account the order chose once its reading bills per use",
        chosenByOrder: true,
        home: { route: "manual", routeCause: "extra-usage" },
        next: 90,
        expected: { kind: "move", toProviderId: "next", why: "billing", fromResetsAt: at(0) },
      },
      {
        name: "waits on an account the order chose that bills per use when no account can take it",
        chosenByOrder: true,
        home: { route: "manual", routeCause: "extra-usage" },
        next: 0,
        expected: { kind: "wait", billing: true, earliestResetAt: at(120) },
      },
      {
        name: "moves on from an account the order chose that bills per use even while it is not ready",
        chosenByOrder: true,
        home: { route: "manual", routeCause: "extra-usage", ready: false },
        next: 90,
        expected: { kind: "move", toProviderId: "next", why: "billing" },
      },
      {
        name: "keeps a thread on the owner's own account whatever its billing",
        chosenByOrder: false,
        home: { route: "manual", routeCause: "extra-usage" },
        next: 90,
        expected: { kind: "stay", reason: "room" },
      },
      {
        name: "keeps a thread on an account the order chose when its reading says nothing about billing",
        chosenByOrder: true,
        home: { route: "unknown" },
        next: 90,
        expected: { kind: "stay", reason: "room" },
      },
    ] as const
  ).map((row) => [row.name, row] as const),
)("an account the order chose that now bills per use: %s", (_name, row) => {
  const home = account("home", 80, row.home);
  expect(
    select([home, account("next", row.next)], { chosenByOrder: row.chosenByOrder }),
  ).toMatchObject(row.expected);
});

test("an account left for billing takes the thread again once it qualifies and the next runs low", () => {
  // Studio was chosen by the order; its extra usage came on, so the thread moved on to Work.
  const left = select(
    [account("studio", 80, { route: "manual", routeCause: "extra-usage" }), account("work", 90)],
    { providerId: "studio", chosenByOrder: true },
  );
  expect(left).toMatchObject({ kind: "move", toProviderId: "work", why: "billing" });
  if (left.kind !== "move") return;
  const thread = {
    provider: "work",
    profileSwitches: [
      {
        marker: { reason: "auto", from: { provider: "studio" }, to: { provider: "work" } },
        accountOrderReturnAfter: left.fromResetsAt,
      },
    ],
  } as unknown as ThreadView;
  // Later Studio's extra usage is off again, and Work runs low: the thread may go back.
  const later = NOW + 60_000;
  expect(
    decideMove({
      order: {
        version: 1,
        enabled: true,
        rows: [{ account: "studio" }, { account: "work" }],
        afterLast: "wait",
      },
      rows: [account("studio", 80), account("work", 1)],
      thread: {
        providerId: "work",
        providerType: "claude",
        model: MODEL,
        leftUntil: accountCooldowns(thread, later),
        chosenByOrder: true,
      },
      nowMs: later,
    }),
  ).toMatchObject({ kind: "move", toProviderId: "studio", why: "below" });
});

test("a thread that went back and was refused leaves again and needs new proof to return", () => {
  const move = (from: string, to: string, minutes: number, returnAfter: number) => ({
    switchedAt: at(minutes),
    accountOrderReturnAfter: at(returnAfter),
    marker: { reason: "auto", from: { provider: from }, to: { provider: to } },
  });
  const history = [move("home", "studio", -20, 120), move("studio", "home", -10, 90)];
  const thread = (profileSwitches: unknown[]) => ({ profileSwitches }) as unknown as ThreadView;
  // Back on Home with nothing proved about any account: the move back itself ends Home's
  // departure, so the order governs the thread there, and only Studio is still left behind.
  expect([...accountCooldowns(thread(history), NOW).keys()]).toEqual(["studio"]);
  // Home refused it and it left again: proof is asked about that departure, not the first.
  const leftAgain = [...history, move("home", "studio", -0.5, 120)];
  const asked: number[] = [];
  const recovered = (since: number) => (provider: string, leftAtMs: number) => {
    if (provider === "home") asked.push(leftAtMs);
    return provider === "home" && leftAtMs <= since;
  };
  const afterFirst = accountCooldowns(thread(leftAgain), NOW, recovered(Date.parse(at(-20))));
  expect(afterFirst.has("home")).toBe(true);
  expect(asked).toContain(Date.parse(at(-0.5)));
  const afterLast = accountCooldowns(thread(leftAgain), NOW, recovered(Date.parse(at(-0.5))));
  expect(afterLast.has("home")).toBe(false);
});

test("a connection with a floor is left at the floor, never picked at it, and waits when last", () => {
  const floored = (ref: string, left: number, floorPct: number) => account(ref, left, { floorPct });
  // Without a floor, 25% left is room and the thread stays, as before floors.
  expect(select([account("home", 25), account("next", 80)])).toEqual({
    kind: "stay",
    reason: "room",
  });
  expect(select([floored("home", 25, 25), account("next", 80)])).toMatchObject({
    kind: "move",
    toProviderId: "next",
  });
  // A family whose move starts a new session moves at a floor too: the owner asked for it.
  expect(
    select([floored("home", 25, 25), account("next", 80)], { movesBeforeRefusal: false }),
  ).toMatchObject({ kind: "move", toProviderId: "next" });
  // A row at its own floor is passed over for the next one with room.
  expect(
    select([floored("home", 25, 25), floored("second", 15, 15), account("third", 80)]),
  ).toMatchObject({ kind: "move", toProviderId: "third" });
  // Nowhere to go: the thread waits at its floor instead of draining what is kept back.
  expect(select([floored("home", 20, 25), floored("next", 10, 15)])).toMatchObject({
    kind: "wait",
    floorPct: 25,
  });
  // The wait lasts down to the last percent: 1% left is still kept back, not spent.
  expect(select([floored("home", 1, 25), floored("next", 10, 15)])).toMatchObject({
    kind: "wait",
    floorPct: 25,
  });
  // A floor is kept back only on the last connection in the order. On an earlier one it is
  // where threads move on, and what is under it is used up once nothing has room.
  const yields = (ref: string, left: number, floorPct: number) =>
    account(ref, left, { floorPct, floorYields: true });
  const usedUp = [yields("home", 20, 25), floored("next", 10, 15)];
  expect(select(usedUp)).toEqual({ kind: "stay", reason: "no-room" });
  expect(select(usedUp, { providerId: "next" })).toMatchObject({
    kind: "move",
    toProviderId: "home",
  });
  // With room on the last connection the thread still leaves the earlier one at its floor.
  expect(select([yields("home", 20, 25), floored("next", 60, 15)])).toMatchObject({
    kind: "move",
    toProviderId: "next",
  });
  // The earlier connection is out: the last one's floor is kept, and the thread waits.
  expect(
    select([yields("home", 0, 25), floored("next", 10, 15)], { providerId: "next" }),
  ).toMatchObject({ kind: "wait", floorPct: 15 });
  // Codex's code review allowance is not a limit on the thread's turns: no floor applies to it.
  const review = { id: "code_review", label: "Code review", remainingPct: 20, resetsAt: at(120) };
  const usage = { fetchedAt: at(-1), windows: [window(80), review] };
  expect(select([account("home", 80, { floorPct: 25, usage }), account("next", 80)])).toEqual({
    kind: "stay",
    reason: "room",
  });
  // Used up, it does not hide the floor either: the connection is at its floor, not out.
  const spentReview = { fetchedAt: at(-1), windows: [window(14), { ...review, remainingPct: 0 }] };
  expect(select([account("home", 14, { floorPct: 15, usage: spentReview })])).toMatchObject({
    kind: "wait",
    floorPct: 15,
  });
});

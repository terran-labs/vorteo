import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { expect, it } from "vitest";
import { formatUsageLimitReset, usageLimitNotice } from "./model";

const clock = {
  now: new Date("2026-10-22T18:00:00.000Z"),
  timeZone: "America/Los_Angeles",
  locale: "en-US",
};

function hold(overrides: Partial<UsageLimitHold> = {}): UsageLimitHold {
  return { stoppedAt: "2026-10-22T17:00:00.000Z", attempts: 0, ...overrides };
}

it("includes today's reset time in the waiting card", () => {
  const resetsAt = "2026-10-22T23:10:00.000Z";
  expect(formatUsageLimitReset(resetsAt, clock)).toBe("4:10 PM");
  expect(usageLimitNotice(hold({ resetsAt }), clock)?.message).toContain("4:10 PM");
});

it("includes the date on the card when the reset falls on another day", () => {
  const resetsAt = "2026-10-24T16:00:00.000Z";
  expect(formatUsageLimitReset(resetsAt, clock)).toBe("Sat, Oct 24, 9:00 AM");
  expect(usageLimitNotice(hold({ resetsAt }), clock)?.message).toContain("Sat, Oct 24, 9:00 AM");
});

it("keeps waiting actions available when a reset time has passed", () => {
  const resetsAt = "2026-10-22T17:30:00.000Z";
  expect(formatUsageLimitReset(resetsAt, clock)).toBeNull();
  expect(formatUsageLimitReset("not a date", clock)).toBeNull();
  expect(usageLimitNotice(hold({ resetsAt }), clock)?.actions).toEqual(
    usageLimitNotice(hold(), clock)?.actions,
  );
});

it("shows nothing once the thread has continued or was never held", () => {
  expect(usageLimitNotice(hold({ releasedAt: "2026-10-22T23:11:00.000Z" }), clock)).toBeNull();
  expect(usageLimitNotice(undefined, clock)).toBeNull();
});

it("includes the held queue count in the notice", () => {
  expect(usageLimitNotice(hold(), clock, { queuedCount: 37 })?.message).toContain("37");
});

const allActions = (connected: boolean) => [
  { kind: "switch_account", enabled: true },
  { kind: "dont_resume", enabled: connected },
  { kind: "resume_now", enabled: connected },
];

it.each<[string, UsageLimitHold, string[]]>([
  [
    "waits for a known reset",
    hold({ resetsAt: "2026-10-22T23:10:00.000Z" }),
    ["switch_account", "dont_resume", "resume_now"],
  ],
  ["waits without a reset time", hold(), ["switch_account", "dont_resume", "resume_now"]],
  ["has automatic resume off", hold({ optOut: true }), ["switch_account", "resume_now"]],
  [
    "gave up after repeated limits",
    hold({ gaveUp: true, attempts: 3 }),
    ["switch_account", "resume_now"],
  ],
])("names the account that ran out while the thread %s", (_, held, actions) => {
  const card = usageLimitNotice(held, clock, {
    account: "Work account",
    canSwitch: true,
    connected: true,
  });
  expect(card?.message).toContain("Work account");
  expect(card?.actions.map((action) => action.kind)).toEqual(actions);
});

it("leaves Switch account off the card on hosts that cannot switch accounts", () => {
  const card = usageLimitNotice(hold(), clock, {
    canSwitch: false,
    connected: true,
  });
  expect(card?.actions.map((action) => action.kind)).toEqual(["dont_resume", "resume_now"]);
});

it("dims the actions that need the host while offline, but not Switch account", () => {
  expect(usageLimitNotice(hold(), clock, { canSwitch: true, connected: false })?.actions).toEqual(
    allActions(false),
  );
  expect(usageLimitNotice(hold(), clock, { canSwitch: true, connected: true })?.actions).toEqual(
    allActions(true),
  );
});

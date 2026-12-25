import { describe, expect, it } from "vitest";
import { collectSystemRows, systemRowsSummary } from "@/open-questions/system-rows";
import { systemAttentionSummary, type SystemHealthItem } from "./health-model";

function item(
  overrides: Partial<SystemHealthItem> & Pick<SystemHealthItem, "id">,
): SystemHealthItem {
  return { label: overrides.id, status: "", count: 1, pane: "system.overview", ...overrides };
}

const waitingJobs = { recovery: 0, preparing: 0, waiting: 1, failed: 0 };

// The System button may only look calm when every item is a decision waiting for the owner.
describe("systemAttentionSummary", () => {
  it("shows nothing at zero", () => {
    expect(systemAttentionSummary([], 0)).toMatchObject({ count: 0, fault: false });
  });

  it("is calm for a waiting update, a restart and an instruction to approve", () => {
    const summary = systemAttentionSummary(
      [
        item({ id: "upgrades", label: "1 Vorteo update", status: "1 waiting for approval" }),
        item({ id: "restarts", jobCounts: waitingJobs }),
        item({ id: "instructions", jobCounts: waitingJobs }),
      ],
      0,
    );
    expect(summary).toMatchObject({ count: 3, fault: false, title: "System" });
  });

  it.each([
    ["a failed job", item({ id: "restarts", jobCounts: { ...waitingJobs, failed: 1 } })],
    ["a job in recovery", item({ id: "upgrades", jobCounts: { ...waitingJobs, recovery: 1 } })],
    ["a failed update", item({ id: "upgrades", failed: true })],
    ["an item kind it does not know", item({ id: "something-new" })],
  ])("needs attention for %s", (_label, faulty) => {
    expect(systemAttentionSummary([faulty], 0)).toMatchObject({
      fault: true,
      title: "System needs attention",
    });
  });

  it("needs attention for rows the Health list published that it does not name", () => {
    expect(systemAttentionSummary([], 1)).toMatchObject({ count: 1, fault: true });
  });
});

// The System button is gone from the wide sidebar: every item it counted must be a row of the
// Questions list, and nothing broken may be listed as a calm question.
describe("collectSystemRows", () => {
  const restart = item({ id: "restarts", jobCounts: waitingJobs, needsUnlock: true });
  const update = item({ id: "upgrades", needsUnlock: true });
  const blocked = item({ id: "blocked-host", needsUnlock: true });
  const live = item({ id: "live-dev" });
  const coordinator = item({ id: "coordinator:1", card: "coordinator" });
  const rows = (
    items: SystemHealthItem[],
    extra: Partial<Parameters<typeof collectSystemRows>[0]> = {},
  ) => collectSystemRows({ items, extras: 0, locked: false, updateListed: false, ...extra });
  const shape = (list: ReturnType<typeof collectSystemRows>) =>
    list.map((row) => `${row.kind}:${row.item?.id ?? "-"}${row.needsUnlock ? ":unlock" : ""}`);

  it.each([
    [
      "a decision and a fault",
      rows([restart, blocked]),
      ["decision:restarts", "fault:blocked-host"],
    ],
    [
      "an update the list already shows as its own row",
      rows([update, restart], { updateListed: true }),
      ["decision:restarts"],
    ],
    ["checks only Settings can name", rows([], { extras: 2 }), ["more:-"]],
    [
      "a skill review, named beside the checks that are not",
      rows([], { extras: 1, skillReviews: [{ serverId: "host", label: "Host" }] }),
      ["decision:-", "more:-"],
    ],
    [
      "a few locked items, each named",
      rows([restart, blocked, live], { locked: true }),
      ["decision:restarts:unlock", "fault:blocked-host:unlock", "fault:live-dev"],
    ],
    [
      "more locked items than can be named",
      rows([restart, update, blocked, live], { locked: true, extras: 1 }),
      ["unlock:-:unlock", "more:-"],
    ],
    [
      "a coordinator decision by name beside locked items that fold",
      rows([coordinator, restart, update, blocked, live], { locked: true }),
      ["decision:coordinator:1", "unlock:-:unlock"],
    ],
    [
      "a coordinator decision that failed as a fault",
      rows([{ ...coordinator, failed: true }]),
      ["fault:coordinator:1"],
    ],
  ])("lists %s", (_name, list, expected) => {
    expect(shape(list)).toEqual(expected);
  });

  it("counts each row once and takes the warning tone only for something broken", () => {
    expect(systemRowsSummary(rows([restart, update]))).toEqual({ count: 2, fault: false });
    expect(systemRowsSummary(rows([restart, blocked]))).toEqual({ count: 2, fault: true });
    expect(systemRowsSummary(rows([], { extras: 3 }))).toEqual({ count: 1, fault: true });
  });
});

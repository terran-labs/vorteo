import { expect, test } from "vitest";
import { reasonToKeep, type HelperThread, type KeepReason } from "./rule.js";

const ENDED = Date.parse("2026-12-23T12:00:00.000Z");

const finished: HelperThread = {
  startedBy: "thread",
  ownerTookPart: false,
  hold: null,
  resultHandled: true,
  lastTurn: "completed",
  goal: "none",
  openTasks: 0,
  waitedOn: false,
  hasLivePreview: false,
  pinned: false,
  openInTab: false,
  reserved: false,
  hasUnfinishedChild: false,
  mayHaveRemoteChild: false,
  runEnds: [],
};

test.each<[string, Partial<HelperThread>, KeepReason | null]>([
  ["a finished helper", {}, null],
  ["its goal is complete", { goal: "complete" }, null],
  ["its run ended", { runEnds: [ENDED] }, null],
  // 1. Another thread started it.
  ["nobody started it", { startedBy: "nobody" }, "not-a-helper"],
  ["its parent is on another machine", { startedBy: "thread-elsewhere" }, "not-a-helper"],
  ["only a label says who started it", { startedBy: "unproven" }, "not-a-helper"],
  // 2. The owner never wrote in it.
  ["the owner took part", { ownerTookPart: true }, "owner-took-part"],
  // 3. The last turn ended well, and nothing is asked.
  ["a question or permission is open", { hold: "needs_you" }, "not-finished"],
  ["it is working", { hold: "working" }, "not-finished"],
  ["it failed", { hold: "failed" }, "not-finished"],
  ["it waits for a usage limit", { hold: "waiting" }, "not-finished"],
  ["its result is still open", { resultHandled: false }, "result-open"],
  ["its last turn was stopped", { lastTurn: "canceled" }, "turn-not-completed"],
  ["nobody saw its last turn end", { lastTurn: undefined }, "turn-not-completed"],
  // 4. Checklist and goal are complete.
  ["a checklist item is open", { openTasks: 1 }, "open-tasks"],
  ["its goal is paused", { goal: "paused" }, "open-goal"],
  ["its goal is unknown", { goal: undefined }, "open-goal"],
  // 5. Nothing will wake it.
  ["its graph run is live", { runEnds: [ENDED, null] }, "live-run"],
  ["something will wake it", { waitedOn: true }, "waited-on"],
  ["it has a live preview", { hasLivePreview: true }, "live-preview"],
  // 6. No pin, and no tab.
  ["it is pinned", { pinned: true }, "pinned"],
  ["it is open in a tab", { openInTab: true }, "open-in-tab"],
  // 7. Not protected and not named.
  ["it is protected or named by a graph", { reserved: true }, "reserved"],
  // 8. The threads it started are finished.
  ["a thread it started is not finished", { hasUnfinishedChild: true }, "unfinished-child"],
  ["it may have a thread on another machine", { mayHaveRemoteChild: true }, "remote-child"],
])("%s", (_name, change, expected) => {
  expect(reasonToKeep({ ...finished, ...change })).toBe(expected);
});

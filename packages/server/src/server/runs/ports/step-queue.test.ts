import { expect, it } from "vitest";

import { createStepQueue, type PlaceInQueue } from "./step-queue.js";

const TURN = "profile:database";

function place(key: string, since: string, begun = false): PlaceInQueue {
  return { key, turn: TURN, since, begun };
}

it("does not give a turn away again before the step that has it is tied to its thread", async () => {
  let places = [place("second", "2026-01-02T03:04:06.000Z")];
  let isReadable = true;
  const problems: unknown[] = [];
  const queue = createStepQueue({
    async places() {
      if (!isReadable) throw new Error("too many open files");
      return places;
    },
    onProblem: (error) => problems.push(error),
    schedule: () => () => {},
  });
  const { signal } = new AbortController();
  await queue.waitForTurn("second", TURN, signal);

  // Its start carries an earlier time, and reached the disk only after the look above.
  places = [place("first", "2026-01-02T03:04:05.000Z"), ...places];
  let hasTurn = false;
  const first = queue.waitForTurn("first", TURN, signal).then(() => (hasTurn = true));
  await new Promise((resolve) => setImmediate(resolve));
  expect(hasTurn).toBe(false);

  // A queue that cannot be read gives nobody a turn.
  isReadable = false;
  queue.recheck();
  await expect.poll(() => problems).toHaveLength(1);
  expect(hasTurn).toBe(false);

  isReadable = true;
  places = places.slice(0, 1);
  queue.recheck();
  await first;
  expect(hasTurn).toBe(true);
});

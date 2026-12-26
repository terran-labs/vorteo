import { expect, it } from "vitest";

import { createStepQueue, type PlaceInQueue } from "./step-queue.js";

const TURN = "profile:database";
const { signal } = new AbortController();

function place(key: string, since: string, paused = false): PlaceInQueue {
  return { key, turn: TURN, since, begun: false, paused };
}

function request(key: string, isPaused = () => false) {
  return { key, turn: TURN, isPaused };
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
  await queue.waitForTurn(request("second"), signal);

  // Its start carries an earlier time, and reached the disk only after the look above.
  places = [place("first", "2026-01-02T03:04:05.000Z"), ...places];
  let hasTurn = false;
  const first = queue.waitForTurn(request("first"), signal).then(() => (hasTurn = true));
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

it("passes over a paused run, and gives it its place back when it goes on", async () => {
  const older = "2026-01-02T03:04:05.000Z";
  const newer = "2026-01-02T03:04:06.000Z";
  let places = [place("paused", older, true), place("next", newer), place("last", newer)];
  const queue = createStepQueue({
    places: async () => places,
    onProblem: () => {},
    schedule: () => () => {},
  });
  const turns: string[] = [];
  for (const { key } of places) {
    void queue.waitForTurn(request(key), signal).then(() => turns.push(key));
  }
  await expect.poll(() => turns).toEqual(["last"]);

  // The one that had the turn is done, and the paused run goes on.
  places = [place("paused", older), place("next", newer)];
  queue.recheck();
  await expect.poll(() => turns).toEqual(["last", "paused"]);
});

it("gives no turn to a run that is paused while the records are read", async () => {
  const read = Promise.withResolvers<void>();
  const places = [
    place("paused", "2026-01-02T03:04:05.000Z"),
    place("next", "2026-01-02T03:04:06.000Z"),
  ];
  const queue = createStepQueue({
    async places() {
      const found = structuredClone(places);
      await read.promise;
      return found;
    },
    onProblem: () => {},
    schedule: () => () => {},
  });
  let isPaused = false;
  const turns: string[] = [];
  const first = queue.waitForTurn(
    request("paused", () => isPaused),
    signal,
  );
  void first.then(() => turns.push("paused"));
  isPaused = true;
  places[0].paused = true;
  read.resolve();
  await queue.waitForTurn(request("next"), signal);
  expect(turns).toEqual([]);
});

import { describe, expect, it } from "vitest";
import { backgroundWorkStatusBucket, type BackgroundWorkStatus } from "./model";

describe("backgroundWorkStatusBucket", () => {
  // Needs input is for a next move that is the owner's. Lost work was cut off when the thread's
  // runtime closed and asks nothing of the owner, so it reads as work that did not finish.
  it.each<[BackgroundWorkStatus, ReturnType<typeof backgroundWorkStatusBucket>]>([
    ["running", "running"],
    ["failed", "failed"],
    ["lost", "failed"],
    ["completed", "attention"],
    ["stopped", null],
    ["other", null],
  ])("marks %s work as %s", (status, bucket) => {
    expect(backgroundWorkStatusBucket(status)).toBe(bucket);
  });
});

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { artifactReviewState, refreshArtifactReview } from "./review-state";

test("overlapping first reads keep the earlier gallery and independent reviews", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    getAllKeys: async () => [...values.keys()],
  };
  const first = artifactReviewState(storage, "workspace-one:");
  const second = artifactReviewState(storage, "workspace-one:");
  const original = { revision: 4, versionIds: ["original"] };
  const newer = { revision: 5, versionIds: ["original", "draft-a", "draft-b"] };
  await Promise.all([first.read(original), second.read(newer)]);
  expect(await second.read(newer)).toEqual(new Set(["original"]));

  await Promise.all([first.markSeen("draft-a"), second.markSeen("draft-b")]);
  const reopened = artifactReviewState(storage, "workspace-one:");
  expect(
    await reopened.read({ revision: 6, versionIds: [...newer.versionIds, "draft-c"] }),
  ).toEqual(new Set(["original", "draft-a", "draft-b"]));
  const other = artifactReviewState(storage, "workspace-two:");
  expect(await other.read({ revision: 4, versionIds: [] })).toEqual(new Set());
  expect(await other.read({ revision: 5, versionIds: ["draft-a"] })).toEqual(new Set());
});

test("a save during the initial read refreshes the open view", async () => {
  const client = new QueryClient();
  const queryKey = ["artifact-review", "workspace-one"];
  const pending = Promise.withResolvers<ReadonlySet<string>>();
  let review = new Set<string>();
  let calls = 0;
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      calls += 1;
      return calls === 1 ? pending.promise : review;
    },
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    expect(calls).toBe(1);
    review = new Set(["draft"]);
    await refreshArtifactReview(client, queryKey);
    pending.resolve(new Set());
    expect(observer.getCurrentResult().data).toEqual(review);
    expect(calls).toBe(2);
  } finally {
    unsubscribe();
    client.clear();
  }
});

import { describe, expect, it } from "vitest";
import { describeRow, launchTestTargets, waitingLaunchTestRow } from "./launch-self-test-model";

describe("launchTestTargets", () => {
  // create_agent refuses an account without a model unless a profile is named, so a bare account
  // row would be refused whatever state the account is in.
  it("tests each account on a model it offers, and asks nothing of one that offers none", () => {
    const targets = launchTestTargets(
      [{ id: "fable", name: "Fable" }],
      [
        {
          provider: "claude-work",
          label: "Work",
          models: [
            { id: "old", label: "Old", isSelectable: false, isDefault: true },
            { id: "small", label: "Small" },
            { id: "vendor/large", label: "Large", isDefault: true },
          ],
        },
        { provider: "codex", models: [{ id: "first", label: "First" }] },
        { provider: "empty", label: "Empty", models: [] },
      ],
    );

    expect(targets.map((target) => [target.profileId, target.provider])).toEqual([
      ["fable", undefined],
      [undefined, undefined],
      [undefined, "claude-work/vendor/large"],
      [undefined, "codex/first"],
      [undefined, undefined],
    ]);
    expect(targets[2]?.label).toContain("Large");

    const rows = targets.map(waitingLaunchTestRow);
    expect(rows.map((row) => row.state)).toEqual([
      "waiting",
      "waiting",
      "waiting",
      "waiting",
      "failed",
    ]);
    expect(describeRow(rows[4]!)).toContain("no model");
  });
});

import { describe, expect, it } from "vitest";
import {
  resolveQueryDraft,
  selectStrongMatch,
  shouldAskBeforeCreating,
  shouldRequestRelatedWorkspaces,
} from "./matches";

describe("shouldRequestRelatedWorkspaces", () => {
  it("ignores drafts too short to have a subject", () => {
    expect(shouldRequestRelatedWorkspaces("fix the bug")).toBe(false);
    expect(shouldRequestRelatedWorkspaces("   ")).toBe(false);
  });

  it("asks once the draft describes something", () => {
    expect(shouldRequestRelatedWorkspaces("Add change order requests to work orders")).toBe(true);
  });
});

describe("selectStrongMatch", () => {
  it("only lets high confidence interrupt sending", () => {
    expect(
      selectStrongMatch([{ workspaceId: "wks_a", confidence: "medium", reason: null }]),
    ).toBeNull();
    expect(
      selectStrongMatch([{ workspaceId: "wks_a", confidence: "high", reason: null }])?.workspaceId,
    ).toBe("wks_a");
  });

  it("treats a confidence from a newer daemon as a hint, never as a prompt", () => {
    expect(
      selectStrongMatch([{ workspaceId: "wks_a", confidence: "certain", reason: null }]),
    ).toBeNull();
  });
});

describe("resolveQueryDraft", () => {
  const first = "Add change order requests to the work orders screen";

  it("asks about the first draft that says enough", () => {
    expect(resolveQueryDraft("", first)).toBe(first);
  });

  it("reuses the answer while the draft only grows a little", () => {
    expect(resolveQueryDraft(first, `${first} today`)).toBe(first);
  });

  it("asks again once the draft has grown materially", () => {
    const grown = `${first} and show their approval state to admins`;
    expect(resolveQueryDraft(first, grown)).toBe(grown);
  });

  it("asks again when the opening is rewritten", () => {
    const rewritten = "Fix the payroll export instead of the work orders screen";
    expect(resolveQueryDraft(first, rewritten)).toBe(rewritten);
  });

  it("forgets the draft once it is cleared", () => {
    expect(resolveQueryDraft(first, "")).toBe("");
  });
});

describe("shouldAskBeforeCreating", () => {
  const strongMatch = { workspaceId: "wks_a", confidence: "high", reason: null };

  it("asks when a strong match is waiting", () => {
    expect(
      shouldAskBeforeCreating({
        strongMatch,
        alreadyAsked: false,
        isEmptySubmission: false,
      }),
    ).toBe(true);
  });

  it("does not ask twice about the same draft", () => {
    expect(
      shouldAskBeforeCreating({ strongMatch, alreadyAsked: true, isEmptySubmission: false }),
    ).toBe(false);
  });

  it("never interrupts an empty workspace, or a send with no match yet", () => {
    expect(
      shouldAskBeforeCreating({ strongMatch, alreadyAsked: false, isEmptySubmission: true }),
    ).toBe(false);
    expect(
      shouldAskBeforeCreating({
        strongMatch: null,
        alreadyAsked: false,
        isEmptySubmission: false,
      }),
    ).toBe(false);
  });
});

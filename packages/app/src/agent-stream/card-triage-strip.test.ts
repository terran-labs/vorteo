import { describe, expect, it } from "vitest";
import {
  fitTriageStrip,
  selectVisibleTriagePills,
  type CardHeaderSummary,
  type CardTriagePill,
} from "./card-triage-strip";

describe("selectVisibleTriagePills", () => {
  const pill = (tone: CardTriagePill["tone"], label: string): CardTriagePill => ({ tone, label });

  it("orders pills in strict operator priority (needs_input -> failed -> attention -> running -> waiting -> quiet)", () => {
    const input: CardTriagePill[] = [
      pill("waiting", "28"),
      pill("running", "1"),
      pill("failed", "41"),
      pill("needs_input", "2"),
      pill("attention", "3"),
      pill("quiet", "5"),
    ];
    expect(selectVisibleTriagePills(input, false).map((item) => item.tone)).toEqual([
      "needs_input",
      "failed",
      "attention",
      "running",
      "waiting",
      "quiet",
    ]);
  });

  it("clamps compact tiles to the single highest-priority actionable bucket", () => {
    const dec14Fleet: CardTriagePill[] = [
      pill("failed", "41"),
      pill("running", "1"),
      pill("waiting", "28"),
    ];
    expect(selectVisibleTriagePills(dec14Fleet, true)).toEqual([pill("failed", "41")]);

    const withNeedsInput: CardTriagePill[] = [
      pill("running", "3"),
      pill("waiting", "10"),
      pill("failed", "41"),
      pill("needs_input", "1"),
    ];
    expect(selectVisibleTriagePills(withNeedsInput, true)).toEqual([pill("needs_input", "1")]);
  });

  it("keeps quiet single pills intact when no urgent or live states exist", () => {
    const quiet = [pill("quiet", "12 done")];
    expect(selectVisibleTriagePills(quiet, true)).toEqual(quiet);
    expect(selectVisibleTriagePills(quiet, false)).toEqual(quiet);
  });
});

describe("fitTriageStrip progressive narrow-rail compression", () => {
  const subagentsSummary: CardHeaderSummary = {
    pills: [
      { tone: "needs_input", mark: "needs_input", label: "3" },
      { tone: "running", mark: "running", label: "1" },
      { tone: "waiting", mark: "waiting", label: "5" },
    ],
    suffix: "· 3 done",
    accessibilityLabel: "3 needs input, 1 working, 5 waiting, 3 finished",
  };

  it("keeps all pills and muted suffix when the disclosure has room", () => {
    const result = fitTriageStrip(subagentsSummary, {
      compact: false,
      availableWidth: 260,
      disclosureWidth: 320,
    });
    expect(result.pills.map((item) => item.tone)).toEqual(["needs_input", "running", "waiting"]);
    expect(result.showSuffix).toBe(true);
    expect(result.densePills).toBe(false);
  });

  it("drops the muted suffix before dropping primary pills on narrow headers", () => {
    const result = fitTriageStrip(subagentsSummary, {
      compact: false,
      availableWidth: 140,
      disclosureWidth: 180,
    });
    expect(result.pills.map((item) => item.tone)).toEqual(["needs_input", "running", "waiting"]);
    expect(result.showSuffix).toBe(false);
  });

  it("drops lower-priority pills when width tightens further while always keeping the top urgent pill", () => {
    const medium = fitTriageStrip(subagentsSummary, {
      compact: false,
      availableWidth: 92,
      disclosureWidth: 132,
    });
    expect(medium.pills.map((item) => item.tone)).toEqual(["needs_input", "running"]);
    expect(medium.showSuffix).toBe(false);
    expect(medium.densePills).toBe(true);

    const ultraTight = fitTriageStrip(subagentsSummary, {
      compact: false,
      availableWidth: 48,
      disclosureWidth: 88,
    });
    expect(ultraTight.pills.map((item) => item.tone)).toEqual(["needs_input"]);
    expect(ultraTight.showSuffix).toBe(false);
  });
});

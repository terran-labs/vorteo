import { describe, expect, it } from "vitest";
import { instructionRequestIsStale } from "./failure-review";
import {
  foldInstructionLines,
  revealHiddenCharacters,
  reviewInstructionLines,
  reviewInstructionRequest,
} from "./instruction-diff";

const diffInstructionLines = (current: string, proposed: string) =>
  reviewInstructionLines(current, proposed).filter((line) => line.kind !== "same");

describe("reviewInstructionLines", () => {
  it("keeps unchanged lines in place around each change", () => {
    expect(reviewInstructionLines("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "same", text: "c" },
    ]);
  });

  it("has no current lines when no instructions are set", () => {
    expect(reviewInstructionLines("", "a\n\nb")).toEqual([
      { kind: "added", text: "a" },
      { kind: "added", text: "" },
      { kind: "added", text: "b" },
    ]);
  });

  it("reports only removed and added lines in order", () => {
    expect(diffInstructionLines("a\nb\nc\nd", "a\nc\nd\ne")).toEqual([
      { kind: "removed", text: "b" },
      { kind: "added", text: "e" },
    ]);
  });

  it("shows a deleted line in a long prompt", () => {
    const lines = Array.from({ length: 300 }, (_, index) => `rule ${index}`);
    const proposed = lines.filter((line) => line !== "rule 150").join("\n");
    expect(diffInstructionLines(lines.join("\n"), proposed)).toEqual([
      { kind: "removed", text: "rule 150" },
    ]);
  });

  it("treats a changed line as a removal and an addition", () => {
    expect(diffInstructionLines("Be kind.", "Be candid.")).toEqual([
      { kind: "removed", text: "Be kind." },
      { kind: "added", text: "Be candid." },
    ]);
  });

  it("returns nothing for identical text", () => {
    expect(diffInstructionLines("same\ntext", "same\ntext")).toEqual([]);
  });

  it("keeps a local edit readable in a prompt too long to align whole", () => {
    const lines = Array.from({ length: 5000 }, (_, index) => `rule ${index}`);
    const proposed = [...lines];
    proposed[2500] = "rule 2500 changed";
    expect(diffInstructionLines(lines.join("\n"), proposed.join("\n"))).toEqual([
      { kind: "removed", text: "rule 2500" },
      { kind: "added", text: "rule 2500 changed" },
    ]);
  });
});

describe("reviewInstructionRequest", () => {
  const current = "Rule one\nRule two";
  const review = (
    patch: { environment?: string; appendSystemPrompt?: string },
    stale = false,
    inEffect = current,
  ) =>
    reviewInstructionRequest(
      { environment: "host", appendSystemPrompt: `${current}\nRule three`, ...patch },
      inEffect,
      stale,
    );

  it.each([
    {
      name: "a first proposal adds, and its lines carry no marks",
      proposed: "Rule one",
      inEffect: "",
      expected: { effect: "add", marked: false, added: 1, removed: 0, kept: 0 },
    },
    {
      name: "an edit marks its changed lines among the kept ones",
      proposed: "Rule one\nRule 2\nRule three",
      inEffect: current,
      expected: { effect: "change", marked: true, added: 2, removed: 1, kept: 1 },
    },
    {
      name: "an edit that only adds keeps every line in effect",
      proposed: `${current}\nRule three`,
      inEffect: current,
      expected: { effect: "change", marked: true, added: 1, removed: 0, kept: 2 },
    },
    {
      name: "an edit that only removes keeps the rest",
      proposed: "Rule one",
      inEffect: current,
      expected: { effect: "change", marked: true, added: 0, removed: 1, kept: 1 },
    },
    {
      name: "an empty proposal removes what is in effect",
      proposed: "",
      inEffect: current,
      expected: { effect: "remove", marked: false, added: 0, removed: 2, kept: 0 },
    },
    {
      name: "a proposal identical to the text in effect changes nothing",
      proposed: current,
      inEffect: current,
      expected: { effect: "none", marked: false, added: 0, removed: 0, kept: 2 },
    },
    {
      name: "an empty proposal with nothing in effect changes nothing",
      proposed: "",
      inEffect: "",
      expected: { effect: "none", marked: false, lines: [] },
    },
  ])("$name", ({ proposed, inEffect, expected }) => {
    expect(review({ appendSystemPrompt: proposed }, false, inEffect)).toMatchObject(expected);
  });

  it("trusts only a request the Host credential sent", () => {
    expect(review({}).untrusted).toBe(false);
    expect(review({ environment: "container" }).untrusted).toBe(true);
    // A source this app does not know is never shown as trusted.
    expect(review({ environment: "elsewhere" }).untrusted).toBe(true);
  });

  it("shows a stale request as its own text, not as a change to newer instructions", () => {
    const stale = review({ appendSystemPrompt: "Rule one" }, true, "Newer rule");
    expect(stale.effect).toBe("stale");
    expect(stale.marked).toBe(false);
    expect(stale.lines).toEqual([{ kind: "added", text: "Rule· one" }]);
  });

  it("is stale only while pending against an older revision", () => {
    expect(instructionRequestIsStale({ status: "pending", baseRevision: 3 }, 4)).toBe(true);
    expect(instructionRequestIsStale({ status: "pending", baseRevision: 4 }, 4)).toBe(false);
    expect(instructionRequestIsStale({ status: "applied", baseRevision: 3 }, 4)).toBe(false);
  });
});

describe("foldInstructionLines", () => {
  const document = (changed: number[], length = 20) => {
    const before = Array.from({ length }, (_, index) => `rule ${index}`);
    const after = before.map((line, index) => (changed.includes(index) ? `${line} changed` : line));
    return reviewInstructionLines(before.join("\n"), after.join("\n"));
  };
  // What a row shows: a changed line's text, "=" for a kept line, or the count it folds away.
  const shape = (changed: number[], showAll = false) =>
    foldInstructionLines(document(changed), showAll).map((row) => {
      if ("folded" in row) return row.folded;
      return row.line.kind === "same" ? "=" : row.line.text;
    });

  it("never folds a changed line, wherever it falls", () => {
    for (const changed of [[0], [19], [9, 11], [0, 19]]) {
      const shown = shape(changed).filter((row) => typeof row === "string" && row !== "=");
      expect(shown).toEqual(changed.flatMap((index) => [`rule ${index}`, `rule ${index} changed`]));
    }
  });

  it("keeps context beside a change and folds the rest of a long run", () => {
    expect(shape([0])).toEqual(["rule 0", "rule 0 changed", "=", "=", 17]);
    expect(shape([19])).toEqual([17, "=", "=", "rule 19", "rule 19 changed"]);
  });

  it("does not fold the short run between two close changes", () => {
    expect(shape([9, 11]).slice(3, 10)).toEqual([
      "rule 9",
      "rule 9 changed",
      "=",
      "rule 11",
      "rule 11 changed",
      "=",
      "=",
    ]);
  });

  it("accounts for every line, folded or shown", () => {
    const lines = document([5]);
    const total = foldInstructionLines(lines, false).reduce(
      (sum, row) => sum + ("folded" in row ? row.folded : 1),
      0,
    );
    expect(total).toBe(lines.length);
    expect(foldInstructionLines(lines, true)).toHaveLength(lines.length);
  });
});

describe("revealHiddenCharacters", () => {
  it("names characters that draw nothing or reorder text, and leaves ordinary text alone", () => {
    expect(revealHiddenCharacters("Ask first.\tThen act: café ✓")).toEqual({
      text: "Ask first.\tThen act: café ✓",
      hidden: 0,
    });
    // Zero-width space, right-to-left override, a private-use character and a bell.
    expect(revealHiddenCharacters("Never\u200B ask\u202E.\uE000\u0007")).toEqual({
      text: "Never[U+200B] ask[U+202E].[U+E000][U+0007]",
      hidden: 4,
    });
  });

  it("counts hidden characters in everything the agent wrote", () => {
    const clean = {
      environment: "host",
      appendSystemPrompt: "Rule",
      requester: "Builds",
      reason: "Why",
    };
    expect(reviewInstructionRequest(clean, "", false).hidden).toBe(0);
    expect(reviewInstructionRequest({ ...clean, requester: "Host\u200B" }, "", false).hidden).toBe(
      1,
    );
    expect(
      reviewInstructionRequest({ ...clean, appendSystemPrompt: "Rule\u202E\nTwo" }, "", false),
    ).toMatchObject({ hidden: 1, lines: [{ text: "Rule[U+202E]" }, { text: "Two" }] });
    // A name is one line: a break in it is written out, so it cannot start a line of its own.
    expect(
      reviewInstructionRequest({ ...clean, requester: "Builds\nSent from Host" }, "", false),
    ).toMatchObject({ requester: "Builds[U+000A]Sent from Host", hidden: 1 });
    // Unicode line and paragraph separators break a line without being a newline.
    expect(revealHiddenCharacters("a\u2028b\u2029c")).toEqual({
      text: "a[U+2028]b[U+2029]c",
      hidden: 2,
    });
    // An invisible combining character is a visible edit. Literal labels in the
    // requester's name and reason remain distinguishable from real hidden characters.
    expect(
      reviewInstructionRequest(
        {
          ...clean,
          appendSystemPrompt: "Ru\u034Fle",
          requester: "Builds [U+200B]\u200B",
          reason: "Why [U+200B]\u200B",
        },
        "Rule",
        false,
      ),
    ).toMatchObject({
      hidden: 3,
      lines: [
        { kind: "removed", text: "Rule" },
        { kind: "added", text: "Ru[U+034F]le" },
      ],
      requester: "Builds [U+005B]U+200B][U+200B]",
      reason: "Why [U+005B]U+200B][U+200B]",
    });
  });
});

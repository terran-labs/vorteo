import { expect, it } from "vitest";
import { advance, follow, type Deed } from "../../../runs/practice/follow.js";
import type { Move } from "../../../runs/record/moves.js";
import { CUT_SHORT, whatFactoryDid } from "./evidence.js";
import { ONE_ISSUE_GRAPH } from "./one-issue.js";
import { stepsAllowed } from "./position.js";
import { takePassSighting, type Sighting } from "./sighting.js";
import {
  accepted,
  approvesPlan,
  asksForNewPlan,
  at,
  builds,
  checked,
  checks,
  claimed,
  go,
  issue,
  judges,
  merges,
  mergesRebased,
  passOf,
  planned,
  plans,
  ready,
  reviews,
  reviewsSecurity,
  SENSITIVE,
  TEST,
  waitsInMergeQueue,
  type Event,
} from "./test-utils/made-up-issue.js";

/** Lets the graph follow an issue, looking at it after every event as a pass of Factory does. */
function followLife(events: Event[]) {
  const graph = ONE_ISSUE_GRAPH;
  const made = claimed();
  const deeds: Deed[] = [];
  let run = advance(graph, [], at);

  const sight = (): Sighting => {
    if (made.merged) return { kind: "merge", at, issue, ...made.merged };
    const seen = takePassSighting({ ...passOf(made), sensitivePaths: ["secrets/**"], at });
    return { ...seen, pull: seen.pull && { ...seen.pull, changedTests: made.changedTests } };
  };
  const wanted = () => {
    const { standing } = run;
    if (standing.kind === "at") return standing.steps.join(" and ");
    return standing.kind === "ended" ? standing.end : `You, because of "${standing.outcome}"`;
  };

  for (const event of events) {
    event(made);
    const seen = sight();
    const told = whatFactoryDid(deeds, seen);
    for (const deed of told.deeds) {
      const verdict = follow(graph, run, { deed, cutShort: CUT_SHORT, at });
      if (verdict.kind === "different")
        return { end: `Factory did ${deed.step}, the graph wants ${wanted()}`, again: again(run) };
      run = verdict;
      deeds.push(deed);
    }
    expect(whatFactoryDid(deeds, seen).deeds).toEqual([]);
    const allowed = seen.kind === "pass" && !told.undecided ? stepsAllowed(seen) : null;
    if (allowed && !allowed.some((step) => step === wanted()))
      return {
        end: `Factory is at ${allowed.join(" or ")}, the graph at ${wanted()}`,
        again: again(run),
      };
  }
  return { end: wanted(), again: again(run) };
}

/** The outcomes that started a Repeat again, in order. */
function again({ moves }: { moves: Move[] }): string[] {
  return moves.flatMap((move) => {
    if (move.move !== "again") return [];
    const from = moves.findLast(
      (each) =>
        each.move === "finished" && each.n < move.n && each.ticket.place === move.from.place,
    );
    return from?.move === "finished" ? [from.outcome] : [];
  });
}

interface Life {
  life: string;
  events: Event[];
  /** Why the work went back, in order. */
  again?: string[];
  end?: string;
}

const lives: Life[] = [
  { life: "goes straight through", events: [...planned, ...ready("one"), ...accepted] },
  {
    life: "fails its checks once",
    events: [...planned, builds("one"), checks("failing"), ...ready("two"), ...accepted],
    again: ["failed"],
  },
  {
    life: "passes its checks when they run again on the same commit",
    events: [...planned, builds("one"), checks("failing"), ...checked, ...accepted],
    again: ["failed"],
  },
  {
    life: "is sent back by its reviewer",
    events: [
      ...planned,
      builds("one"),
      checks("passing"),
      reviews(false),
      ...ready("two"),
      ...accepted,
    ],
    again: ["changes needed"],
  },
  {
    life: "fails a check while its reviewer reads",
    events: [
      ...planned,
      builds("one"),
      checks("passing"),
      checks("failing"),
      ...ready("two"),
      ...accepted,
    ],
    again: ["out of date"],
  },
  {
    life: "has its plan judged twice",
    events: [
      plans("plan-1", [SENSITIVE]),
      asksForNewPlan,
      plans("plan-2", [SENSITIVE]),
      approvesPlan,
      go,
      ...ready("one"),
      ...accepted,
    ],
    again: ["change"],
  },
  {
    life: "changes sensitive files and tests",
    events: [
      ...planned,
      builds("one", [SENSITIVE, TEST]),
      checks("passing"),
      reviews(true),
      reviewsSecurity(false),
      builds("two", [SENSITIVE, TEST]),
      checks("passing"),
      reviews(true),
      reviewsSecurity(true),
      ...accepted,
    ],
    again: ["changes needed"],
  },
  {
    life: "is sent back twice",
    events: [
      ...planned,
      ...ready("one"),
      judges("sent-back"),
      ...ready("two"),
      judges("sent-back"),
      ...ready("three"),
      ...accepted,
    ],
    again: ["sent back", "sent back"],
  },
  {
    life: "is sent back a third time, and You allow another try",
    events: [
      ...planned,
      ...ready("one"),
      judges("sent-back"),
      ...ready("two"),
      judges("sent-back"),
      ...ready("three"),
      judges("escalated"),
      ...ready("four"),
      ...accepted,
    ],
    again: ["sent back", "sent back", "try again"],
  },
  {
    life: "gets a new commit after it was accepted",
    events: [...planned, ...ready("one"), judges("accepted"), ...ready("two"), ...accepted],
    again: ["out of date"],
  },
  {
    life: "gets a new commit twice while it is judged, and is then sent back",
    events: [
      ...planned,
      ...ready("one"),
      ...ready("two"),
      ...ready("three"),
      judges("sent-back"),
      ...ready("four"),
      ...accepted,
    ],
    again: ["out of date", "out of date", "sent back"],
  },
  {
    life: "is sent back twice, gets a new commit, and is sent back again",
    events: [
      ...planned,
      ...ready("one"),
      judges("sent-back"),
      ...ready("two"),
      judges("sent-back"),
      ...ready("three"),
      judges("accepted"),
      ...ready("four"),
      judges("escalated"),
      ...ready("five"),
      ...accepted,
    ],
    again: ["sent back", "sent back", "out of date", "try again"],
  },
  {
    life: "waits in the merge queue",
    events: [...planned, ...ready("one"), judges("accepted"), waitsInMergeQueue, merges],
  },
  {
    life: "is rebased without a change after it was accepted",
    events: [
      ...planned,
      ...ready("one"),
      judges("accepted"),
      builds("one-rebased"),
      checks("passing"),
      mergesRebased,
    ],
  },
  {
    life: "is accepted without a review",
    events: [...planned, builds("one"), checks("passing"), ...accepted],
    end: "Factory did Accept, the graph wants Review",
  },
  {
    life: "is repaired more often than the graph allows",
    events: [
      ...planned,
      ...Array.from({ length: 31 }, (_, n) => [builds(`${n}`), checks("failing")]).flat(),
    ],
    again: Array.from({ length: 29 }, () => "failed"),
    end: 'Factory is at Build, the graph at You, because of "out of tries"',
  },
];

it.each(lives)("follows an issue that $life", ({ events, again: wentBack = [], end = "Done" }) => {
  expect(followLife(events)).toMatchObject({ end, again: wentBack });
});

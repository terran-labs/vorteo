import {
  DONE_END,
  RESERVED_OUTCOMES,
  isTrouble,
  normalOutcomes,
  type GraphChoose,
  type GraphItem,
  type GraphRepeat,
  type GraphTogether,
  type GraphStep,
  type SavedGraph,
} from "./schema.js";
import { inspectSignalTarget } from "./signal.js";

export interface GraphCheckContext {
  lookupGraph(id: string): SavedGraph | undefined;
  /** The outermost graph is level one. */
  maxDepth?: number;
  actions: ReadonlySet<string>;
}

export interface GraphProblem {
  rule: `C${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15}` | "K2" | "T6";
  place: string;
  reason: string;
}

interface RepeatState {
  parallelDepth: number;
  hasAgain: boolean;
  canExhaust: boolean;
}

interface Scope {
  place: string;
  container: "graph" | "path" | "repeat" | "side" | "for-each";
  above: GraphStep[];
  /** Entry aliases bound by enclosing For each shapes on this path. */
  bound: ReadonlySet<string>;
  repeat: RepeatState | null;
  parallelDepth: number;
  reachable: boolean;
  nextChoose: GraphChoose | undefined;
}

interface Outcomes {
  normal: Set<string>;
  possible: Set<string>;
  again: Set<string>;
}

interface Flow {
  continues: boolean;
  source: Outcomes | null;
}

function endsAtEnd(items: GraphItem[]): boolean {
  const last = items.at(-1);
  if (last?.kind === "end") return true;
  return last?.kind === "choose" && allPathsEnd(last);
}

function allPathsEnd(choose: GraphChoose): boolean {
  return choose.paths.length > 0 && choose.paths.every((path) => endsAtEnd(path.items));
}

function troubleFor(step: GraphStep): string[] {
  const { doer } = step;
  if (doer.by === "you" || doer.by === "graph") return [];
  if (doer.by === "command") {
    const waitWithoutLimit = doer.command.kind === "wait" && step.timeLimitMinutes === null;
    if (waitWithoutLimit || doer.command.kind === "change") return ["failed"];
  }
  return ["failed", "timed out"];
}

/** Check a parsed graph and the saved graphs it calls, without executing any step. */
export function checkGraph(graph: SavedGraph, context: GraphCheckContext): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const maxDepth = context.maxDepth ?? 3;

  /** The ends of each called graph, by the graphs that lead to it. */
  const endsOfCalled = new Map<string, Set<string>>();

  /**
   * A graph that many steps call is walked once for each way that leads to it, and its problems
   * are told at the first of those steps. Walked again for every step, a graph that calls a
   * second a thousand times, which calls a third as often, would hold up the daemon for minutes.
   */
  function inspectCalled(called: SavedGraph, chain: string[], root: string): Set<string> {
    const way = [...chain, called.id].join("/");
    const ends = endsOfCalled.get(way) ?? inspect(called, chain, root);
    endsOfCalled.set(way, ends);
    return new Set(ends);
  }

  function inspect(current: SavedGraph, ancestors: string[], root: string): Set<string> {
    const chain = [...ancestors, current.id];
    const ends = new Set<string>();

    function report(rule: GraphProblem["rule"], place: string, reason: string): void {
      problems.push({ rule, place, reason });
    }

    /** What a check, a wait and You report is fixed, so a graph cannot count on more. */
    function checkReported({ doer, outcomes, gives }: GraphStep, place: string): void {
      const kind = doer.by === "command" ? doer.command.kind : null;
      const onlyPasses = kind === "check" || kind === "wait";
      if (onlyPasses && outcomes.some((word) => word !== "passed")) {
        report(
          "C3",
          place,
          `A ${kind} has only one normal outcome. Leave its outcomes empty to use "passed".`,
        );
      }
      if (gives.length && (onlyPasses || doer.by === "you")) {
        report("C15", place, "Only a step that reports values can give them. Leave gives empty.");
      }
    }

    function checkCommand(
      { command, retries }: Extract<GraphStep["doer"], { by: "command" }>,
      scope: Scope,
      hasWorktree: boolean,
    ): void {
      const { place, above, bound } = scope;
      if (command.kind === "change" && retries !== 0) {
        report("K2", place, "Set retries to zero for a change command.");
      }
      if (command.kind === "wait") {
        const target = inspectSignalTarget(command);
        if (!target.valid) {
          report(
            "T6",
            place,
            target.reason ?? `Nothing can be waited for by the target "${command.target}".`,
          );
        }
        for (const name of target.references) {
          if (!bound.has(name) && !above.some((prior) => prior.gives.includes(name))) {
            report("C15", place, `An earlier step on this path must give the value "${name}".`);
          }
        }
      }
      if (command.kind === "action" && !context.actions.has(command.action)) {
        report("C3", place, `Unknown action "${command.action}". Choose an available action.`);
      }
      if (command.kind === "action" && command.action === "merge" && !hasWorktree) {
        report(
          "C13",
          place,
          "Merge requires a graph that changes files and must run outside parallel sides.",
        );
      }
    }

    function checkDoer(step: GraphStep, scope: Scope): string[] {
      const { doer } = step;
      const { place, parallelDepth, above } = scope;
      const hasWorktree = current.changesFiles && parallelDepth === 0;
      if (doer.by === "agent-profile" && doer.otherAccountThan !== null) {
        const found = above.some(
          (prior) => prior.name === doer.otherAccountThan && prior.doer.by === "agent-profile",
        );
        if (!found) {
          report(
            "C15",
            place,
            `"${doer.otherAccountThan}" must name an earlier agent profile step on this path.`,
          );
        }
      }
      if (doer.by === "command") checkCommand(doer, scope, hasWorktree);
      if (doer.by !== "graph") return troubleFor(step);
      if (step.outcomes.some((word) => word !== DONE_END)) {
        report(
          "C3",
          place,
          "An inner graph has only one normal outcome. Leave its outcomes empty to use Done.",
        );
      }
      if (doer.sharesWorktree && !hasWorktree) {
        report(
          "C12",
          place,
          "Only share a worktree outside parallel sides in a graph that changes files.",
        );
      }
      if (chain.includes(doer.graph)) {
        report("C9", place, `Calling "${doer.graph}" would make the graph call itself.`);
        return [];
      }
      if (chain.length >= maxDepth) {
        report(
          "C9",
          place,
          `Calling "${doer.graph}" would exceed the limit of ${maxDepth} graph levels.`,
        );
        return [];
      }
      const child = context.lookupGraph(doer.graph);
      if (!child) {
        report("C9", place, `Saved graph "${doer.graph}" was not found.`);
        return [];
      }
      const childEnds = inspectCalled(child, chain, `${place}.graph(${child.id})`);
      childEnds.delete(DONE_END);
      // Stopping an inner run does not require an explicit end in its outline.
      childEnds.add("Stopped");
      return [...childEnds];
    }

    function checkAgain(step: GraphStep, scope: Scope, possible: Set<string>): void {
      if (!step.again.length) return;
      const { place, repeat, parallelDepth } = scope;
      if (!repeat) {
        report("C7", place, "Only a step inside a Repeat can start another try.");
      } else if (repeat.parallelDepth !== parallelDepth) {
        report("C6", place, "A parallel side cannot restart a Repeat outside that side.");
      } else if (step.again.some((word) => possible.has(word))) {
        repeat.hasAgain = true;
        if (scope.reachable && step.doer.by !== "you") repeat.canExhaust = true;
      }
    }

    function checkStep(step: GraphStep, scope: Scope): Outcomes {
      const { place, nextChoose } = scope;
      checkReported(step, place);
      const trouble = checkDoer(step, scope);
      const declared = new Set(normalOutcomes(step));
      const normal = step.doer.by === "graph" ? new Set([DONE_END]) : declared;
      const possible = new Set([...normal, ...trouble]);
      const again = new Set(step.again);
      if (declared.size < step.outcomes.length || again.size < step.again.length) {
        report("C10", place, "List each outcome and each again mark only once.");
      }
      for (const word of step.outcomes) {
        if (RESERVED_OUTCOMES.includes(word)) {
          report("C10", place, `"${word}" is reserved and cannot be a normal outcome.`);
        }
      }

      checkAgain(step, scope, possible);
      const change = step.doer.by === "command" && step.doer.command.kind === "change";
      for (const word of again) {
        if (change && isTrouble(word)) {
          report("C14", place, `A change command cannot run again after "${word}".`);
        }
        if (!possible.has(word)) {
          report("C10", place, `Cannot mark "${word}" again because this step cannot give it.`);
        }
        normal.delete(word);
        possible.delete(word);
      }
      if (normal.size === 0) {
        report("C2", place, "Leave at least one normal outcome without an again mark.");
      }
      if (normal.size > 1 && !nextChoose) {
        report("C1", place, "Add a Choose for the normal outcomes that do not start another try.");
      }
      scope.above.push(step);
      return { normal, possible, again };
    }

    // Each branch sees only the prefix before the shape. The next item sees all branches.
    function checkChoose(item: GraphChoose, scope: Scope, source: Outcomes | null): boolean {
      const { place, above } = scope;
      if (!source) {
        report("C3", place, "Place Choose directly after a step or a Repeat ending in a step.");
      }
      const seen = new Set<string>();
      const prefix = above.length;
      let continues = false;
      for (const [index, path] of item.paths.entries()) {
        const location = `${place}.paths[${index}]`;
        const word = path.outcome;
        if (seen.has(word)) report("C3", location, `Choose has more than one path for "${word}".`);
        seen.add(word);
        if (source?.again.has(word)) {
          report("C10", location, `"${word}" starts another try and cannot have a path.`);
        }
        if (source && !source.possible.has(word)) {
          report("C3", location, `The item above cannot finish with "${word}".`);
        }
        const local = above.slice(0, prefix);
        const reachable = scope.reachable && !!source?.possible.has(word);
        const flow = walk(path.items, {
          ...scope,
          place: location,
          above: local,
          reachable,
          container: "path",
        });
        above.push(...local.slice(prefix));
        continues ||= flow.continues;
      }
      if (source) {
        for (const word of source.normal) {
          if (seen.has(word)) continue;
          report("C3", place, `Add a path for "${word}".`);
          if (source.normal.size > 1) report("C1", place, `The step needs a path for "${word}".`);
        }
      }
      return continues;
    }

    function checkTogether(item: GraphTogether, scope: Scope): boolean {
      const { place, above } = scope;
      if (item.sides.length < 2) report("C6", place, "A Together needs at least two sides.");
      const prefix = above.length;
      let continues = scope.reachable;
      for (const [index, side] of item.sides.entries()) {
        const location = `${place}.sides[${index}]`;
        if (!side.items.length) report("C6", location, "Each side of a Together needs an item.");
        const local = above.slice(0, prefix);
        const flow = walk(side.items, {
          ...scope,
          place: location,
          above: local,
          container: "side",
          parallelDepth: scope.parallelDepth + 1,
        });
        above.push(...local.slice(prefix));
        continues &&= flow.continues;
      }
      return continues;
    }

    function checkRepeat(item: GraphRepeat, scope: Scope): Flow {
      const { place, parallelDepth } = scope;
      const repeat: RepeatState = { hasAgain: false, canExhaust: false, parallelDepth };
      const body = walk(item.items, { ...scope, container: "repeat", repeat });
      if (!item.items.length) report("C5", place, "A Repeat needs at least one item.");
      if (!Number.isInteger(item.tryLimit) || item.tryLimit < 1) {
        report("C5", place, "Set the try limit to a positive whole number.");
      }
      if (!repeat.hasAgain) report("C5", place, "Mark at least one outcome again for this Repeat.");
      // A final shape never passes its own outcomes through another Repeat (M6).
      if (item.items.at(-1)?.kind !== "step") return { continues: body.continues, source: null };
      if (repeat.canExhaust && body.source && scope.nextChoose) {
        // Exhaustion before the last step cannot make that step's outcomes reachable.
        if (!body.continues) body.source.possible.clear();
        body.source.possible.add("out of tries");
        body.continues = true;
      }
      return body;
    }

    function checkEnd(scope: Scope, position: "last" | "earlier"): void {
      if (scope.parallelDepth > 0) report("C6", scope.place, "A parallel side cannot end the run.");
      if (position !== "last" || (scope.container !== "graph" && scope.container !== "path")) {
        report("C8", scope.place, "An end belongs at the bottom of a Choose path or the graph.");
      }
    }

    function walk(items: GraphItem[], scope: Scope): Flow {
      let continues = scope.reachable;
      let source: Outcomes | null = null;
      for (const [index, item] of items.entries()) {
        const place = `${scope.place}.items[${index}]`;
        const last = index === items.length - 1;
        const next = items[index + 1];
        let nextChoose = next?.kind === "choose" ? next : undefined;
        if (last && scope.container === "repeat" && item.kind === "step") {
          nextChoose = scope.nextChoose;
        }
        const here = { ...scope, place, reachable: continues, nextChoose };
        const previous = source;
        source = null;
        switch (item.kind) {
          case "step":
            source = checkStep(item, here);
            continues = continues && source.possible.size > 0;
            break;
          case "choose":
            if (!last && allPathsEnd(item)) {
              report("C4", place, "Nothing can follow a Choose whose paths all end the run.");
            }
            continues = checkChoose(item, here, previous);
            break;
          case "repeat":
            ({ continues, source } = checkRepeat(item, here));
            break;
          case "together":
            continues = checkTogether(item, here);
            break;
          case "for-each":
            if (!scope.above.some((step) => step.gives.includes(item.over))) {
              report(
                "C15",
                place,
                `An earlier step on this path must give the list "${item.over}".`,
              );
            }
            if (!item.items.length) {
              report("C6", place, "A for-each needs at least one item in its body.");
            }
            // The entry alias is local to the body and is not a list given by a step.
            walk(item.items, {
              ...here,
              bound: new Set([...scope.bound, item.as]),
              container: "for-each",
              parallelDepth: scope.parallelDepth + 1,
            });
            break;
          case "end":
            checkEnd(here, last ? "last" : "earlier");
            if (continues) ends.add(item.name);
            continues = false;
            break;
        }
      }
      return { continues, source };
    }

    if (!current.items.length) report("C8", root, "Add at least one item to the graph.");
    const flow = walk(current.items, {
      place: root,
      container: "graph",
      above: [],
      bound: new Set(),
      repeat: null,
      parallelDepth: 0,
      reachable: true,
      nextChoose: undefined,
    });
    if (flow.continues) ends.add(DONE_END);
    if (!ends.has(DONE_END)) report("C11", root, "Provide at least one possible route to Done.");
    return ends;
  }

  inspect(graph, [], graph.id);
  return problems;
}

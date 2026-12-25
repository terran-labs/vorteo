import type { GraphDraftProblem } from "@getpaseo/protocol/graphs";
import type { z } from "zod";
import type { GraphProblem } from "./checks.js";

/**
 * What is wrong with a draft, in the one shape and the one notation an app is told. The save
 * checks and the format each name a place in their own way.
 */

const LIST_PREFIX: Record<string, string> = { items: "", paths: "p:", sides: "s:" };

function segment(list: string, index: number | string): string {
  return `${LIST_PREFIX[list]}${index}`;
}

/** `ship.items[1].paths[0]` is `1.p:0`, and `ship` is null. */
function placeOf(checked: string): string | null {
  const found = checked.matchAll(/\.(items|paths|sides)\[(\d+)\]/gu);
  return Array.from(found, ([, list, index]) => segment(list, index)).join(".") || null;
}

export function problemOfCheck({ rule, place, reason }: GraphProblem): GraphDraftProblem {
  // `ship.items[0].graph(build).items[1]` is about item 1 of the graph that item 0 calls.
  const [own, ...called] = place.split(/\.graph\(([^)]*)\)/u);
  const inGraph = called.at(-2);
  return { place: placeOf(own), rule, reason, ...(inGraph === undefined ? {} : { inGraph }) };
}

export function problemsOfFormat({ issues }: z.ZodError): GraphDraftProblem[] {
  return issues.map(({ path, message }) => {
    const places: string[] = [];
    let at = 0;
    for (; at + 1 < path.length; at += 2) {
      const [list, index] = [path[at], path[at + 1]];
      if (typeof list !== "string" || !Object.hasOwn(LIST_PREFIX, list)) break;
      if (typeof index !== "number") break;
      places.push(segment(list, index));
    }
    const field = path.slice(at).findLast((part) => typeof part === "string");
    return {
      place: places.join(".") || null,
      ...(field === undefined ? {} : { field }),
      rule: "format",
      reason: message,
    };
  });
}

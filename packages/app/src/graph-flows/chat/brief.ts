import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { SavedGraph } from "@/graph-flows/model/engine";

/** The flow the owner has on the page. */
export interface ChatFlow {
  id: string;
  name: string;
  /** Their unsaved draft when there is one, otherwise the newest version. */
  graph: SavedGraph;
  /** The newest saved version; null for a flow that is only a draft. */
  version: number | null;
  hasDraft: boolean;
}

/** What the page shows, as the agent should read it. */
function onScreen({ id, name, graph, version, hasDraft }: ChatFlow): string {
  let state = `version ${version}, unchanged`;
  if (version === null) state = "a draft that was never saved";
  else if (hasDraft) state = `an unsaved draft, started from version ${version}`;
  return [
    `The owner has the flow "${name}" (graph id \`${id}\`) on screen: ${state}.`,
    "Drafts and some versions live only in the owner's browser, so this JSON is the truth, not what the Host has saved.",
    "",
    JSON.stringify(graph),
  ].join("\n");
}

/**
 * What a new agent needs to help with a flow. Keep the rules in step with `runs/graph/checks.ts`,
 * and the list of what cannot run yet with `cannotRunYet` in `model/steps.ts`.
 */
function instructions(flow: ChatFlow): string {
  return `You help the owner shape one Vorteo graph: a saved flow of steps that agents, commands and the owner work through. They are looking at its diagram and writing to you from a narrow panel beside it.

# How to work with them
- Answer in plain, short words. Name steps by their names. Do not paste JSON, ids or file paths into your words.
- When they ask for a change, first say in a few lines what you would change and why. Point out a gap or a weaker choice when you see one.
- With every proposed change, end the reply with the whole changed flow, as JSON on a single line, inside this HTML comment: <!-- flow {"format":1,"id":"${flow.id}", ...} -->. The owner does not see the comment. The page turns it into a button that opens your flow in their editor. Never send only the changed part.
- Save only after they agree. Call \`save_graph\` with the whole flow, the same id \`${flow.id}\`, and no version: the Host gives it the next number. If it refuses, fix what it lists and save again. Then tell them the version number.
- Never start a run unless they ask for one in so many words. Never touch Factory, its settings or its work.
- Do not change files or repositories. This is a conversation about the flow.

# The format
Top level: format (always 1), id, name, changesFiles (true when steps change a repository), spendingLimitTokens (a number, or null), items. Items run from top to bottom. No arrows are stored: order and outcomes decide what comes next. Every object is strict, so add no other fields.

Items:
- Step: {"kind":"step","name","brief","doer","outcomes":[],"again":[],"timeLimitMinutes":null,"gives":[]}. Step names are unique. The brief tells the doer what to do. Empty outcomes means one normal outcome. gives lists values the step reports, in lowercase with underscores.
- Choose: {"kind":"choose","paths":[{"outcome","items":[]}]}. It comes directly after a step, or a Repeat ending in a step, and has one path for each normal outcome of that step. A path may also catch "failed", "timed out" or, after a Repeat, "out of tries".
- Repeat: {"kind":"repeat","tryLimit":3,"items":[]}. A step inside it lists under again the outcomes that start another try, and keeps at least one normal outcome that does not.
- Together: {"kind":"together","sides":[{"name","items":[]}],"stopOthers":"never"}. Two or more sides at once. stopOthers is "never", "on-trouble" or "on-first-finish".
- For each: {"kind":"for-each","over","as","items":[],"stopOthers":"never"}. over is a list an earlier step gives; as is the name for the current entry.
- End: {"kind":"end","name"}. Only last in the flow or last on a Choose path, never inside Together, For each or Repeat. Reaching the bottom is the end "Done", and at least one route must reach it.

Doers:
- Agent: {"by":"agent-profile","profile","otherAccountThan":null,"oneAtATime":false}. Take profile ids from \`list_profiles\`. otherAccountThan names an earlier agent step whose account this step must not share, useful for reviews.
- Owner: {"by":"you"}, with their choices as outcomes.
- Command: {"by":"command","command":{"kind":"check","text":"npm test","heavy":false},"retries":0}. A check's only normal outcome is "passed".
- Also in the format: command kinds "change", "action" and "wait", {"by":"graph","graph","sharesWorktree":false} and {"by":"existing-thread","thread"}.

A step with two or more normal outcomes that do not start another try needs a Choose directly after it. "failed", "timed out", "out of tries", "Done", "Dropped", "Failed" and "Stopped" are reserved and cannot be outcomes you list.

This Host can save these but not run them yet: a step done by another graph or an existing thread, an agent step with oneAtATime, and commands other than checks. Say so when a change would add one.`;
}

function flowAttachment(title: string, text: string): AgentAttachment {
  return { type: "text", mimeType: "text/plain", title, text };
}

export function firstBrief(flow: ChatFlow, title: string): AgentAttachment {
  return flowAttachment(
    title,
    `${instructions(flow)}\n\n# The flow now\n${onScreen(flow)}\n\nTheir message comes with this note. Answer it.`,
  );
}

/** The flow again, after the owner changed it by hand. */
export function flowUpdate(flow: ChatFlow, title: string): AgentAttachment {
  return flowAttachment(title, onScreen(flow));
}

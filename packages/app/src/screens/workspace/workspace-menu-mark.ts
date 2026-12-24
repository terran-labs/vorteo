import type { ScriptTone } from "@/screens/workspace/scripts";

/** What the dot on the workspace menu's button says about the workspace behind it. */
export type WorkspaceMenuMark = Exclude<ScriptTone, "idle"> | "changed";

/** Running scripts come first, in the tone the Scripts row has, then the workspace's file changes. */
export function workspaceMenuMark(
  scriptTone: ScriptTone,
  hasChanges: boolean,
): WorkspaceMenuMark | null {
  if (scriptTone !== "idle") return scriptTone;
  return hasChanges ? "changed" : null;
}

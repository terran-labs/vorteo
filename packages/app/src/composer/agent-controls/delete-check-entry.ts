import type { AgentMode } from "@getpaseo/protocol/agent-types";

/**
 * "Bypass, no delete check" is an entry in the mode picker, not a mode. The thread stays in
 * Claude's Bypass mode and carries an owner-only mark (`deleteCheckOff`), so whatever copies a
 * thread's mode copies ordinary Bypass. This id never leaves the app.
 */
export const DELETE_CHECK_OFF_ENTRY = "bypassPermissions#deleteCheckOff";
export const BYPASS_MODE = "bypassPermissions";

/** A picker entry whose description is shown under its name; other modes show the name alone. */
export type AgentModeEntry = AgentMode & { showDescription?: boolean };

/** The mode the thread runs in when this entry is chosen. */
export function modeIdOfEntry(id: string): string {
  return id === DELETE_CHECK_OFF_ENTRY ? BYPASS_MODE : id;
}

/** The picker's entries: ordinary Bypass with its true description, and the unchecked one after it. */
export function withDeleteCheckEntry(
  modes: AgentMode[],
  texts: { bypass: string; label: string; description: string },
): AgentModeEntry[] {
  return modes.flatMap((mode): AgentModeEntry[] =>
    mode.id === BYPASS_MODE
      ? [
          { ...mode, description: texts.bypass, showDescription: true },
          {
            ...mode,
            id: DELETE_CHECK_OFF_ENTRY,
            label: texts.label,
            description: texts.description,
            showDescription: true,
          },
        ]
      : [mode],
  );
}

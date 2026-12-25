import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import type { AgentMode, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { DELETE_CHECK_OFF_ENTRY, modeIdOfEntry } from "./delete-check-entry";

export function resolveNextAgentModeId({
  modeOptions,
  selectedMode,
}: {
  modeOptions: readonly AgentMode[];
  selectedMode: string | null | undefined;
}): string | null {
  // The shortcut never offers Bypass without its delete check; from there it goes on as from Bypass.
  const modes = modeOptions.filter((mode) => mode.id !== DELETE_CHECK_OFF_ENTRY);
  if (modes.length < 2) return null;

  const current = modeIdOfEntry(selectedMode ?? "");
  const selectedIndex = modes.findIndex((mode) => mode.id === current);
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const nextIndex = (currentIndex + 1) % modes.length;
  return modes[nextIndex]?.id ?? null;
}

export function resolveAgentControlsMode(agentControls?: DraftAgentControlsProps) {
  return agentControls ? "draft" : "ready";
}

export function resolveLiveAgentModes(input: {
  availableModes: AgentMode[];
  supportsDynamicModes: boolean;
  provider: string;
  snapshotEntries: ProviderSnapshotEntry[] | undefined;
}): AgentMode[] {
  if (input.availableModes.length > 0 || input.supportsDynamicModes) {
    return input.availableModes;
  }
  // Cached and stored agents omit session modes. Fixed-mode providers can use
  // the host's catalog until the session snapshot arrives; dynamic modes cannot.
  const entry = input.snapshotEntries?.find((candidate) => candidate.provider === input.provider);
  if (entry?.status !== "ready" || !entry.enabled) return input.availableModes;
  return entry.modes ?? input.availableModes;
}

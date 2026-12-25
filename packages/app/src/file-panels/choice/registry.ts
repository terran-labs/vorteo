import {
  buildPanelInstanceKey,
  type PanelInstanceIdentity,
} from "@/panels/panel-instance-attributes";
import type { FilePanel } from "../panels";
import type { FilePanelChoiceModel } from "./model";

type Choice = FilePanelChoiceModel<FilePanel>;

/**
 * The open file tabs' choice models, so tab chrome outside the pane (the tab's context menu)
 * reads and drives the same choice the pane renders. The Files tab can keep several files
 * mounted; the last model is the file it shows.
 */
const models = new Map<string, readonly Choice[]>();
const listeners = new Set<() => void>();

export function registerFilePanelChoice(
  identity: PanelInstanceIdentity,
  model: Choice,
): () => void {
  showFilePanelChoice(identity, model);
  return () => {
    const key = buildPanelInstanceKey(identity);
    const remaining = models.get(key)?.filter((candidate) => candidate !== model) ?? [];
    if (remaining.length > 0) models.set(key, remaining);
    else models.delete(key);
    notify();
  };
}

/** Makes this model the tab's choice, as when the Files tab returns to a file it kept. */
export function showFilePanelChoice(identity: PanelInstanceIdentity, model: Choice): void {
  const key = buildPanelInstanceKey(identity);
  const registered = models.get(key) ?? [];
  if (registered.at(-1) === model) return;
  models.set(key, [...registered.filter((candidate) => candidate !== model), model]);
  notify();
}

export function getFilePanelChoice(identity: PanelInstanceIdentity): Choice | null {
  return models.get(buildPanelInstanceKey(identity))?.at(-1) ?? null;
}

export function subscribeFilePanelChoices(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

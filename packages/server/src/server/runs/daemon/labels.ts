import type { Ticket } from "../record/moves.js";

/**
 * Labels that tie a thread to one start of one step. Only the daemon sets them, so a thread
 * cannot claim to be a step, and a restart finds a step's thread without keeping a second list.
 */
export const GRAPH_RUN_LABEL = "vorteo.graph-run";
export const GRAPH_TICKET_LABEL = "vorteo.graph-ticket";

const TICKET_LABEL = /^(?<place>[^/]+)\/(?<round>[1-9]\d*)\/(?<attempt>[1-9]\d*)$/u;

/** A place holds digits, letters, dots and colons, never a slash. */
export function ticketLabel(ticket: Ticket): string {
  return `${ticket.place}/${ticket.try}/${ticket.attempt}`;
}

/** Names one start of one step among all runs. */
export function stepKey(runId: string, ticket: Ticket): string {
  return `${runId}/${ticketLabel(ticket)}`;
}

/** The start that `stepKey` named. Null for any other text. */
export function stepOfKey(key: string): { runId: string; ticket: Ticket } | null {
  const slash = key.indexOf("/");
  const ticket = ticketOfLabel(key.slice(slash + 1));
  return slash > 0 && ticket ? { runId: key.slice(0, slash), ticket } : null;
}

/** The id of a message about a step. The same message made again after a crash has the same id. */
export function stepMessageId(runId: string, ticket: Ticket, part: string): string {
  return `graph-run:${stepKey(runId, ticket)}:${part}`;
}

export function ticketOfLabel(value: string | undefined): Ticket | null {
  const groups = value ? TICKET_LABEL.exec(value)?.groups : undefined;
  if (!groups) return null;
  return { place: groups.place, try: Number(groups.round), attempt: Number(groups.attempt) };
}

export function stepLabels(runId: string, ticket: Ticket): Record<string, string> {
  return { [GRAPH_RUN_LABEL]: runId, [GRAPH_TICKET_LABEL]: ticketLabel(ticket) };
}

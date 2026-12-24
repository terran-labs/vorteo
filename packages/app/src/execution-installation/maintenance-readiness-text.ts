/**
 * What the installation says about maintenance, in plain words. The coordinator sends these
 * sentences over the wire and older ones keep sending them, so they are reworded here. A
 * sentence this list does not know is shown exactly as sent: a new limit or fault is never lost.
 */
const PLAIN_READINESS: ReadonlyMap<string, string> = new Map([
  [
    "Routine updates and restarts are available through the tracked queue.",
    "Ready for routine updates and restarts.",
  ],
  [
    "Tracked coordinator maintenance and independent recovery are available.",
    "Ready for updates, with a separate recovery if one fails.",
  ],
  [
    "Update the Host to support authenticated coordinator submission and independent recovery.",
    "Not ready. Update the Host first: its version cannot yet prove who sent a request, or recover on its own from a failed update.",
  ],
  [
    "Fresh routine requests may be approved automatically. Current turns finish before dispatch.",
    "New routine requests can be approved for you. Current turns finish before the work starts.",
  ],
  [
    "An exact owner approval is required. Maintenance policy does not authorize this requester.",
    "You approve each request yourself. No permission above covers it.",
  ],
]);

export function plainReadiness(reason: string): string {
  return PLAIN_READINESS.get(reason) ?? reason;
}

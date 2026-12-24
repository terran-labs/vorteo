/**
 * A name an agent chose, such as its thread's title, for use inside one of Vorteo's own sentences:
 * without line breaks, so it cannot add a line that reads as Vorteo's.
 */
export function onOneLine(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

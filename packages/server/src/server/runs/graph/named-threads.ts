import type { SavedGraph } from "./schema.js";

/** Threads the graph gives a step to, by id or by title, as the graph writes them. */
export function threadsNamedIn(items: SavedGraph["items"]): string[] {
  return items.flatMap((item) => {
    if (item.kind === "step") {
      return item.doer.by === "existing-thread" ? [item.doer.thread] : [];
    }
    if (item.kind === "choose") return item.paths.flatMap((path) => threadsNamedIn(path.items));
    if (item.kind === "together") return item.sides.flatMap((side) => threadsNamedIn(side.items));
    return item.kind === "end" ? [] : threadsNamedIn(item.items);
  });
}

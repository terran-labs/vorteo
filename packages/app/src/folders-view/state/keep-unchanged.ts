/**
 * Hands back the previous object for every item that is still the same, and the previous array when
 * they all are, so an update redraws only what it changed. It decides nothing but identity: what it
 * returns always equals what it was given, also after a render that React threw away.
 */
export function createUnchangedKeeper<T>(rule: {
  keyOf: (item: T) => string;
  same: (previous: T, next: T) => boolean;
}): (next: readonly T[]) => T[] {
  let kept: T[] = [];
  let keptByKey = new Map<string, T>();
  return (next) => {
    const items = next.map((item) => {
      const previous = keptByKey.get(rule.keyOf(item));
      return previous !== undefined && rule.same(previous, item) ? previous : item;
    });
    if (items.length === kept.length && items.every((item, index) => item === kept[index])) {
      return kept;
    }
    kept = items;
    keptByKey = new Map(items.map((item) => [rule.keyOf(item), item]));
    return items;
  };
}

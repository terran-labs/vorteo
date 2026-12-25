import type { QueryClient } from "@tanstack/react-query";

/**
 * Lets any number of views follow one thing together, so that each change of it is asked about
 * once. The first to come starts it and the last to leave stops it. `Source` is what is followed,
 * such as the client of a host.
 */
export function createSharedFollow<Source>() {
  const byQueries = new WeakMap<QueryClient, Map<Source, { users: number; stop: () => void }>>();
  return (source: Source, queryClient: QueryClient, start: () => () => void): (() => void) => {
    const follows = byQueries.get(queryClient) ?? new Map();
    byQueries.set(queryClient, follows);
    const follow = follows.get(source) ?? { users: 0, stop: start() };
    follow.users += 1;
    follows.set(source, follow);
    return () => {
      follow.users -= 1;
      if (follow.users > 0) return;
      follows.delete(source);
      follow.stop();
    };
  };
}

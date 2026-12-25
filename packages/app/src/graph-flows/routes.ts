/** Every flow, anchored on one host's routes. */
export function flowsRoute(serverId: string) {
  return { pathname: "/h/[serverId]/flows" as const, params: { serverId } };
}

/** One flow in the editor. */
export function flowRoute(serverId: string, flowId: string) {
  return { pathname: "/h/[serverId]/flows/[flowId]" as const, params: { serverId, flowId } };
}

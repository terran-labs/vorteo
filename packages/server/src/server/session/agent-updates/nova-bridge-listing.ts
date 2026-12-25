import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../../messages.js";

type FetchAgentsRequest = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>;
type FetchAgentsPayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"];
type Listing = Pick<FetchAgentsPayload, "entries" | "pageInfo">;

/** The longest the bridge goes without a full list, measured from the start of the last one. */
const FULL_LIST_INTERVAL_MS = 5 * 60_000;
const BRIDGE_CLIENT_ID_PREFIX = "nova-bridge-";

/** One walk through the full list, and what the bridge was last sent about each thread. */
interface Walk {
  source: object;
  limit: number;
  startedAt: number;
  /** The page the bridge must ask for next; null once it has received the last one. */
  nextCursor: string | null;
  sent: Map<string, string>;
}

/** Everything the bridge compares, plus what tells a reader that a thread needs a look. */
function threadKey(agent: AgentSnapshotPayload): string {
  return JSON.stringify([
    agent.updatedAt,
    agent.status,
    agent.archivedAt ?? null,
    agent.workspaceId ?? null,
    agent.title,
    agent.attentionReason ?? null,
    agent.attentionTimestamp ?? null,
    agent.pendingPermissions.map((permission) => permission.id),
    (agent.questions ?? []).map((question) => [
      question.id,
      question.status,
      question.postponedAt ?? null,
    ]),
    (agent.tasks ?? []).map((task) => [task.id ?? task.text, task.status ?? task.completed]),
    agent.journal?.length ?? 0,
    agent.journal?.at(-1)?.id ?? null,
  ]);
}

/**
 * Exactly the request the bridge repeats. Any other field this Host knows disqualifies it. A field
 * it does not know is dropped by parsing before this runs, so it cannot ask for the full list.
 */
function isRepeatedRequest(request: FetchAgentsRequest): boolean {
  const { type: _type, requestId: _requestId, filter, page, ...others } = request;
  const { includeArchived, ...otherFilters } = filter ?? {};
  return (
    includeArchived === true &&
    page?.limit !== undefined &&
    [...Object.values(others), ...Object.values(otherFilters)].every((value) => value === undefined)
  );
}

/**
 * Installed Nova bridges read the whole thread directory, archived threads included, again five
 * seconds after each read ends. Once a socket has received the full list, this answers the repeat
 * with only the threads that changed since. The bridge skips unchanged threads and never reads a
 * missing one as removed, so it loses nothing.
 *
 * One instance belongs to one session and remembers only what that session's socket was sent, so
 * no caller can receive an answer shortened for another. Any doubt means the full list: another
 * socket, an unfinished list, another page size, overlapping reads, more changes than fit on one
 * page, or five minutes since the last full list.
 */
export class NovaBridgeListing {
  private walk: Walk | null = null;
  private latestRead = 0;

  constructor(
    private readonly clientId: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async answer(input: {
    request: FetchAgentsRequest;
    clientType: string | undefined;
    source: object | undefined;
    list: (only?: (agent: AgentSnapshotPayload) => boolean) => Promise<Listing>;
  }): Promise<Listing> {
    const { request, clientType, source, list } = input;
    const limit = request.page?.limit;
    // The installation's restart check sends this same request and must see every running thread,
    // so the request alone never qualifies.
    if (
      !source ||
      limit === undefined ||
      clientType !== "mcp" ||
      !this.clientId.startsWith(BRIDGE_CLIENT_ID_PREFIX) ||
      !isRepeatedRequest(request)
    ) {
      return list();
    }

    const read = ++this.latestRead;
    const startedAt = this.now();
    const previous = this.walk;
    // Until this answer is complete, nothing counts as received. A read that starts meanwhile
    // finds no walk and gets the full list, and this one then leaves no record behind.
    this.walk = null;
    const known =
      previous && previous.source === source && previous.limit === limit ? previous : null;
    const cursor = request.page?.cursor;

    if (!cursor && known?.nextCursor === null) {
      const age = startedAt - known.startedAt;
      if (age >= 0 && age < FULL_LIST_INTERVAL_MS) {
        const changed = await list((agent) => known.sent.get(agent.id) !== threadKey(agent));
        if (!changed.pageInfo.hasMore) return this.remember(read, known, changed);
      }
    }

    const page = await list();
    if (!cursor) {
      return this.remember(
        read,
        { source, limit, startedAt, nextCursor: null, sent: new Map() },
        page,
      );
    }
    return known?.nextCursor === cursor ? this.remember(read, known, page) : page;
  }

  private remember(read: number, walk: Walk, listing: Listing): Listing {
    if (read !== this.latestRead) return listing;
    for (const { agent } of listing.entries) walk.sent.set(agent.id, threadKey(agent));
    walk.nextCursor = listing.pageInfo.hasMore ? listing.pageInfo.nextCursor : null;
    this.walk = walk;
    return listing;
  }
}

import {
  SHARE_ACCESS_DENIED,
  type Person,
  type PlaceRef,
  type ShareCapability,
} from "@getpaseo/protocol/sharing";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "../messages.js";
import {
  personInboundTargets,
  personOperationRule,
  personOutboundRule,
  personOutboundTargets,
  requiredPersonCapability,
  satisfiesPersonConstraints,
} from "./person-operations.js";
import type { SharingPolicy } from "./policy.js";

/**
 * The single decision point for a person session (docs/sharing.md, "Enforcement",
 * item 3). The session asks it before any handler runs and before any message leaves.
 * It keeps no authority: every decision reads the sharing state again, so a revoked
 * grant, a disabled person or ended sign-ins take effect on the next message. The one
 * thing it remembers is which threads and workspaces it has shown this session, so it
 * can tell the person when one of them goes away and stay silent about any other ID.
 * Once a removal is on its way the ID is forgotten, so it is announced one time.
 */

/** The sharing state one decision is made against. */
export interface PersonSessionView {
  policy: SharingPolicy;
  /** The people of the same snapshot the policy was built from. */
  persons: readonly Person[];
}

export interface PersonSessionGuardOptions {
  personId: string;
  /** When this session signed in. Sign-ins ended at or after this moment close it. */
  signedInAt: Date;
  /** Called on every decision and never cached. */
  current: () => PersonSessionView;
}

export interface PersonInboundAllowed {
  allowed: true;
  /**
   * True for timeline reads: the handler must answer from a live, saved or retained
   * timeline and refuse instead of resuming the thread through its provider.
   */
  passiveTimelineOnly: boolean;
  /**
   * True for the two directory listings: the handler must not answer. The wiring
   * sends the complete, unpaged listing through `projectOutbound`, which keeps what
   * this person can read.
   */
  personDirectory: boolean;
}

/**
 * The only refusal. An unknown thread, an unreadable thread, a forbidden operation and
 * a signed-out person all get this one value, so a refusal reveals nothing.
 */
export interface PersonInboundRefused {
  allowed: false;
  error: typeof SHARE_ACCESS_DENIED;
}

export type PersonInboundDecision = PersonInboundAllowed | PersonInboundRefused;

const REFUSED: PersonInboundRefused = Object.freeze({ allowed: false, error: SHARE_ACCESS_DENIED });

/** What a person sees when a handler fails. Handler errors are written for the owner. */
export const PERSON_REQUEST_FAILED = "request_failed";

/**
 * The one group every shared workspace and thread is listed under. A person is never
 * shown the owner's projects or the spaces above what they can read, so a workspace
 * inside a space they cannot read looks exactly like one shared on its own.
 */
export const PERSON_GROUP_ID = "shared";
export const PERSON_GROUP_NAME = "Shared with you";
/** Stands in for the provider, which would name the owner's vendor or account. */
export const PERSON_PROVIDER = "shared";

type RpcError = Extract<SessionOutboundMessage, { type: "rpc_error" }>;
type AgentStream = Extract<SessionOutboundMessage, { type: "agent_stream" }>;
type StreamEvent = AgentStream["payload"]["event"];
type TimelineEntry = Extract<
  SessionOutboundMessage,
  { type: "fetch_agent_timeline_response" }
>["payload"]["entries"][number];
type TimelineItem = TimelineEntry["item"];
type ToolDetail = Extract<TimelineItem, { type: "tool_call" }>["detail"];
type TimelineTask = Extract<TimelineItem, { type: "todo" }>["items"][number];
type AgentUpdate = Extract<SessionOutboundMessage, { type: "agent_update" }>;
type WorkspaceUpdate = Extract<SessionOutboundMessage, { type: "workspace_update" }>;
type AgentsResponse = Extract<SessionOutboundMessage, { type: "fetch_agents_response" }>;
type AgentDirectoryEntry = AgentsResponse["payload"]["entries"][number];
type DirectoryPage = AgentsResponse["payload"]["pageInfo"];

/** Thread and workspace IDs to compare between two policies. */
export interface PlaceCandidates {
  threadIds: Iterable<string>;
  workspaceIds: Iterable<string>;
}

/** What one person gained and lost between two policies, by exact ID. */
export interface PersonVisibilityDelta {
  addedThreadIds: string[];
  removedThreadIds: string[];
  addedWorkspaceIds: string[];
  removedWorkspaceIds: string[];
}

/** The answer to send for a refused request; null when the request carries no request ID. */
export function accessDeniedReply(message: SessionInboundMessage): RpcError | null {
  if (!("requestId" in message) || typeof message.requestId !== "string") return null;
  return {
    type: "rpc_error",
    payload: {
      requestId: message.requestId,
      requestType: message.type,
      error: SHARE_ACCESS_DENIED,
      code: SHARE_ACCESS_DENIED,
    },
  };
}

export class PersonSessionGuard {
  // Every ID here was readable when it was added, so naming it again reveals nothing.
  private readonly shownThreads = new Set<string>();
  private readonly shownWorkspaces = new Set<string>();
  // Shown IDs whose removal is being delivered. The wiring asks about one removal
  // several times and sends it to each open listing, so the ID stays here, still
  // answerable, until the next policy change, and is then forgotten for good.
  private readonly leavingThreads = new Set<string>();
  private readonly leavingWorkspaces = new Set<string>();
  private leavingSince: SharingPolicy | null = null;

  constructor(private readonly options: PersonSessionGuardOptions) {}

  /** Decides one inbound message. Call it before any handler, resolver or lookup runs. */
  checkInbound(message: SessionInboundMessage): PersonInboundDecision {
    const view = this.options.current();
    if (!this.isSignedIn(view)) return REFUSED;
    if (!satisfiesPersonConstraints(message)) return REFUSED;
    const targets = personInboundTargets(message);
    if (!targets) return REFUSED;
    const rule = personOperationRule(message.type);
    const passiveTimelineOnly = rule.access === "at_place" && rule.passiveTimelineOnly;
    const personDirectory = rule.access === "at_place" && rule.personDirectory;
    if (targets.kind === "none" || targets.kind === "filtered")
      return { allowed: true, passiveTimelineOnly, personDirectory };

    const capability = requiredPersonCapability(message.type);
    if (!capability) return REFUSED;
    // The policy resolves a thread by its exact ID, so a prefix or a title the handler
    // would have resolved names no place here and is refused like any unknown thread.
    const places: PlaceRef[] =
      targets.kind === "agent"
        ? targets.ids.map((id) => ({ kind: "thread", id }))
        : [{ kind: "workspace", id: targets.id }];
    const holdsAll = places.every((place) => this.holds(view, place, capability));
    return holdsAll ? { allowed: true, passiveTimelineOnly, personDirectory } : REFUSED;
  }

  /**
   * Decides one outbound message: the message, a safe replacement, or null to drop it.
   * Every send path to a person's socket goes through here, including broadcasts.
   * Projecting its own result again gives the same answer, so the wiring may ask twice.
   */
  projectOutbound(message: SessionOutboundMessage): SessionOutboundMessage | null {
    const view = this.options.current();
    if (!this.isSignedIn(view)) return null;
    const rule = personOutboundRule(message.type);
    if (rule.delivery === "never" || rule.delivery === "projected") return null;
    if (rule.delivery === "directory") return this.projectDirectory(view, message);
    if (message.type === "rpc_error") return withoutHandlerText(message);
    if (rule.delivery === "reply") return message;

    const targets = personOutboundTargets(message);
    if (!targets) return null;
    const readsThreads = targets.agentIds.every((id) =>
      this.holds(view, { kind: "thread", id }, "thread.read"),
    );
    const readsWorkspaces = targets.workspaceIds.every((id) =>
      this.holds(view, { kind: "workspace", id }, "place.read"),
    );
    if (!readsThreads || !readsWorkspaces) return null;
    return projectReadable(message, (agent) => this.personThread(view, agent));
  }

  /**
   * What this person gained and lost between two policies, among the candidates. With
   * no candidates it checks what this session was shown, which finds every loss; the
   * wiring passes the daemon's thread and workspace IDs to find gains as well. An ID
   * the session was shown counts as visible before, whatever `before` says, so nothing
   * shown is ever left behind. A shown ID reported as removed is forgotten: a later
   * change of policy does not report it again.
   *
   * Call it when the sharing state changes. Send `visibilityRemovals` of the result,
   * and re-emit the ordinary upsert for each added ID; both go through `projectOutbound`.
   */
  visibilityDelta(
    before: SharingPolicy,
    after: SharingPolicy,
    candidates?: PlaceCandidates,
  ): PersonVisibilityDelta {
    const { personId } = this.options;
    if (after !== this.leavingSince) {
      // A new policy: the removals of the previous one were delivered.
      this.leavingThreads.clear();
      this.leavingWorkspaces.clear();
      this.leavingSince = after;
    }
    // Asked again about the same policy, the IDs already leaving are reported again.
    const threadIds = candidates?.threadIds ?? [...this.shownThreads, ...this.leavingThreads];
    const workspaceIds = candidates?.workspaceIds ?? [
      ...this.shownWorkspaces,
      ...this.leavingWorkspaces,
    ];
    const sides = { before, after };
    const threads = this.compare(
      threadIds,
      this.shownThreads,
      this.leavingThreads,
      (policy, id) =>
        policy.allows({ personId, place: { kind: "thread", id }, capability: THREAD_READ }),
      sides,
    );
    const workspaces = this.compare(
      workspaceIds,
      this.shownWorkspaces,
      this.leavingWorkspaces,
      (policy, id) =>
        policy.allows({ personId, place: { kind: "workspace", id }, capability: PLACE_READ }),
      sides,
    );
    return {
      addedThreadIds: threads.added,
      removedThreadIds: threads.removed,
      addedWorkspaceIds: workspaces.added,
      removedWorkspaceIds: workspaces.removed,
    };
  }

  /** One kind of place between two policies. A shown ID that is lost starts leaving. */
  private compare(
    ids: Iterable<string>,
    shown: Set<string>,
    leaving: Set<string>,
    reads: (policy: SharingPolicy, id: string) => boolean,
    sides: { before: SharingPolicy; after: SharingPolicy },
  ): { added: string[]; removed: string[] } {
    const added: string[] = [];
    const removed: string[] = [];
    for (const id of new Set(ids)) {
      const sawBefore = shown.has(id) || leaving.has(id) || reads(sides.before, id);
      const seesNow = reads(sides.after, id);
      if (sawBefore && !seesNow) {
        removed.push(id);
        if (shown.delete(id)) leaving.add(id);
      }
      if (!sawBefore && seesNow) added.push(id);
    }
    return { added, removed };
  }

  private readsThread(view: PersonSessionView, agent: AgentSnapshotPayload): boolean {
    // Internal agents are hidden from every listing, whatever the grants say.
    if (agent.internal === true) return false;
    return this.holds(view, { kind: "thread", id: agent.id }, THREAD_READ);
  }

  private readsWorkspace(view: PersonSessionView, workspace: WorkspaceDescriptorPayload): boolean {
    if (workspace.internal === true || workspace.background === true) return false;
    return this.holds(view, { kind: "workspace", id: workspace.id }, PLACE_READ);
  }

  /**
   * A thread for this person. Its workspace is named only when they can read that
   * workspace; a thread shared on its own carries none and belongs under the one
   * shared group, which every listed thread's placement names.
   */
  private personThread(view: PersonSessionView, agent: AgentSnapshotPayload): AgentSnapshotPayload {
    const { workspaceId } = agent;
    const readable =
      typeof workspaceId === "string" &&
      this.holds(view, { kind: "workspace", id: workspaceId }, PLACE_READ);
    return personThread(agent, readable ? workspaceId : undefined);
  }

  private showThread(id: string): void {
    this.shownThreads.add(id);
    this.leavingThreads.delete(id);
  }

  private showWorkspace(id: string): void {
    this.shownWorkspaces.add(id);
    this.leavingWorkspaces.delete(id);
  }

  /** True once for a shown ID and again until the next policy change; then never. */
  private leaves(shown: Set<string>, leaving: Set<string>, id: string): boolean {
    if (shown.delete(id)) leaving.add(id);
    return leaving.has(id);
  }

  /**
   * Lists and list changes. Entries are kept one by one and rebuilt from named fields.
   * Paging and sync counters are dropped: they describe the installation's whole
   * list, and a cursor is built from the last entry of a page, readable or not.
   */
  private projectDirectory(
    view: PersonSessionView,
    message: SessionOutboundMessage,
  ): SessionOutboundMessage | null {
    switch (message.type) {
      case "fetch_agents_response": {
        const { requestId, subscriptionId, entries, pageInfo } = message.payload;
        const kept: AgentDirectoryEntry[] = [];
        for (const { agent } of entries) {
          if (!this.readsThread(view, agent)) continue;
          this.showThread(agent.id);
          kept.push({ agent: this.personThread(view, agent), project: personPlacement() });
        }
        const payload = { requestId, subscriptionId, entries: kept, pageInfo: onePage(pageInfo) };
        return { type: message.type, payload };
      }
      case "fetch_workspaces_response": {
        const { requestId, subscriptionId, entries, pageInfo } = message.payload;
        const kept: WorkspaceDescriptorPayload[] = [];
        for (const workspace of entries) {
          if (!this.readsWorkspace(view, workspace)) continue;
          this.showWorkspace(workspace.id);
          kept.push(personWorkspace(workspace));
        }
        // Empty projects are the owner's grouping and are never listed.
        const payload = {
          requestId,
          subscriptionId,
          entries: kept,
          emptyProjects: [],
          pageInfo: onePage(pageInfo),
        };
        return { type: message.type, payload };
      }
      case "agent_update": {
        const update = message.payload;
        if (update.kind === "upsert" && this.readsThread(view, update.agent)) {
          this.showThread(update.agent.id);
          return threadUpsert(update.subscriptionId, this.personThread(view, update.agent));
        }
        // A removal, or a change that leaves the thread unreadable (it moved, or became
        // internal). Either way the person hears of it only if they were shown the thread.
        const agentId = update.kind === "upsert" ? update.agent.id : update.agentId;
        if (!this.leaves(this.shownThreads, this.leavingThreads, agentId)) return null;
        return threadRemoval(update.subscriptionId, agentId);
      }
      case "workspace_update": {
        const update = message.payload;
        if (update.kind === "upsert" && this.readsWorkspace(view, update.workspace)) {
          this.showWorkspace(update.workspace.id);
          return workspaceUpsert(update.subscriptionId, update.workspace);
        }
        const workspaceId = update.kind === "upsert" ? update.workspace.id : update.id;
        if (!this.leaves(this.shownWorkspaces, this.leavingWorkspaces, workspaceId)) return null;
        return workspaceRemoval(update.subscriptionId, workspaceId);
      }
      default:
        // A directory type nobody wrote a projection for stays closed.
        return null;
    }
  }

  private holds(view: PersonSessionView, place: PlaceRef, capability: ShareCapability): boolean {
    return view.policy.allows({ personId: this.options.personId, place, capability });
  }

  /** An enabled person whose sign-ins were not ended since this session signed in. */
  private isSignedIn(view: PersonSessionView): boolean {
    const matches = view.persons.filter((person) => person.id === this.options.personId);
    // No record, or an ambiguous one, is nobody.
    if (matches.length !== 1) return false;
    const [person] = matches;
    if (person.disabledAt !== null) return false;
    if (person.signInsEndedAt === null) return true;
    // An unparseable time compares false, so it refuses.
    return Date.parse(person.signInsEndedAt) < this.options.signedInAt.getTime();
  }
}

/**
 * Keeps the request ID and replaces everything a handler wrote. The guard's own
 * refusal keeps its meaning; every other error becomes one fixed text.
 */
function withoutHandlerText(message: RpcError): RpcError {
  const text =
    message.payload.code === SHARE_ACCESS_DENIED ? SHARE_ACCESS_DENIED : PERSON_REQUEST_FAILED;
  return {
    type: "rpc_error",
    payload: { requestId: message.payload.requestId, error: text, code: text },
  };
}

function fixedError(error: string | null): string | null {
  return error === null ? null : PERSON_REQUEST_FAILED;
}

const THREAD_READ: ShareCapability = "thread.read";
const PLACE_READ: ShareCapability = "place.read";

/**
 * A thread as a reader sees it in a list: identity, title, status, timestamps and the
 * workspace the caller found readable, if any. Built field by field, so a field added to the snapshot later
 * stays hidden until someone lists it here. The remaining fields are the ones the wire
 * schema requires, filled with values that say nothing: no Host path, provider,
 * model, mode, pending approval or session handle.
 */
function personThread(
  agent: AgentSnapshotPayload,
  readableWorkspaceId: string | undefined,
): AgentSnapshotPayload {
  return {
    id: agent.id,
    title: agent.title,
    status: agent.status,
    // Absent for a thread shared on its own: the ID alone would name a hidden workspace.
    ...(readableWorkspaceId === undefined ? {} : { workspaceId: readableWorkspaceId }),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    archivedAt: agent.archivedAt,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    attentionTimestamp: agent.attentionTimestamp,
    provider: PERSON_PROVIDER,
    cwd: "",
    model: null,
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    labels: {},
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
  };
}

/** The placement every listed thread carries: the one shared group and no checkout. */
function personPlacement(): AgentDirectoryEntry["project"] {
  return {
    projectKey: PERSON_GROUP_ID,
    projectName: PERSON_GROUP_NAME,
    workspaceName: null,
    checkout: {
      cwd: "",
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  };
}

/**
 * A workspace as a reader sees it: identity, name, status and timestamps, under the
 * one shared group. Built field by field like `personThread`. Paths, the project,
 * git and forge state, scripts, labels, pins and usage holds are not listed.
 */
function personWorkspace(workspace: WorkspaceDescriptorPayload): WorkspaceDescriptorPayload {
  return {
    id: workspace.id,
    name: workspace.name,
    title: workspace.title,
    status: workspace.status,
    statusEnteredAt: workspace.statusEnteredAt,
    activityAt: workspace.activityAt,
    createdAt: workspace.createdAt,
    lastUserMessageAt: workspace.lastUserMessageAt,
    archivingAt: workspace.archivingAt,
    projectId: PERSON_GROUP_ID,
    projectDisplayName: PERSON_GROUP_NAME,
    projectRootPath: "",
    workspaceDirectory: "",
    projectKind: "directory",
    workspaceKind: "directory",
    scripts: [],
    gitRuntime: null,
    githubRuntime: null,
  };
}

/**
 * The answer is one page with no cursor. `hasMore` with no cursor is how the person's
 * own listing says it left entries out at its cap; a page of the owner's list always
 * has a cursor when it has more, so its paging state never passes for that.
 */
function onePage(given: DirectoryPage): DirectoryPage {
  const cutAtCap = given.hasMore && given.nextCursor === null;
  return { nextCursor: null, prevCursor: null, hasMore: cutAtCap };
}

/** `thread` is already the person's version. It carries the shared group, like a listed one. */
function threadUpsert(
  subscriptionId: string | undefined,
  thread: AgentSnapshotPayload,
): AgentUpdate {
  return {
    type: "agent_update",
    payload: { subscriptionId, kind: "upsert", agent: thread, project: personPlacement() },
  };
}

function threadRemoval(subscriptionId: string | undefined, agentId: string): AgentUpdate {
  return { type: "agent_update", payload: { subscriptionId, kind: "remove", agentId } };
}

function workspaceUpsert(
  subscriptionId: string | undefined,
  workspace: WorkspaceDescriptorPayload,
): WorkspaceUpdate {
  return {
    type: "workspace_update",
    payload: { subscriptionId, kind: "upsert", workspace: personWorkspace(workspace) },
  };
}

function workspaceRemoval(subscriptionId: string | undefined, id: string): WorkspaceUpdate {
  return { type: "workspace_update", payload: { subscriptionId, kind: "remove", id } };
}

/**
 * The removals to send for what a person lost. They carry no subscription ID: emit
 * each through the owner of the matching directory subscription, which stamps its own.
 */
export function visibilityRemovals(delta: PersonVisibilityDelta): SessionOutboundMessage[] {
  return [
    ...delta.removedThreadIds.map((id) => threadRemoval(undefined, id)),
    ...delta.removedWorkspaceIds.map((id) => workspaceRemoval(undefined, id)),
  ];
}

/**
 * Removes what `thread.read` does not cover from a message the person may otherwise
 * read; null drops the message. Error strings are replaced throughout because handlers
 * wrote them for the owner and they can carry Host paths. `thread` gives the person's
 * version of a snapshot.
 */
function projectReadable(
  message: SessionOutboundMessage,
  thread: (agent: AgentSnapshotPayload) => AgentSnapshotPayload,
): SessionOutboundMessage | null {
  switch (message.type) {
    case "agent_stream":
      return projectStream(message);
    case "fetch_agent_response": {
      const { requestId, agent, error } = message.payload;
      // The owner's placement names their project and checkout; projects are not places.
      const payload = {
        requestId,
        agent: agent && thread(agent),
        project: agent && personPlacement(),
        error: fixedError(error),
      };
      return { type: message.type, payload };
    }
    case "fetch_agent_timeline_response": {
      const from = message.payload;
      const payload = {
        requestId: from.requestId,
        agentId: from.agentId,
        agent: from.agent && thread(from.agent),
        direction: from.direction,
        projection: from.projection,
        epoch: from.epoch,
        reset: from.reset,
        staleCursor: from.staleCursor,
        gap: from.gap,
        window: from.window,
        startCursor: from.startCursor,
        endCursor: from.endCursor,
        hasOlder: from.hasOlder,
        hasNewer: from.hasNewer,
        mergeWindow: from.mergeWindow,
        entries: from.entries.map(personTimelineEntry),
        error: fixedError(from.error),
      };
      return { type: message.type, payload };
    }
    // One case each: a shared body would widen the payload to the union of all three.
    case "agent.timeline.search.response": {
      const { requestId, agentId, epoch, locations, nextCursor, error } = message.payload;
      const payload = {
        requestId,
        agentId,
        epoch,
        locations: locations.map(({ seq, role, count }) => ({ seq, role, count })),
        nextCursor,
        error: fixedError(error),
      };
      return { type: message.type, payload };
    }
    case "agent.timeline.list_prompts.response": {
      const { requestId, agentId, epoch, prompts, error } = message.payload;
      const payload = {
        requestId,
        agentId,
        epoch,
        prompts: prompts.map(({ seq, timestamp, preview, origin }) => ({
          seq,
          timestamp,
          preview,
          origin,
        })),
        error: fixedError(error),
      };
      return { type: message.type, payload };
    }
    case "agent.checklist.get.response": {
      const { agentId, requestId, tasks, error } = message.payload;
      const payload = {
        agentId,
        requestId,
        tasks: tasks && tasks.map(personTask),
        error: fixedError(error),
      };
      return { type: message.type, payload };
    }
    case "agent_attention_required": {
      // The push text quotes the pending approval, and a guest's client never alerts.
      const { subscriptionId, agentId, reason, timestamp } = message.payload;
      const payload = { subscriptionId, agentId, reason, timestamp, shouldNotify: false };
      return { type: message.type, payload };
    }
    case "agent.timeline.replacement":
    case "agent.timeline.set_subscription.response":
      return message;
    default:
      // A readable type nobody wrote a projection for stays closed.
      return null;
  }
}

/** What a reader sees in place of an owner notice, an error or an item with no projection. */
const PERSON_NOTICE = "notice_hidden";
const PERSON_SWITCH_NOTICE = "session_changed";

/** One task as a reader sees it: its text and state, never its owner, notes or metadata. */
function personTask(task: TimelineTask): TimelineTask {
  return { text: task.text, completed: task.completed, status: task.status };
}

/**
 * A tool call's detail as a reader sees it, rebuilt from named fields per variant. What
 * the agent did is the shared content: commands, paths, queries, file text and output.
 * These do not leave: a sub-agent's provider session ID, the raw input and output of a
 * tool with no mapping (unshaped provider values, MCP tools included), the text of a
 * plain text detail, which providers use for the same unmapped tools, and a worktree
 * setup's path, commands and logs, which are the owner's install scripts talking.
 */
function personToolDetail(detail: ToolDetail): ToolDetail {
  switch (detail.type) {
    case "shell": {
      const { type, command, cwd, output, exitCode } = detail;
      return { type, command, cwd, output, exitCode };
    }
    case "read": {
      const { type, filePath, content, offset, limit } = detail;
      return { type, filePath, content, offset, limit };
    }
    case "edit": {
      const { type, filePath, oldString, newString, unifiedDiff } = detail;
      return { type, filePath, oldString, newString, unifiedDiff };
    }
    case "write":
      return { type: detail.type, filePath: detail.filePath, content: detail.content };
    case "search": {
      const { type, query, toolName, content, filePaths, webResults, annotations } = detail;
      const { numFiles, numMatches, truncated, mode } = detail;
      return {
        type,
        query,
        toolName,
        content,
        filePaths,
        webResults: webResults?.map(({ title, url }) => ({ title, url })),
        annotations,
        numFiles,
        numMatches,
        truncated,
        mode,
      };
    }
    case "fetch": {
      const { type, url, prompt, result, code, codeText } = detail;
      return { type, url, prompt, result, code, codeText };
    }
    case "worktree_setup":
      return {
        type: detail.type,
        worktreePath: "",
        branchName: detail.branchName,
        log: "",
        commands: [],
      };
    case "sub_agent": {
      const { type, subAgentType, description, log } = detail;
      const actions = detail.actions?.map(({ index, toolName, summary }) => ({
        index,
        toolName,
        summary,
      }));
      return { type, subAgentType, description, log, actions };
    }
    case "plain_text":
      // Providers file any tool they have no mapping for here, and a terminal's typed
      // input, so the text is as unshaped as an unknown tool's output. The label stays.
      return { type: detail.type, label: detail.label, icon: detail.icon };
    case "plan":
      return { type: detail.type, text: detail.text };
    default:
      // A tool with no mapping, and any variant nobody wrote a projection for.
      return { type: "unknown", input: null, output: null };
  }
}

/**
 * One timeline item as a reader sees it. Each kind is rebuilt from named fields, so a
 * field added to the schema later stays hidden until it is listed here. Message text,
 * reasoning and a tool call's name, state and detail are the content that was shared.
 * These do not leave: the model and profile names, tool call metadata and the other
 * agent's identity, a tool or turn error's text, a notice's text (written for the owner
 * and able to quote an account or a limit), a compaction's token count and summary, a
 * task's owner, description and metadata, and plugin data. A switch of account or model
 * and a plugin item become a fixed notice, which keeps the row and its position.
 */
function personTimelineItem(item: TimelineItem): TimelineItem {
  switch (item.type) {
    case "user_message":
      return { type: item.type, text: item.text, messageId: item.messageId, origin: item.origin };
    case "assistant_message":
      return { type: item.type, text: item.text, messageId: item.messageId };
    case "reasoning":
      return { type: item.type, text: item.text };
    case "tool_call": {
      const { type, callId, name } = item;
      const detail = personToolDetail(item.detail);
      if (item.status === "failed") {
        return { type, callId, name, detail, status: item.status, error: PERSON_REQUEST_FAILED };
      }
      return { type, callId, name, detail, status: item.status, error: null };
    }
    case "todo":
      return { type: item.type, items: item.items.map(personTask) };
    case "error":
      return { type: item.type, message: PERSON_REQUEST_FAILED };
    case "notification": {
      // The wiring projects twice, so a notice this function wrote keeps its fixed text.
      const message = item.message === PERSON_SWITCH_NOTICE ? item.message : PERSON_NOTICE;
      return { type: item.type, level: item.level, message };
    }
    case "compaction":
      return { type: item.type, status: item.status, trigger: item.trigger };
    case "profile_switch":
      return { type: "notification", level: "info", message: PERSON_SWITCH_NOTICE };
    default:
      // Plugin data, and any kind nobody wrote a projection for, stays closed.
      return { type: "notification", level: "info", message: PERSON_NOTICE };
  }
}

/** A saved timeline row: the projected item, its position, and no provider name. */
function personTimelineEntry(entry: TimelineEntry): TimelineEntry {
  return {
    provider: PERSON_PROVIDER,
    item: personTimelineItem(entry.item),
    turnId: entry.turnId,
    timestamp: entry.timestamp,
    seqStart: entry.seqStart,
    seqEnd: entry.seqEnd,
    sourceSeqRanges: entry.sourceSeqRanges,
    collapsed: entry.collapsed,
  };
}

/** What a canceled turn says. The owner's reason can quote an account or a limit. */
const PERSON_CANCEL_REASON = "canceled";

/**
 * One live event as a reader sees it, or null to drop it. Each event is rebuilt from
 * named fields, so a field added to the schema later stays hidden until it is listed
 * here. A reader keeps the turn boundaries and the timeline item; the provider name,
 * usage and cost, the provider's session ID, error text, error codes and diagnostics
 * do not leave. The timeline item is rebuilt by personTimelineItem.
 *
 * Tool approvals stay with the owner (docs/sharing.md, "What a capability does not
 * cover"). A person cannot answer one, so the request, with its tool input, suggested
 * permission rules and actions, and the owner's resolution are not delivered at all.
 * Attention events keep their reason but lose the push text, which quotes the pending
 * approval, and never ask this client to alert. No dropped event carries a timeline
 * sequence number, so the person's timeline has no gap.
 */
function personStreamEvent(event: StreamEvent): StreamEvent | null {
  const provider = PERSON_PROVIDER;
  switch (event.type) {
    case "turn_started":
      return { type: event.type, provider, turnId: event.turnId };
    case "turn_completed":
      return { type: event.type, provider, turnId: event.turnId };
    case "turn_failed":
      return { type: event.type, provider, turnId: event.turnId, error: PERSON_REQUEST_FAILED };
    case "turn_canceled":
      return { type: event.type, provider, turnId: event.turnId, reason: PERSON_CANCEL_REASON };
    case "timeline":
      return {
        type: event.type,
        provider,
        item: personTimelineItem(event.item),
        turnId: event.turnId,
      };
    case "attention_required": {
      const { type, reason, timestamp } = event;
      return { type, provider, reason, timestamp, shouldNotify: false };
    }
    // Only the provider's session ID and name: nothing for a reader.
    case "thread_started":
    case "permission_requested":
    case "permission_resolved":
      return null;
    default:
      // An event type nobody wrote a projection for stays closed.
      return null;
  }
}

function projectStream(message: AgentStream): AgentStream | null {
  const { subscriptionId, agentId, timestamp, seq, epoch } = message.payload;
  const event = personStreamEvent(message.payload.event);
  if (!event) return null;
  return { type: message.type, payload: { subscriptionId, agentId, event, timestamp, seq, epoch } };
}

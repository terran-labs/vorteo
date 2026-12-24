import {
  profileModels,
  resolveProfileNodeAccess,
  type AgentProfile,
  type ResolvedProfileNodeAccess,
} from "@getpaseo/protocol/agent-profile";
import { resolveProfileLineMode } from "@getpaseo/protocol/profile-permission-level";

/**
 * The review of open threads against the profiles assigned to them. Everything here is a pure
 * reading of what the Host already reports, so the same rules decide the list, the confirm text
 * and what a fix sends.
 */

export const BROWSER_FEATURE_ID = "chrome";

export interface NodePolicy {
  independent: boolean;
  shareWithWorkers: boolean;
}

/**
 * Whether a thread passes its Nodes to its workers. A stored choice always wins, so an explicit
 * Off stays Off. With no stored choice the Host decides: one that shares by default says so in
 * its capabilities, and an older one does not share.
 */
export function sharesNodesWithWorkers(
  policy: Pick<NodePolicy, "shareWithWorkers"> | null | undefined,
  hostSharesByDefault: boolean,
): boolean {
  return policy?.shareWithWorkers ?? hostSharesByDefault;
}

export interface CapabilityThread {
  id: string;
  serverId: string;
  title: string;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  modeId: string | null;
  /** The profile the Host reports for the thread; absent when it runs on its own settings. */
  profileId: string | null;
  profileName: string | null;
  /** The Host marks a thread whose model or effort no longer match its launch profile. */
  modifiedSinceLaunch: boolean;
  nodePolicy: NodePolicy | null;
  attachedNodeIds: string[];
  hostExcluded: boolean;
  primaryNodeId: string | null;
  /** Null when the thread's provider offers no browser here, or the thread is not loaded. */
  browserAccess: boolean | null;
  /** The thread whose Nodes bound this one; null for a thread that manages its own. */
  parentId: string | null;
  /** Created by another thread and since detached from it. */
  detached: boolean;
  /** A thread without tools holds no Nodes. */
  withoutTools: boolean;
  running: boolean;
}

export interface CapabilityContext {
  profiles: readonly AgentProfile[];
  registeredNodeIds: readonly string[];
  threads: ReadonlyMap<string, CapabilityThread>;
  hostSharesByDefault: boolean;
}

export type DifferenceField =
  | "profile"
  | "nodes"
  | "host"
  | "primary"
  | "sharing"
  | "browser"
  | "model"
  | "effort"
  | "permission"
  | "worker-links"
  | "instructions"
  | "skills"
  | "reserve"
  | "settings";

export interface Difference {
  field: DifferenceField;
  /** What the thread has, in the profile's terms; filled into owner-facing text by the view. */
  actual: string | null;
  expected: string | null;
  /** False where a running thread cannot safely be changed from here. */
  fixable: boolean;
}

export interface ThreadReview {
  thread: CapabilityThread;
  profile: AgentProfile | null;
  /** `missing`: the thread names a profile the installation no longer has. */
  profileState: "none" | "missing" | "found";
  /** Nodes the thread should hold: its profile's list plus those its parent shares. */
  expectedNodeIds: string[];
  /** Expected Nodes the thread lacks and can be given now. */
  missingNodeIds: string[];
  /** Expected Nodes the thread lacks because its parent thread does not hold them. */
  blockedNodeIds: string[];
  /** Nodes the thread holds that its profile's explicit list leaves out. */
  extraNodeIds: string[];
  /** Nodes the profile lists that are not registered on this Host. */
  unregisteredNodeIds: string[];
  sharesWithWorkers: boolean;
  managesOwnNodes: boolean;
  differences: Difference[];
  needsAttention: boolean;
}

export function findProfile(
  profiles: readonly AgentProfile[],
  profileId: string | null,
): AgentProfile | null {
  if (!profileId) return null;
  return (
    profiles.find((profile) => profile.id === profileId) ??
    profiles.find((profile) => profile.legacyIds?.includes(profileId)) ??
    null
  );
}

/** The Nodes the thread's ancestors let it hold; null when nothing bounds it. */
function ancestorBound(
  thread: CapabilityThread,
  threads: ReadonlyMap<string, CapabilityThread>,
): Set<string> | null {
  let bound: Set<string> | null = null;
  const visited = new Set<string>([thread.id]);
  let cursor = thread.parentId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = threads.get(cursor);
    if (!parent) break;
    const held: Set<string> = new Set(parent.attachedNodeIds);
    const current: Set<string> | null = bound;
    bound = current ? new Set([...current].filter((id: string) => held.has(id))) : held;
    cursor = parent.parentId;
  }
  return bound;
}

function browserExpectation(profile: AgentProfile, thread: CapabilityThread): boolean | null {
  const line =
    profileModels(profile).find((entry) => entry.model && entry.model === thread.model) ??
    profileModels(profile)[0];
  const value =
    line?.featureValues?.[BROWSER_FEATURE_ID] ?? profile.featureValues?.[BROWSER_FEATURE_ID];
  return typeof value === "boolean" ? value : null;
}

function settingDifferences(profile: AgentProfile, thread: CapabilityThread): Difference[] {
  const differences: Difference[] = [];
  const lines = profileModels(profile);
  const pinned = lines.filter((entry) => entry.model);
  const line = pinned.find((entry) => entry.model === thread.model);
  if (pinned.length > 0 && thread.model && !line) {
    differences.push({
      field: "model",
      actual: thread.model,
      expected: pinned.map((entry) => entry.model).join(", "),
      fixable: false,
    });
  }
  if (line?.thinkingOptionId && thread.thinkingOptionId !== line.thinkingOptionId) {
    differences.push({
      field: "effort",
      actual: thread.thinkingOptionId,
      expected: line.thinkingOptionId,
      fixable: false,
    });
  }
  const modeLine = line ?? (pinned.length === 0 ? lines[0] : undefined);
  if (modeLine && thread.modeId) {
    const mode = resolveProfileLineMode(profile, modeLine, thread.provider);
    if (mode.kind === "mode" && mode.modeId && mode.modeId !== thread.modeId) {
      differences.push({
        field: "permission",
        actual: thread.modeId,
        expected: mode.modeId,
        fixable: false,
      });
    }
  }
  if (differences.length === 0 && thread.modifiedSinceLaunch) {
    differences.push({ field: "model", actual: thread.model, expected: null, fixable: false });
  }
  return differences;
}

interface NodeReading {
  expected: string[];
  missing: string[];
  blocked: string[];
  extra: string[];
  unregistered: string[];
  differences: Difference[];
}

function expectedNodes(
  thread: CapabilityThread,
  access: ResolvedProfileNodeAccess | null,
  context: CapabilityContext,
): { expected: Set<string>; unregistered: string[] } {
  const registered = new Set(context.registeredNodeIds);
  const listed = access?.mode === "selected" ? access.nodeIds : [];
  const parent = thread.parentId ? context.threads.get(thread.parentId) : undefined;
  const parentShares =
    parent && sharesNodesWithWorkers(parent.nodePolicy, context.hostSharesByDefault);
  const inherited = parent && parentShares ? parent.attachedNodeIds : [];
  const expected = new Set<string>();
  const unregistered = listed.filter((id) => !registered.has(id));
  for (const id of [...listed, ...inherited]) if (registered.has(id)) expected.add(id);
  return { expected, unregistered };
}

function hostDifferences(
  access: ResolvedProfileNodeAccess | null,
  thread: CapabilityThread,
  context: CapabilityContext,
  bound: Set<string> | null,
): Difference[] {
  if (access?.mode !== "selected") return [];
  const differences: Difference[] = [];
  const hostExcluded = !access.includeMainHost;
  const hasNodes = thread.attachedNodeIds.length > 0;
  if (hostExcluded !== thread.hostExcluded && (!hostExcluded || hasNodes)) {
    differences.push({
      field: "host",
      actual: thread.hostExcluded ? "off" : "on",
      expected: hostExcluded ? "off" : "on",
      fixable: true,
    });
  }
  const primary = access.primaryNodeId ?? null;
  const known = primary !== null && context.registeredNodeIds.includes(primary);
  if (primary && known && thread.primaryNodeId !== primary) {
    differences.push({
      field: "primary",
      actual: thread.primaryNodeId,
      expected: primary,
      fixable: !bound || bound.has(primary),
    });
  }
  return differences;
}

function readNodes(
  thread: CapabilityThread,
  profile: AgentProfile | null,
  context: CapabilityContext,
): NodeReading {
  const reading: NodeReading = {
    expected: [],
    missing: [],
    blocked: [],
    extra: [],
    unregistered: [],
    differences: [],
  };
  if (thread.withoutTools) return reading;
  const attached = new Set(thread.attachedNodeIds);
  const access = profile?.nodeAccess ? resolveProfileNodeAccess(profile.nodeAccess) : null;
  const { expected, unregistered } = expectedNodes(thread, access, context);
  const bound = ancestorBound(thread, context.threads);
  const lacking = [...expected].filter((id) => !attached.has(id));
  reading.expected = [...expected];
  reading.unregistered = unregistered;
  reading.blocked = lacking.filter((id) => bound !== null && !bound.has(id));
  reading.missing = lacking.filter((id) => !reading.blocked.includes(id));
  // Only an explicit list says which Nodes a thread should not hold.
  reading.extra = access ? thread.attachedNodeIds.filter((id) => !expected.has(id)) : [];
  if (lacking.length + reading.extra.length > 0) {
    reading.differences.push({
      field: "nodes",
      actual: thread.attachedNodeIds.join(", ") || null,
      expected: reading.expected.join(", ") || null,
      fixable: reading.missing.length + reading.extra.length > 0,
    });
  }
  reading.differences.push(...hostDifferences(access, thread, context, bound));
  return reading;
}

export function reviewThread(thread: CapabilityThread, context: CapabilityContext): ThreadReview {
  const profile = findProfile(context.profiles, thread.profileId);
  let profileState: ThreadReview["profileState"] = "none";
  if (thread.profileId) profileState = profile ? "found" : "missing";
  const differences: Difference[] = [];
  if (profileState === "missing") {
    differences.push({
      field: "profile",
      actual: thread.profileName,
      expected: null,
      fixable: false,
    });
  }
  const nodes = readNodes(thread, profile, context);
  differences.push(...nodes.differences);
  const sharesWithWorkers = sharesNodesWithWorkers(thread.nodePolicy, context.hostSharesByDefault);
  if (!sharesWithWorkers && !thread.withoutTools) {
    differences.push({ field: "sharing", actual: "off", expected: "on", fixable: true });
  }
  if (profile) {
    const browser = browserExpectation(profile, thread);
    if (browser !== null && thread.browserAccess !== null && browser !== thread.browserAccess) {
      differences.push({
        field: "browser",
        actual: thread.browserAccess ? "on" : "off",
        expected: browser ? "on" : "off",
        fixable: true,
      });
    }
    differences.push(...settingDifferences(profile, thread));
  }
  return {
    thread,
    profile,
    profileState,
    expectedNodeIds: nodes.expected,
    missingNodeIds: nodes.missing,
    blockedNodeIds: nodes.blocked,
    extraNodeIds: nodes.extra,
    unregisteredNodeIds: nodes.unregistered,
    sharesWithWorkers,
    managesOwnNodes: thread.nodePolicy?.independent === true,
    differences,
    needsAttention: differences.length > 0,
  };
}

/** Parents before their workers, so a grant on a parent is in place when its worker is reached. */
export function reviewThreads(context: CapabilityContext): ThreadReview[] {
  const depth = (thread: CapabilityThread): number => {
    let count = 0;
    const visited = new Set<string>([thread.id]);
    let cursor = thread.parentId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      count += 1;
      cursor = context.threads.get(cursor)?.parentId ?? null;
    }
    return count;
  };
  return [...context.threads.values()]
    .map((thread) => ({ review: reviewThread(thread, context), depth: depth(thread) }))
    .sort((a, b) => a.depth - b.depth)
    .map((entry) => entry.review);
}

export type ReviewFilter = "attention" | "all";

export function filterReviews(
  reviews: readonly ThreadReview[],
  filter: ReviewFilter,
  missingNodeId: string | null,
): ThreadReview[] {
  return reviews.filter((review) => {
    if (missingNodeId) {
      return (
        !review.thread.withoutTools &&
        !review.thread.attachedNodeIds.includes(missingNodeId) &&
        (review.missingNodeIds.includes(missingNodeId) ||
          review.blockedNodeIds.includes(missingNodeId))
      );
    }
    return filter === "all" || review.needsAttention;
  });
}

export type FixKind = "grant-missing" | "match-profile" | "share" | "stop-sharing" | "browser";

export interface FixPlan {
  threadId: string;
  serverId: string;
  /** Present when the thread's Nodes, Host use or sharing change. */
  nodes?: {
    attachedNodeIds: string[];
    primaryNodeId: string | null;
    hostExcluded: boolean;
    /** Sent only when sharing is on afterwards, so a thread that never chose is not stored Off. */
    nodePolicy?: NodePolicy;
  };
  browserAccess?: boolean;
  /** Saved profile rules the Host re-applies to the thread, from its next message. */
  profileRules?: ProfileRules;
  changes: PlannedChange[];
}

/** The profile rules a Host can re-apply to a running thread without changing its model. */
export interface ProfileRules {
  workerLinks: boolean;
  instructions: boolean;
  skills: boolean;
  reserve: boolean;
}

/** What the Host reports changed between a thread's launch copy of its profile and the saved one. */
export interface ProfileRuleDrift extends ProfileRules {
  /** Default effort or permission level: reported, never changed from the review. */
  settings: boolean;
}

const RULE_FIELDS = ["worker-links", "instructions", "skills", "reserve"] as const;

/** Adds the Host's own drift report to a review. Rule drift is fixable; settings drift is not. */
export function withProfileRuleDrift(
  review: ThreadReview,
  drift: ProfileRuleDrift | undefined,
): ThreadReview {
  if (!drift) return review;
  const flags: Record<(typeof RULE_FIELDS)[number], boolean> = {
    "worker-links": drift.workerLinks,
    instructions: drift.instructions,
    skills: drift.skills,
    reserve: drift.reserve,
  };
  const added: Difference[] = RULE_FIELDS.filter((field) => flags[field]).map((field) => ({
    field,
    actual: null,
    expected: null,
    fixable: true,
  }));
  const settingsKnown = review.differences.some(
    (difference) => difference.field === "effort" || difference.field === "permission",
  );
  if (drift.settings && !settingsKnown) {
    added.push({ field: "settings", actual: null, expected: null, fixable: false });
  }
  if (added.length === 0) return review;
  return { ...review, differences: [...review.differences, ...added], needsAttention: true };
}

/** Nodes each profile lists now that it did not list before, by profile id. */
export function nodesAddedToProfiles(
  before: readonly AgentProfile[],
  after: readonly AgentProfile[],
): Map<string, string[]> {
  const listed = (profile: AgentProfile | undefined): string[] => {
    const access = profile?.nodeAccess ? resolveProfileNodeAccess(profile.nodeAccess) : null;
    return access?.mode === "selected" ? access.nodeIds : [];
  };
  const added = new Map<string, string[]>();
  for (const profile of after) {
    const previous = before.find((entry) => entry.id === profile.id);
    // A profile seen for the first time has no earlier list to compare with.
    if (!previous) continue;
    const had = new Set(listed(previous));
    const gained = listed(profile).filter((id) => !had.has(id));
    if (gained.length > 0) added.set(profile.id, gained);
  }
  return added;
}

/**
 * Grants for threads on a profile that just gained Nodes: only those Nodes, only where the thread
 * can hold them now, and never a Node the owner took off the thread before the profile changed.
 */
export function planFollowAddedNodes(
  reviews: readonly ThreadReview[],
  added: ReadonlyMap<string, readonly string[]>,
): FixPlan[] {
  const plans: FixPlan[] = [];
  for (const review of reviews) {
    const gained = review.profile ? (added.get(review.profile.id) ?? []) : [];
    const grant = review.missingNodeIds.filter((id) => gained.includes(id));
    if (grant.length === 0) continue;
    const plan = planFix({ ...review, missingNodeIds: grant }, "grant-missing");
    if (plan) plans.push(plan);
  }
  return plans;
}

export interface PlannedChange {
  kind:
    | "add-node"
    | "remove-node"
    | "host-on"
    | "host-off"
    | "primary"
    | "share-on"
    | "share-off"
    | "browser-on"
    | "browser-off"
    | "worker-links"
    | "instructions"
    | "skills"
    | "reserve";
  nodeId?: string;
}

interface PlanOptions {
  /** Removing Nodes is offered for one thread at a time, never in a bulk action. */
  removeExtraNodes?: boolean;
  /** Only a Host that keeps the thread on its profile can change browser access from here. */
  canSetBrowserAccess?: boolean;
  browserAccess?: boolean;
}

function resolvePrimary(
  attached: readonly string[],
  hostExcluded: boolean,
  wanted: string | null,
): string | null {
  if (wanted && attached.includes(wanted)) return wanted;
  return hostExcluded ? (attached[0] ?? null) : null;
}

interface Draft {
  attached: string[];
  hostExcluded: boolean;
  primary: string | null;
  share: boolean;
  browser?: boolean;
  rules?: ProfileRules;
  nodesTouched: boolean;
  changes: PlannedChange[];
}

function draftNodes(draft: Draft, review: ThreadReview, removeExtra: boolean): void {
  for (const nodeId of review.missingNodeIds) {
    draft.attached.push(nodeId);
    draft.changes.push({ kind: "add-node", nodeId });
  }
  const extra = removeExtra ? review.extraNodeIds : [];
  for (const nodeId of extra) {
    draft.attached = draft.attached.filter((id) => id !== nodeId);
    draft.changes.push({ kind: "remove-node", nodeId });
  }
  if (review.missingNodeIds.length + extra.length > 0) draft.nodesTouched = true;
}

function draftProfileSetting(draft: Draft, difference: Difference, options: PlanOptions): void {
  if (!difference.fixable) return;
  if (difference.field === "host") {
    draft.hostExcluded = difference.expected === "off";
    draft.changes.push({ kind: draft.hostExcluded ? "host-off" : "host-on" });
    draft.nodesTouched = true;
  }
  const primary = difference.field === "primary" ? difference.expected : null;
  if (primary && draft.attached.includes(primary)) {
    draft.primary = primary;
    draft.changes.push({ kind: "primary", nodeId: primary });
    draft.nodesTouched = true;
  }
  if (difference.field === "browser" && options.canSetBrowserAccess) {
    draft.browser = difference.expected === "on";
    draft.changes.push({ kind: draft.browser ? "browser-on" : "browser-off" });
  }
}

function draftProfileRules(draft: Draft, review: ThreadReview): void {
  const fields = new Set(
    review.differences
      .filter((difference) => difference.fixable)
      .map((difference) => difference.field),
  );
  const rules: ProfileRules = {
    workerLinks: fields.has("worker-links"),
    instructions: fields.has("instructions"),
    skills: fields.has("skills"),
    reserve: fields.has("reserve"),
  };
  for (const field of RULE_FIELDS) if (fields.has(field)) draft.changes.push({ kind: field });
  if (Object.values(rules).some(Boolean)) draft.rules = rules;
}

function draftSharing(draft: Draft, kind: FixKind, thread: CapabilityThread): void {
  const turnOn = (kind === "share" || kind === "match-profile") && !thread.withoutTools;
  if (turnOn && !draft.share) {
    draft.share = true;
    draft.changes.push({ kind: "share-on" });
    draft.nodesTouched = true;
  }
  if (kind === "stop-sharing" && draft.share) {
    draft.share = false;
    draft.changes.push({ kind: "share-off" });
    draft.nodesTouched = true;
  }
}

function draftBrowserChoice(draft: Draft, thread: CapabilityThread, wanted?: boolean): void {
  if (wanted === undefined || thread.browserAccess === null) return;
  if (thread.browserAccess === wanted) return;
  draft.browser = wanted;
  draft.changes.push({ kind: wanted ? "browser-on" : "browser-off" });
}

function draftedNodes(draft: Draft, review: ThreadReview): FixPlan["nodes"] {
  const { thread } = review;
  // A host-excluded thread needs a Node to run on.
  const hostExcluded = draft.hostExcluded && draft.attached.length > 0;
  // A thread that never chose keeps following its Host unless this fix changes sharing. A stored
  // On is sent again: older Hosts pass new Nodes to workers only with it.
  const storesPolicy =
    draft.share !== review.sharesWithWorkers || (draft.share && thread.nodePolicy !== null);
  return {
    attachedNodeIds: draft.attached,
    primaryNodeId: resolvePrimary(draft.attached, hostExcluded, draft.primary),
    hostExcluded,
    ...(storesPolicy
      ? {
          nodePolicy: {
            independent: thread.nodePolicy?.independent ?? false,
            shareWithWorkers: draft.share,
          },
        }
      : {}),
  };
}

/** What a fix would send for one thread, or null when it would change nothing. */
export function planFix(
  review: ThreadReview,
  kind: FixKind,
  options: PlanOptions = {},
): FixPlan | null {
  const { thread } = review;
  const draft: Draft = {
    attached: [...thread.attachedNodeIds],
    hostExcluded: thread.hostExcluded,
    primary: thread.primaryNodeId,
    share: review.sharesWithWorkers,
    nodesTouched: false,
    changes: [],
  };
  const matching = kind === "match-profile";
  if (kind === "grant-missing" || matching) {
    draftNodes(draft, review, matching && options.removeExtraNodes === true);
  }
  if (matching) {
    for (const difference of review.differences) draftProfileSetting(draft, difference, options);
    draftProfileRules(draft, review);
  }
  draftSharing(draft, kind, thread);
  if (kind === "browser") draftBrowserChoice(draft, thread, options.browserAccess);
  if (draft.changes.length === 0) return null;
  return {
    threadId: thread.id,
    serverId: thread.serverId,
    ...(draft.nodesTouched ? { nodes: draftedNodes(draft, review) } : {}),
    ...(draft.browser !== undefined ? { browserAccess: draft.browser } : {}),
    ...(draft.rules ? { profileRules: draft.rules } : {}),
    changes: draft.changes,
  };
}

/** Threads a bulk action covers: those it would change, leaving self-managed ones to a tick. */
export function planBulk(
  reviews: readonly ThreadReview[],
  kind: FixKind,
  options: PlanOptions & { includeSelfManaged: boolean },
): { plans: FixPlan[]; skippedSelfManaged: number } {
  const plans: FixPlan[] = [];
  let skippedSelfManaged = 0;
  for (const review of reviews) {
    const plan = planFix(review, kind, { ...options, removeExtraNodes: false });
    if (!plan) continue;
    if (review.managesOwnNodes && !options.includeSelfManaged) {
      skippedSelfManaged += 1;
      continue;
    }
    plans.push(plan);
  }
  return { plans, skippedSelfManaged };
}

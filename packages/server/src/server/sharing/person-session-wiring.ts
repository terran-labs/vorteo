import type { Person, PlaceRef, ShareCapability } from "@getpaseo/protocol/sharing";
import type {
  AgentSnapshotPayload,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "../messages.js";
import {
  visibilityRemovals,
  type PersonSessionGuard,
  type PersonSessionView,
} from "./person-session-guard.js";
import {
  SharingPolicy,
  type CapabilityQuery,
  type IssueGrantQuery,
  type PlaceQuery,
  type SharingPolicyInput,
  type SharingSnapshot,
  type Voucher,
} from "./policy.js";
import { SharingStore, type SharingSnapshotRead } from "./sharing-store.js";

/**
 * Connects the person session guard to the daemon (docs/sharing.md, "Enforcement",
 * item 3). It owns the daemon's one sharing store, serves the guard a current view of
 * it, ends the sessions of people who lost their standing, and holds the budgets of
 * sharing principals.
 */

const PERSON_PRINCIPAL_PREFIX = "person:";

/** The person a session principal names; null for every other principal. */
export function personIdOfPrincipal(principalId: string | null | undefined): string | null {
  if (!principalId?.startsWith(PERSON_PRINCIPAL_PREFIX)) return null;
  const personId = principalId.slice(PERSON_PRINCIPAL_PREFIX.length);
  return personId.length > 0 ? personId : null;
}

/** What a session needs from the daemon's sharing state. */
export interface PersonSessionSource {
  /**
   * The view to decide one person's messages against right now. Called on every
   * message and never cached by callers. Its person list holds that person's records
   * only, so the guard's lookup does not scan everyone.
   */
  viewFor(personId: string): PersonSessionView;
  /** Reads the store again. Awaited before every inbound decision. */
  refresh(): Promise<void>;
  /** Where one person's listing can find anything, read from the sharing state alone. */
  reachOf(personId: string): PersonReach;
}

/**
 * The part of the tree a person's grants reach. It bounds a listing's work: nothing
 * outside these sets is looked at for that person. It grants nothing by itself, because
 * a private mark can hide a place inside it; every ID is still put to `policy`.
 */
export interface PersonReach {
  policy: SharingPolicy;
  /** Every workspace at or below a place where the person's tree starts. */
  workspaceIds: ReadonlySet<string>;
  /** Threads that a grant to the person names directly. */
  threadIds: ReadonlySet<string>;
}

/** Where a thread sits, as the agent manager or agent storage records it. */
export interface ThreadPlacement {
  workspaceId?: string | null;
  internal?: boolean;
}

/** Exact ID lookups over running and saved threads. Neither may resolve a prefix or a title. */
export interface ThreadLookup {
  live(threadId: string): ThreadPlacement | null | undefined;
  stored(threadId: string): ThreadPlacement | null | undefined;
}

/**
 * The workspace a thread belongs to, for the policy engine. Null, which reads as "no
 * such thread", for an unknown ID, for an internal agent on either record, and while
 * the running thread and its saved record name different workspaces.
 */
export function workspaceOfThread(threads: ThreadLookup, threadId: string): string | null {
  const live = threads.live(threadId) ?? null;
  const stored = threads.stored(threadId) ?? null;
  if (!live && !stored) return null;
  if (live?.internal === true || stored?.internal === true) return null;
  const liveWorkspace = live?.workspaceId || null;
  const storedWorkspace = stored?.workspaceId || null;
  if (liveWorkspace && storedWorkspace && liveWorkspace !== storedWorkspace) return null;
  return liveWorkspace ?? storedWorkspace;
}

/**
 * True for exactly one enabled record whose sign-ins were not ended at or after the
 * session signed in: the same standing the guard requires on every message.
 */
export function personStands(records: readonly Person[], signedInAt: Date): boolean {
  if (records.length !== 1) return false;
  const [person] = records;
  if (person.disabledAt !== null) return false;
  if (person.signInsEndedAt === null) return true;
  // An unparseable time compares false, so it does not stand.
  return Date.parse(person.signInsEndedAt) < signedInAt.getTime();
}

/**
 * A policy whose thread placement is read at decision time. The engine remembers every
 * chain it resolves, which is right for spaces and workspaces, because they change
 * only with the snapshot, and wrong for threads: a thread is created, moved or made
 * internal with no change to the sharing store. Every capability question reaches the
 * chain through `ancestry`, so a thread's chain is built here from where the thread
 * sits now, on top of the engine's own chain for that workspace.
 *
 * A new chain is not enough after a move. The engine also remembers, per thread, the
 * capabilities that grants issued under the old workspace's authority gave there, and
 * it would go on honoring them. So the first question that finds a remembered thread
 * in another workspace retires this policy: that question and every later one are
 * answered by the policy `renew` returns, which remembers nothing.
 */
class LivePlacementPolicy extends SharingPolicy {
  private readonly threadChains = new Map<
    string,
    { workspaceId: string; chain: readonly PlaceRef[] | null }
  >();
  private retired = false;

  constructor(
    input: SharingPolicyInput,
    private readonly placeOf: (threadId: string) => string | null,
    /** Drops this policy from the sharing state and returns the one that replaces it. */
    private readonly renew: (retired: SharingPolicy) => SharingPolicy,
  ) {
    super(input);
  }

  override ancestry(place: PlaceRef): readonly PlaceRef[] | null {
    if (place.kind !== "thread") return super.ancestry(place);
    const workspaceId = this.placeOf(place.id);
    // A thread that is gone has no chain, so nothing remembered about it is consulted.
    if (workspaceId === null) return null;
    const known = this.threadChains.get(place.id);
    if (known?.workspaceId === workspaceId) return known.chain;
    const above = super.ancestry({ kind: "workspace", id: workspaceId });
    const chain = above ? [place, ...above] : null;
    // The first placement is the one remembered. A later one retires the policy and is
    // never written over it, so the move stays detectable for as long as this object lives.
    if (known) this.retired = true;
    else this.threadChains.set(place.id, { workspaceId, chain });
    return chain;
  }

  override effectiveCapabilities(query: PlaceQuery): ShareCapability[] {
    const fresh = this.replacement(query.place);
    return fresh ? fresh.effectiveCapabilities(query) : super.effectiveCapabilities(query);
  }

  override allows(query: CapabilityQuery): boolean {
    const fresh = this.replacement(query.place);
    return fresh ? fresh.allows(query) : super.allows(query);
  }

  override latentCapabilities(query: PlaceQuery): ShareCapability[] {
    const fresh = this.replacement(query.place);
    return fresh ? fresh.latentCapabilities(query) : super.latentCapabilities(query);
  }

  override vouchers(query: CapabilityQuery): Voucher[] {
    const fresh = this.replacement(query.place);
    return fresh ? fresh.vouchers(query) : super.vouchers(query);
  }

  override canIssueGrant(query: IssueGrantQuery): boolean {
    const fresh = this.replacement(query.place);
    return fresh ? fresh.canIssueGrant(query) : super.canIssueGrant(query);
  }

  override visibleRoots(personId: string): PlaceRef[] {
    // This one walks every grant, so every remembered thread is checked first.
    for (const threadId of this.threadChains.keys()) this.noteMove(threadId);
    const fresh = this.retired ? this.renew(this) : null;
    return fresh ? fresh.visibleRoots(personId) : super.visibleRoots(personId);
  }

  /** The policy to answer a question about `place` instead of this one; null for this one. */
  private replacement(place: PlaceRef): SharingPolicy | null {
    if (place.kind === "thread") this.noteMove(place.id);
    return this.retired ? this.renew(this) : null;
  }

  private noteMove(threadId: string): void {
    if (this.retired) return;
    const known = this.threadChains.get(threadId);
    if (!known) return;
    const workspaceId = this.placeOf(threadId);
    if (workspaceId !== null && workspaceId !== known.workspaceId) this.retired = true;
  }
}

const EMPTY_SNAPSHOT: SharingSnapshot = Object.freeze({
  spaces: [],
  placements: [],
  privateMarks: [],
  grants: [],
  groups: [],
  persons: [],
});

const NO_TARGETS: ReadonlySet<string> = new Set();
const NOBODY: readonly Person[] = Object.freeze([]);

/**
 * How often the store file is checked while a person is connected. In-daemon changes
 * arrive at once through the store's change listener; this bounds only a change made
 * behind this handle (a hand edit or another process). One `stat` a second is free,
 * and a second is shorter than anyone can act on an out-of-band edit.
 */
export const SHARING_POLL_INTERVAL_MS = 1_000;

/** Everything derived from one snapshot. Replaced as a whole, never patched. */
interface Derived {
  from: SharingSnapshot;
  policy: SharingPolicy;
  /** The first instant a grant that is live in `policy` expires; Infinity when none does. */
  expiresAtMs: number;
  personsById: Map<string, Person[]>;
  views: Map<string, PersonSessionView>;
  /** Built on the first listing: the workspaces and child spaces of each space; null is the root. */
  tree: SpaceTree | null;
}

interface SpaceTree {
  workspaces: Map<string | null, string[]>;
  spaces: Map<string | null, string[]>;
}

function push(into: Map<string | null, string[]>, key: string | null, value: string): void {
  const held = into.get(key);
  if (held) held.push(value);
  else into.set(key, [value]);
}

function spaceTreeOf(snapshot: SharingSnapshot): SpaceTree {
  const tree: SpaceTree = { workspaces: new Map(), spaces: new Map() };
  for (const placement of snapshot.placements) {
    push(tree.workspaces, placement.spaceId, placement.workspaceId);
  }
  for (const space of snapshot.spaces) {
    if (space.archivedAt === null) push(tree.spaces, space.parentSpaceId, space.id);
  }
  return tree;
}

/** Adds every workspace at or below a space (null for the root). Visits each space once. */
function collectWorkspaces(tree: SpaceTree, spaceId: string | null, into: Set<string>): void {
  const pending: (string | null)[] = [spaceId];
  const seen = new Set<string | null>();
  while (pending.length > 0) {
    const current = pending.pop() ?? null;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const workspaceId of tree.workspaces.get(current) ?? []) into.add(workspaceId);
    pending.push(...(tree.spaces.get(current) ?? []));
  }
}

function nextExpiryAfter(snapshot: SharingSnapshot, nowMs: number): number {
  let next = Number.POSITIVE_INFINITY;
  for (const grant of snapshot.grants) {
    if (grant.expiresAt === null) continue;
    const at = Date.parse(grant.expiresAt);
    // The engine keeps a grant while its expiry is after `now`, so it dies at `at`.
    if (at > nowMs && at < next) next = at;
  }
  return next;
}

function indexPersons(persons: readonly Person[]): Map<string, Person[]> {
  const byId = new Map<string, Person[]>();
  for (const person of persons) {
    const records = byId.get(person.id);
    // Two records under one ID stay two, so the guard still reads them as nobody.
    if (records) records.push(person);
    else byId.set(person.id, [person]);
  }
  return byId;
}

/** A live person session, as the socket server registers it. */
export interface PersonSessionRegistration {
  personId: string;
  signedInAt: Date;
  /** Closes the session's sockets. Called synchronously when the person stops standing. */
  close: () => void;
  /**
   * Called when the policy sessions decide against was replaced: at a sharing change,
   * and within one poll of a grant expiring or a decision finding a moved thread.
   */
  changed?: (before: SharingPolicy, after: SharingPolicy) => void;
}

export interface SharingStateOptions {
  /** The daemon home. The store is created here, once, by this object alone. */
  paseoHome: string;
  threads: ThreadLookup;
  /** Sandbox targets ready right now. Call `invalidate` when the answer changes. */
  readySandboxTargets?: () => ReadonlySet<string>;
  /** Things are not built; every thing resolves to nothing until they are. */
  parentOfThing?: (thingId: string) => PlaceRef | null;
  /** Failures of the poll, of a change listener and of closing a session. */
  onError?: (error: unknown) => void;
  now?: () => number;
}

/**
 * The daemon's sharing state: one store, and the view person sessions decide against.
 *
 * Create exactly one per daemon, after the daemon's process lock is held; the store's
 * single-writer guarantee is that lock. Constructing it reads no file.
 *
 * Freshness. The store announces every change at its commit, and the view switches in
 * that same call, so no decision is made on state a change replaced. The policy is
 * rebuilt only when the snapshot object is replaced, when the clock reaches the next
 * grant expiry, when a thread it decided about has moved to another workspace, or on
 * `invalidate`; a thread's placement is never cached past one decision (see
 * LivePlacementPolicy). While a person is connected the file is checked
 * every SHARING_POLL_INTERVAL_MS, so delivery does not wait for a guest's next request
 * to notice a change made behind this handle.
 */
export class SharingState implements PersonSessionSource {
  /** The daemon's one sharing store. Admission and owner operations must use this handle. */
  readonly store: SharingStore;
  private readonly now: () => number;
  // Null until the first read: nobody is admitted on a store that was never read.
  private read: SharingSnapshotRead | null = null;
  private derived: Derived | null = null;
  private readonly sessions = new Set<PersonSessionRegistration>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  // The policy registered sessions were last told about; null while nobody is registered.
  private announced: SharingPolicy | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: SharingStateOptions) {
    this.now = options.now ?? Date.now;
    this.store = new SharingStore(options.paseoHome);
    this.unsubscribe = this.store.onChange(
      (read) => this.adopt(read),
      (error) => this.report(error),
    );
  }

  viewFor(personId: string): PersonSessionView {
    const derived = this.currentDerived();
    let view = derived.views.get(personId);
    if (!view) {
      view = { policy: derived.policy, persons: derived.personsById.get(personId) ?? NOBODY };
      derived.views.set(personId, view);
    }
    return view;
  }

  reachOf(personId: string): PersonReach {
    const derived = this.currentDerived();
    derived.tree ??= spaceTreeOf(derived.from);
    const workspaceIds = new Set<string>();
    const threadIds = new Set<string>();
    for (const root of derived.policy.visibleRoots(personId)) {
      if (root.kind === "thread") threadIds.add(root.id);
      else if (root.kind === "workspace") workspaceIds.add(root.id);
      else if (root.kind === "space") collectWorkspaces(derived.tree, root.id, workspaceIds);
      else if (root.kind === "root") collectWorkspaces(derived.tree, null, workspaceIds);
    }
    // Asking for the roots can itself replace a policy that found a moved thread.
    return { policy: this.currentDerived().policy, workspaceIds, threadIds };
  }

  async refresh(): Promise<void> {
    try {
      // The change listener already adopted anything new; an unchanged store resolves
      // to the object held here. An unreadable store is an empty snapshot.
      this.read = await this.store.snapshot();
    } catch (error) {
      this.read = null;
      throw error;
    }
  }

  /**
   * What the policy engine needs to evaluate `snapshot` now, resolved the same way
   * person sessions are decided. For the owner's management operations, which evaluate
   * snapshots of their own, inside a store transaction included. Reads memory only.
   */
  policyInputFor(snapshot: SharingSnapshot): SharingPolicyInput {
    return this.policyInputAt(snapshot, this.now());
  }

  private policyInputAt(snapshot: SharingSnapshot, nowMs: number): SharingPolicyInput {
    return {
      snapshot,
      workspaceOfThread: (threadId) => workspaceOfThread(this.options.threads, threadId),
      parentOfThing: this.options.parentOfThing ?? (() => null),
      readySandboxTargets: this.options.readySandboxTargets?.() ?? NO_TARGETS,
      now: new Date(nowMs),
    };
  }

  /** Drops the policy, for a fact it fixed at construction that the store does not hold. */
  invalidate(): void {
    this.derived = null;
  }

  /**
   * Registers a live person session and returns the function that removes it. The
   * first registration starts the poll and the last removal stops it.
   */
  attach(registration: PersonSessionRegistration): () => void {
    this.sessions.add(registration);
    if (!this.timer) {
      this.timer = setInterval(() => this.poll(), SHARING_POLL_INTERVAL_MS);
      this.timer.unref?.();
    }
    // A store never read admits nobody; this read also checks the new session's standing.
    this.poll();
    return () => {
      this.sessions.delete(registration);
      if (this.sessions.size === 0) this.stopPolling();
    };
  }

  /** Stops the poll and the change subscription. The store itself holds nothing open. */
  close(): void {
    this.sessions.clear();
    this.stopPolling();
    this.unsubscribe();
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.announced = null;
  }

  /**
   * One `stat`. A change it finds arrives through the change listener; the standing
   * check runs either way, for a session registered since the last change.
   */
  private poll(): void {
    if (this.polling) return;
    this.polling = true;
    void this.store
      .snapshot()
      .then(() => this.endLapsedSessions())
      .catch((error: unknown) => this.report(error))
      .finally(() => {
        this.polling = false;
      });
  }

  /** The store's change listener. Synchronous, and it never calls the store. */
  private adopt(read: SharingSnapshotRead): void {
    this.read = read;
    this.endLapsedSessions();
  }

  /** Closes every registered session whose person no longer stands. Reads memory only. */
  private endLapsedSessions(): void {
    if (!this.read) return;
    const { personsById } = this.currentDerived();
    for (const session of this.sessions) {
      if (personStands(personsById.get(session.personId) ?? NOBODY, session.signedInAt)) continue;
      // Closed once. A socket that resumes the session afterwards is not closed from
      // here; the guard refuses every message of a person who does not stand.
      this.sessions.delete(session);
      try {
        session.close();
      } catch (error) {
        this.report(error);
      }
    }
    if (this.sessions.size === 0) this.stopPolling();
    else this.announce();
  }

  /** Tells the sessions that still stand when the policy they decide against was replaced. */
  private announce(): void {
    const { policy } = this.currentDerived();
    const before = this.announced;
    this.announced = policy;
    if (!before || before === policy) return;
    for (const session of this.sessions) {
      try {
        session.changed?.(before, policy);
      } catch (error) {
        this.report(error);
      }
    }
  }

  private currentDerived(): Derived {
    const from = this.read?.snapshot ?? EMPTY_SNAPSHOT;
    const nowMs = this.now();
    const held = this.derived;
    if (held && held.from === from && nowMs < held.expiresAtMs) return held;
    const placeOf = (threadId: string) => workspaceOfThread(this.options.threads, threadId);
    const policy = new LivePlacementPolicy(this.policyInputAt(from, nowMs), placeOf, (retired) =>
      this.policyAfter(retired),
    );
    this.derived = {
      from,
      policy,
      expiresAtMs: nextExpiryAfter(from, nowMs),
      personsById: indexPersons(from.persons),
      views: new Map(),
      tree: null,
    };
    return this.derived;
  }

  /** The policy that answers once `retired` found a thread it remembered somewhere else. */
  private policyAfter(retired: SharingPolicy): SharingPolicy {
    if (this.derived?.policy === retired) this.derived = null;
    return this.currentDerived().policy;
  }

  private report(error: unknown): void {
    this.options.onError?.(error);
  }
}

/**
 * Budgets for one sharing principal, counted across all of that principal's sockets
 * and sessions. A real interface loads a thread with a handful of requests, pages a
 * timeline a few times a second at most, pings every few seconds and searches as fast
 * as a person types. Every rate below is several times that, so only a script meets it.
 */
export const PERSON_LIMITS = Object.freeze({
  /** Bytes in one inbound frame. The largest enabled request is a few hundred bytes. */
  frameBytes: 64 * 1024,
  /**
   * Sockets open at once. Admission keeps at most eight session tokens per person, and
   * one browser tab or device holds one socket, so this never meets an honest person.
   */
  sockets: 8,
  /** Frames a principal may send at once before the steady rate applies. */
  frameBurst: 60,
  /** Sustained frames per second, of any kind: requests, pings and binary frames. */
  framesPerSecond: 20,
  /** Frames dropped in a row, with none served in between, before the socket is closed. */
  dropsBeforeClose: 100,
  /** Requests a principal may have running at once. */
  inflight: 16,
  /** Timeline searches at once before the steady rate applies; each scans a thread's rows. */
  searchBurst: 6,
  searchesPerSecond: 1,
  /**
   * Thread and workspace listings at once before the steady rate applies. Each walks
   * every thread record and builds up to PERSON_DIRECTORY_LIMITS payloads; an interface
   * asks for both once when it opens and again after a reconnect.
   */
  listingBurst: 4,
  listingsPerSecond: 1,
  /**
   * Sessions alive at once, counting those in their reconnect grace. A session is keyed
   * by client ID, which the guest chooses, so without this a new ID per hello would
   * leave a session behind each time. Equal to `sockets`: one per tab or device.
   */
  sessions: 8,
});

/**
 * Ceilings for all sharing principals together, so that many guests at their own limits
 * still leave the daemon's one event loop to the owner. Eighty frames a second of at
 * most 64 KiB is four people at full rate and at most 5 MiB a second to parse; 32
 * running requests is two people at their cap; 64 sockets is eight people at theirs.
 */
export const SHARING_CEILING = Object.freeze({
  frameBurst: 200,
  framesPerSecond: 80,
  inflight: 32,
  sockets: 64,
});

/** How long a principal with no socket and no running request keeps its budget. */
const IDLE_BUDGET_MS = 60_000;

class TokenBucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity;
    this.at = now();
  }

  take(): boolean {
    const at = this.now();
    const earned = (Math.max(0, at - this.at) / 1000) * this.perSecond;
    this.tokens = Math.min(this.capacity, this.tokens + earned);
    this.at = at;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export type PersonFrameVerdict = "serve" | "drop" | "close";

const SEARCH_REQUEST = "agent.timeline.search.request";
const LISTING_REQUESTS: ReadonlySet<string> = new Set([
  "fetch_agents_request",
  "fetch_workspaces_request",
]);

/** What every sharing principal draws from together. */
interface SharedCeiling {
  frames: TokenBucket;
  inflight: number;
  sockets: number;
}

/**
 * One sharing principal's budget. Every socket and session of that principal holds the
 * same object, so more sockets or another client ID buy nothing.
 */
export class SharingPrincipalBudget {
  sockets = 0;
  inflight = 0;
  lastUsedAt: number;
  private readonly frames: TokenBucket;
  private readonly searches: TokenBucket;
  private readonly listings: TokenBucket;
  private drops = 0;

  constructor(
    private readonly ceiling: SharedCeiling,
    private readonly now: () => number,
  ) {
    this.frames = new TokenBucket(PERSON_LIMITS.frameBurst, PERSON_LIMITS.framesPerSecond, now);
    this.searches = new TokenBucket(
      PERSON_LIMITS.searchBurst,
      PERSON_LIMITS.searchesPerSecond,
      now,
    );
    this.listings = new TokenBucket(
      PERSON_LIMITS.listingBurst,
      PERSON_LIMITS.listingsPerSecond,
      now,
    );
    this.lastUsedAt = now();
  }

  /** Asked before a frame is unchunked or parsed. */
  admitFrame(): PersonFrameVerdict {
    this.lastUsedAt = this.now();
    if (!this.frames.take()) {
      this.drops += 1;
      return this.drops >= PERSON_LIMITS.dropsBeforeClose ? "close" : "drop";
    }
    this.drops = 0;
    // Everyone's ceiling is asked second, so one principal spends from it only what its
    // own budget allows. A drop here is not this principal's fault and never closes it.
    return this.ceiling.frames.take() ? "serve" : "drop";
  }

  /** True when the request may run; the caller then owes one `end`. Asked before the guard. */
  begin(requestType: string): boolean {
    if (this.inflight >= PERSON_LIMITS.inflight) return false;
    if (this.ceiling.inflight >= SHARING_CEILING.inflight) return false;
    if (requestType === SEARCH_REQUEST && !this.searches.take()) return false;
    if (LISTING_REQUESTS.has(requestType) && !this.listings.take()) return false;
    this.inflight += 1;
    this.ceiling.inflight += 1;
    return true;
  }

  end(): void {
    this.inflight -= 1;
    this.ceiling.inflight -= 1;
    this.lastUsedAt = this.now();
  }
}

/** The budgets of every sharing principal on this daemon, keyed by principal ID. */
export class SharingBudgets {
  private readonly principals = new Map<string, SharingPrincipalBudget>();
  private readonly ceiling: SharedCeiling;

  constructor(private readonly now: () => number = Date.now) {
    this.ceiling = {
      frames: new TokenBucket(SHARING_CEILING.frameBurst, SHARING_CEILING.framesPerSecond, now),
      inflight: 0,
      sockets: 0,
    };
  }

  /**
   * Counts one more socket for a principal and returns the budget it shares with that
   * principal's other sockets. Null when the principal, or all of them together, already
   * hold as many sockets as allowed; the caller then closes the socket.
   */
  openSocket(principalId: string): SharingPrincipalBudget | null {
    this.forgetIdle();
    let budget = this.principals.get(principalId);
    if (budget && budget.sockets >= PERSON_LIMITS.sockets) return null;
    if (this.ceiling.sockets >= SHARING_CEILING.sockets) return null;
    if (!budget) {
      budget = new SharingPrincipalBudget(this.ceiling, this.now);
      this.principals.set(principalId, budget);
    }
    budget.sockets += 1;
    budget.lastUsedAt = this.now();
    this.ceiling.sockets += 1;
    return budget;
  }

  /** Gives back one socket counted by `openSocket`. Call exactly once per returned budget. */
  closeSocket(budget: SharingPrincipalBudget): void {
    budget.sockets -= 1;
    budget.lastUsedAt = this.now();
    this.ceiling.sockets -= 1;
  }

  /**
   * A budget outlives its last socket for a while, so reconnecting does not refill it.
   * Principal IDs come from admission, so the map never holds more than the people and
   * gateways the owner created.
   */
  private forgetIdle(): void {
    const before = this.now() - IDLE_BUDGET_MS;
    for (const [principalId, budget] of this.principals) {
      if (budget.sockets === 0 && budget.inflight === 0 && budget.lastUsedAt < before) {
        this.principals.delete(principalId);
      }
    }
  }
}

/**
 * How much one listing answers. A first-release guest reads a handful of workspaces;
 * these are far above that and keep one answer to a few hundred kilobytes. Beyond a
 * limit the most recently updated threads are kept and the rest are left out of the
 * list. They stay readable by ID and still arrive as live updates.
 */
export const PERSON_DIRECTORY_LIMITS = Object.freeze({ threads: 500, workspaces: 200 });

/** The fields of a running or saved thread that a listing selects on. */
export interface PersonThreadRow {
  id: string;
  workspaceId?: string | null;
  internal?: boolean;
  archivedAt?: string | null;
  updatedAt?: Date | string | null;
}

export interface PersonDirectoryDeps {
  personId: string;
  source: PersonSessionSource;
  guard: PersonSessionGuard;
  /** Running threads, from memory. */
  liveThreads(): Iterable<PersonThreadRow>;
  /** Saved threads, from the storage's loaded records. */
  storedThreads(): Promise<Iterable<PersonThreadRow>>;
  /** The owner's snapshot of one thread by exact ID; the guard reduces it on the way out. */
  threadPayload(threadId: string): Promise<AgentSnapshotPayload | null>;
  workspacePayload(workspaceId: string): Promise<WorkspaceDescriptorPayload | null>;
  /** A listing left something out. `readable` is how many the person could have had. */
  onTruncated?(kind: "threads" | "workspaces", readable: number): void;
}

function rowTime(row: PersonThreadRow): number {
  const at = row.updatedAt ? new Date(row.updatedAt).getTime() : 0;
  return Number.isNaN(at) ? 0 : at;
}

/**
 * A person's own listing of threads and workspaces, built from what their grants reach
 * and never from the installation's list. The messages it returns still pass through
 * the guard's outbound projection, which decides every entry again and reduces it.
 *
 * Cost of one listing: the sharing tree under the person's grants; one pass over the
 * thread records held in memory that compares a workspace ID per record and reads
 * nothing; then one policy decision and one snapshot per thread or workspace the
 * person can read, up to the limits. No disk read, no provider, no git.
 */
export class PersonDirectory {
  constructor(private readonly deps: PersonDirectoryDeps) {}

  async threads(): Promise<AgentSnapshotPayload[]> {
    const ids = await this.readableThreadIds(this.deps.source.reachOf(this.deps.personId));
    const payloads = await Promise.all(ids.map((id) => this.deps.threadPayload(id)));
    return payloads.filter((agent): agent is AgentSnapshotPayload => agent !== null);
  }

  async workspaces(): Promise<WorkspaceDescriptorPayload[]> {
    const ids = this.readableWorkspaceIds(this.deps.source.reachOf(this.deps.personId));
    const payloads = await Promise.all(ids.map((id) => this.deps.workspacePayload(id)));
    return payloads.filter(
      (workspace): workspace is WorkspaceDescriptorPayload => workspace !== null,
    );
  }

  /**
   * What to send an open listing after the policy was replaced: a removal for each
   * thread and workspace this session was shown and can no longer read, and an upsert
   * for each one it can read now and could not before. Emit each list through the
   * matching subscription; the guard drops a removal for anything it never showed.
   */
  async changes(
    before: SharingPolicy,
    after: SharingPolicy,
  ): Promise<{ threads: SessionOutboundMessage[]; workspaces: SessionOutboundMessage[] }> {
    const { guard, source, personId } = this.deps;
    const removals = visibilityRemovals(guard.visibilityDelta(before, after));
    const reach = source.reachOf(personId);
    const gained = guard.visibilityDelta(before, after, {
      threadIds: await this.readableThreadIds(reach),
      workspaceIds: this.readableWorkspaceIds(reach),
    });
    const threads = removals.filter((message) => message.type === "agent_update");
    const workspaces = removals.filter((message) => message.type === "workspace_update");
    for (const id of gained.addedThreadIds) {
      const agent = await this.deps.threadPayload(id);
      if (!agent) continue;
      threads.push({ type: "agent_update", payload: { kind: "upsert", agent, project: null } });
    }
    for (const id of gained.addedWorkspaceIds) {
      const workspace = await this.deps.workspacePayload(id);
      if (!workspace) continue;
      workspaces.push({ type: "workspace_update", payload: { kind: "upsert", workspace } });
    }
    return { threads, workspaces };
  }

  private readableWorkspaceIds(reach: PersonReach): string[] {
    const { personId } = this.deps;
    const readable = [...reach.workspaceIds].filter((id) =>
      reach.policy.allows({ personId, place: { kind: "workspace", id }, capability: "place.read" }),
    );
    const limit = PERSON_DIRECTORY_LIMITS.workspaces;
    if (readable.length > limit) this.deps.onTruncated?.("workspaces", readable.length);
    return readable.slice(0, limit);
  }

  private async readableThreadIds(reach: PersonReach): Promise<string[]> {
    if (reach.workspaceIds.size === 0 && reach.threadIds.size === 0) return [];
    const { personId } = this.deps;
    const rows = new Map<string, PersonThreadRow>();
    const consider = (row: PersonThreadRow): void => {
      if (rows.has(row.id) || row.internal === true || row.archivedAt) return;
      const inReach =
        reach.threadIds.has(row.id) ||
        (typeof row.workspaceId === "string" && reach.workspaceIds.has(row.workspaceId));
      if (inReach) rows.set(row.id, row);
    };
    // A running thread's row wins over its saved record.
    for (const row of this.deps.liveThreads()) consider(row);
    for (const row of await this.deps.storedThreads()) consider(row);
    const readable = [...rows.values()].filter((row) =>
      reach.policy.allows({
        personId,
        place: { kind: "thread", id: row.id },
        capability: "thread.read",
      }),
    );
    readable.sort((left, right) => rowTime(right) - rowTime(left));
    const limit = PERSON_DIRECTORY_LIMITS.threads;
    if (readable.length > limit) this.deps.onTruncated?.("threads", readable.length);
    return readable.slice(0, limit).map((row) => row.id);
  }
}

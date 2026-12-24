import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import {
  CLAIM_TTL_MS,
  createClaimLock,
  mayTakeOver,
  type Claim,
  type ClaimFormat,
  type ClaimStore,
  type EncodedClaim,
} from "../../../runs/locks/claim-lock.js";
import { isSignedBy, signFor } from "../../../runs/locks/claim-signature.js";
import type { IssueItem, WorkItem } from "../../../runs/locks/work-item.js";
import {
  LEAN_PROTOCOL_MAJOR,
  type Installation,
  type Lease,
  type LeaseAcquire,
  type LeasePort,
} from "../types.js";

/**
 * The claim on an issue: its ref, its bytes and its work branch. The lock itself, which decides
 * who may take, renew, release and take over, is shared with the graph engine in `runs/locks`.
 */

export { CLAIM_TTL_MS };

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const opaqueId = z.string().regex(/^[A-Za-z0-9_/-]{1,160}$/);
const recordSchema = z
  .object({
    version: z.literal(1),
    installation: opaqueId,
    generation: z.string().uuid(),
    workBase: sha.optional(),
    // An unsigned Host claim can attest ref movement, never plan or review approval.
    publishedHead: sha.optional(),
    nonce: z.string().uuid(),
    expiresAt: z.number().int().positive().max(8_640_000_000_000).safe(),
    released: z.boolean(),
    submission: z
      .object({
        head: sha,
        builderProviderType: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();
const envelopeSchema = z
  .object({
    record: recordSchema.omit({ workBase: true, publishedHead: true }),
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  })
  .strict();
const unsignedHostEnvelope = z.strictObject({
  kind: z.literal("unsigned-host"),
  repository: z.string(),
  issue: z.number().int().positive().safe(),
  record: recordSchema.extend({ submission: z.null() }),
});

export type ClaimRecord = z.infer<typeof recordSchema>;
export type ClaimSnapshot = Claim<ClaimRecord>;

export interface MachineWorkRef {
  issue: number;
  baseSha: string;
  claimIsCurrent(): Promise<boolean>;
}

export interface AtomicWorkRef {
  expectedHead: string | null;
  head: string;
  sourceGitDirectory?: string;
  authorize(): Promise<void>;
}

export interface ClaimRefStore {
  read(issue: number): Promise<{ revision: string; body: string } | null>;
  compareAndSwap(issue: number, expected: string | null, body: string | null): Promise<boolean>;
  compareAndSwapWork?(
    issue: number,
    expectedClaimRevision: string | null,
    nextClaimBody: string,
    work: AtomicWorkRef,
  ): Promise<boolean>;
}

export interface MachineClaimOptions {
  repository: string;
  installation: Installation;
  refs: ClaimRefStore;
  now(): Date;
  sign(payload: Uint8Array): string | Promise<string>;
  verify(
    installation: Installation,
    payload: Uint8Array,
    signature: string,
  ): boolean | Promise<boolean>;
  /** Retain the issue trust and protected-file checks before attempting a claim. */
  prepare(
    issue: number,
  ): Promise<
    | Extract<LeaseAcquire, { outcome: "refused" }>
    | { brief: string; checkedHeadSha: string | null; workBase?: string }
  >;
  readWorkHead(issue: number): Promise<string | null>;
  /** Create the missing work branch from the default branch without replacing an existing ref. */
  ensureWorkBranch(issue: number, request?: MachineWorkRef): Promise<void>;
  /**
   * Quiesce the local runner and save its work against the supplied claim and branch tips.
   * A non-atomic work push stays quarantined until independently registered. Return the intended head.
   */
  pushSavedWork(
    issue: number,
    expected: {
      claimRevision: string;
      workHead: string | null;
    },
  ): Promise<string>;
  isPrimary(): boolean | Promise<boolean>;
}

export type UnsignedHostClaimOptions = Omit<MachineClaimOptions, "sign" | "verify"> & {
  verifyWorkBase?(issue: number, baseSha: string): Promise<boolean>;
};

interface PublishMachineWork extends AtomicWorkRef {
  issue: number;
  claimRevision: string;
  claimGeneration: string;
  expectedHead: string;
  builderProviderType: string;
}

/**
 * `generation` names one holding of a claim. A caller that shares this installation with others,
 * as graph runs do, gives its own, and then only a claim with that generation counts as held.
 */
export interface MachineLeasePort extends LeasePort {
  acquire(issue: number, generation?: string): Promise<LeaseAcquire>;
  renew(issue: number, generation?: string): Promise<Lease>;
  release(
    issue: number,
    why: Parameters<LeasePort["release"]>[1],
    generation?: string,
  ): Promise<void>;
  advanceUnstartedBase?(
    issue: number,
    transition: {
      from: string;
      to: string;
      generation: string;
      nextGeneration: string;
    },
    authorize: () => Promise<void>,
  ): Promise<void>;
  publishWork(update: PublishMachineWork): Promise<void>;
  readClaim(issue: number): Promise<ClaimSnapshot | null>;
  readLease(issue: number): Promise<Lease | null>;
  registerSubmission(
    issue: number,
    expectedRevision: string,
    intendedHead: string,
    builderProviderType: string,
  ): Promise<void>;
  readSubmission(issue: number, pullHead: string): Promise<ClaimSnapshot | null>;
  /** Called by the primary after confirming the issue is complete. */
  deleteCompletedClaim(issue: number, expectedRevision: string): Promise<boolean>;
}

function signingBytes(repository: string, issue: number, record: ClaimRecord): Uint8Array {
  return Buffer.from(
    JSON.stringify([
      "vorteo/factory/claim/v1",
      repository.toLowerCase(),
      issue,
      record.installation,
      record.generation,
      record.nonce,
      record.expiresAt,
      record.released,
      record.submission ? [record.submission.head, record.submission.builderProviderType] : null,
    ]),
  );
}

function workBranch(issue: number): string {
  return `factory/issue-${issue}`;
}

type ClaimKeys = Pick<MachineClaimOptions, "repository" | "installation" | "sign" | "verify">;
type ClaimIdentity = Pick<ClaimKeys, "repository" | "installation">;
type ClaimFields = Omit<ClaimRecord, "version" | "installation" | "nonce">;

interface IssueClaimFormat extends ClaimFormat<ClaimRecord, ClaimFields> {
  signed: boolean;
}

function issueItem(repository: string, issue: number): IssueItem {
  return { kind: "issue", repository, number: issue };
}

function issueOf(item: WorkItem): number {
  if (item.kind !== "issue") throw new Error("Factory claims are for issues.");
  return item.number;
}

/** Lean's stores are for one repository and take the issue number alone. */
function issueStore(refs: ClaimRefStore): ClaimStore {
  return {
    read: (item) => refs.read(issueOf(item)),
    compareAndSwap: (item, expected, body) => refs.compareAndSwap(issueOf(item), expected, body),
    async compareAndSwapWork(item, expected, body, work) {
      const issue = issueOf(item);
      if (!refs.compareAndSwapWork || work.ref !== `refs/heads/${workBranch(issue)}`)
        throw new Error("Factory cannot move this branch together with the claim.");
      const { expectedHead, head, sourceGitDirectory, authorize } = work;
      return refs.compareAndSwapWork(issue, expected, body, {
        expectedHead,
        head,
        sourceGitDirectory,
        authorize,
      });
    },
  };
}

function signedFormat(options: ClaimKeys): IssueClaimFormat {
  return {
    signed: true,
    async decode(item, body) {
      const { record, signature } = envelopeSchema.parse(JSON.parse(body));
      const payload = signingBytes(options.repository, issueOf(item), record);
      if (!(await isSignedBy(options, record.installation, payload, signature)))
        throw new Error("Factory claim signature is invalid.");
      return record;
    },
    async encode(item, fields) {
      const record = recordSchema.parse({
        version: 1,
        installation: options.installation,
        nonce: randomUUID(),
        ...fields,
      });
      const payload = signingBytes(options.repository, issueOf(item), record);
      const signature = await signFor(options, record.installation, payload);
      if (!signature)
        throw new Error("The active Factory signing key is not enrolled for this installation.");
      return {
        record,
        body: JSON.stringify(envelopeSchema.parse({ record, signature })),
        async assertCurrent() {
          if (!(await options.verify(record.installation, payload, signature)))
            throw new SavedClaimReleaseRefusal(
              "The paused release signing key is no longer enrolled.",
            );
        },
      };
    },
  };
}

function unsignedHostFormat(options: ClaimIdentity): IssueClaimFormat {
  const repository = options.repository.toLowerCase();
  return {
    signed: false,
    async decode(item, body) {
      const envelope = unsignedHostEnvelope.parse(JSON.parse(body));
      if (envelope.repository !== repository || envelope.issue !== issueOf(item))
        throw new Error(
          "The unsigned Host dispatch claim belongs to a different issue or repository.",
        );
      return envelope.record;
    },
    async encode(item, fields) {
      const envelope = unsignedHostEnvelope.parse({
        kind: "unsigned-host",
        repository,
        issue: issueOf(item),
        record: { version: 1, installation: options.installation, nonce: randomUUID(), ...fields },
      });
      return { record: envelope.record, body: JSON.stringify(envelope), async assertCurrent() {} };
    },
  };
}

async function readIssueClaim(
  format: IssueClaimFormat,
  refs: ClaimRefStore,
  item: IssueItem,
): Promise<ClaimSnapshot | null> {
  const stored = await refs.read(item.number);
  if (!stored) return null;
  return { revision: stored.revision, record: await format.decode(item, stored.body) };
}

export class SavedClaimReleaseRefusal extends Error {}

interface SavedClaimReleaseInput {
  issue: number;
  claimRevision: string;
  claimGeneration: string;
  savedHead: string;
}

type SavedClaimReleaseOptions = ClaimIdentity &
  Pick<MachineClaimOptions, "now" | "readWorkHead"> & {
    assertPaused(): Promise<void>;
    saveReleaseIntent?(nonce: string): Promise<void>;
    openReleaseStore(authorizePush: () => Promise<void>): ClaimRefStore;
  };

export function releaseSavedClaim(
  options: SavedClaimReleaseOptions & ClaimKeys,
  target: SavedClaimReleaseInput,
) {
  return releaseExactClaim(options, target, signedFormat(options));
}

export function releaseSavedHostClaim(
  options: SavedClaimReleaseOptions,
  target: SavedClaimReleaseInput,
) {
  return releaseExactClaim(options, target, unsignedHostFormat(options));
}

export function readSavedHostClaim(options: ClaimIdentity, refs: ClaimRefStore, issue: number) {
  return readIssueClaim(unsignedHostFormat(options), refs, issueItem(options.repository, issue));
}

/** Release only an exact claim for independently verified saved work. The store
 * must call authorizePush at its native mutation boundary, after charging and before Git. */
async function releaseExactClaim(
  options: SavedClaimReleaseOptions,
  target: SavedClaimReleaseInput,
  format: IssueClaimFormat,
): Promise<{ expiresAt: string }> {
  const { issue, claimRevision, claimGeneration, savedHead } = target;
  z.number().int().positive().safe().parse(issue);
  sha.parse(claimRevision);
  sha.parse(savedHead);
  z.string().uuid().parse(claimGeneration);
  const item = issueItem(options.repository, issue);
  async function assertHead() {
    if ((await options.readWorkHead(issue)) !== savedHead) {
      throw new SavedClaimReleaseRefusal(
        "The remote Builder branch no longer matches the independently verified saved commit.",
      );
    }
  }

  await options.assertPaused();
  let deadline: number | undefined;
  let candidate: EncodedClaim<ClaimRecord> | undefined;
  let pushAuthorized = false;
  const refs = options.openReleaseStore(async () => {
    if (deadline === undefined || !candidate || pushAuthorized)
      throw new SavedClaimReleaseRefusal("The paused claim push was outside its authorized scope.");
    await assertHead();
    await options.assertPaused();
    if (deadline <= +options.now())
      throw new SavedClaimReleaseRefusal("The claim expired before its paused release.");
    await candidate.assertCurrent();
    pushAuthorized = true;
  });
  const original = await readIssueClaim(format, refs, item);
  if (
    !original ||
    original.revision !== claimRevision ||
    original.record.generation !== claimGeneration ||
    original.record.installation !== options.installation ||
    original.record.released ||
    original.record.expiresAt * 1000 <= +options.now()
  ) {
    throw new SavedClaimReleaseRefusal("The claim changed or expired before paused release.");
  }
  deadline = original.record.expiresAt * 1000;
  await assertHead();
  await options.assertPaused();
  candidate = await format.encode(item, {
    generation: claimGeneration,
    expiresAt: original.record.expiresAt,
    released: true,
    submission: null,
  });
  await options.saveReleaseIntent?.(candidate.record.nonce);
  const pushed = await refs
    .compareAndSwap(issue, claimRevision, candidate.body)
    .catch((error: unknown) => {
      if (pushAuthorized) throw uncertainRelease(error);
      throw error;
    });
  if (!pushed) {
    throw new SavedClaimReleaseRefusal(
      "The claim changed before its paused release could be saved.",
    );
  }
  try {
    const confirmed = await readIssueClaim(format, refs, item);
    if (!pushAuthorized || !isDeepStrictEqual(confirmed?.record, candidate.record)) {
      throw new SavedClaimReleaseRefusal("The paused release could not be verified.");
    }
    await assertHead();
  } catch (error) {
    throw uncertainRelease(error);
  }
  return { expiresAt: new Date(deadline).toISOString() };
}

function uncertainRelease(cause: unknown): SavedClaimReleaseRefusal {
  return new SavedClaimReleaseRefusal(
    "The claim update may have landed, but the saved branch and release could not be confirmed. The Builder worktree was kept.",
    { cause },
  );
}

export function createMachineLeasePort(options: MachineClaimOptions): MachineLeasePort {
  return createClaimLeasePort(options, signedFormat(options));
}

/** Unsigned claims schedule Host builds only. They supply no approval or submission evidence. */
export function createUnsignedHostLeasePort(options: UnsignedHostClaimOptions): MachineLeasePort {
  return createClaimLeasePort(options, unsignedHostFormat(options));
}

function createClaimLeasePort(
  options: UnsignedHostClaimOptions,
  format: IssueClaimFormat,
): MachineLeasePort {
  const installation = opaqueId.parse(options.installation);
  const lock = createClaimLock({
    installation,
    store: issueStore(options.refs),
    format,
    now: options.now,
    readHead: (item) => options.readWorkHead(issueOf(item)),
    createdTogether: !format.signed,
  });
  const itemOf = (issue: number) => issueItem(options.repository, issue);
  const workRef = (issue: number) => `refs/heads/${workBranch(issue)}`;

  function lease(issue: number, record: ClaimRecord, seenSince = options.now().getTime()): Lease {
    return {
      issue,
      branch: workBranch(issue),
      installation: record.installation,
      renewedAt: new Date(record.expiresAt * 1000 - CLAIM_TTL_MS).toISOString(),
      expiresAt: new Date(record.expiresAt * 1000).toISOString(),
      seenUnchangedSince: new Date(seenSince).toISOString(),
      protocol: LEAN_PROTOCOL_MAJOR,
      released: record.released,
    };
  }

  async function ownActiveClaim(issue: number) {
    const own = await lock.own(itemOf(issue));
    if (!own) throw new Error("This installation no longer holds the Factory claim.");
    return { current: own.claim, head: own.head, own };
  }

  async function readClaim(issue: number): Promise<ClaimSnapshot | null> {
    return (await lock.observe(itemOf(issue))).claim;
  }

  async function createHostWorkBranch(
    issue: number,
    expectedRevision: string | null,
    fields: ClaimFields,
  ): Promise<ClaimRecord | null> {
    const head = fields.workBase;
    const { refs, verifyWorkBase } = options;
    if (!head || !refs.compareAndSwapWork || !verifyWorkBase)
      throw new Error("Factory lacks atomic work branch creation authority.");
    return lock.writeWithWork(itemOf(issue), expectedRevision, fields, {
      ref: workRef(issue),
      expectedHead: null,
      head,
      async authorize(next) {
        if (!lock.isActive(next.record) || !(await verifyWorkBase(issue, head)))
          throw new Error("Factory claim or branch base changed.");
      },
    });
  }

  async function recoverClaimedWorkBranch(
    issue: number,
    current: ClaimSnapshot,
    head: string | null,
  ): Promise<ClaimRecord> {
    if (!head && current.record.publishedHead)
      throw new Error("Factory's published work branch is missing.");
    const record =
      !head && !format.signed
        ? await createHostWorkBranch(issue, current.revision, {
            generation: current.record.generation,
            workBase: current.record.workBase,
            expiresAt: current.record.expiresAt,
            released: false,
            submission: null,
          })
        : current.record;
    if (!record) throw new Error("Factory claim changed before branch recovery.");
    return record;
  }

  async function confirmLease(
    issue: number,
    head: string | null,
    expected: ClaimRecord,
  ): Promise<Lease> {
    if (!head && format.signed) {
      const current = await readClaim(issue);
      if (!lock.isActive(expected) || !isDeepStrictEqual(current?.record, expected))
        throw new Error("Factory lost the claim before creating its branch.");
      await options.ensureWorkBranch(issue);
    }
    const after = await lock.observe(itemOf(issue));
    const createdBase = head === null ? expected.workBase : undefined;
    if (
      !after.head ||
      (createdBase && after.head !== createdBase) ||
      !isDeepStrictEqual(after.claim?.record, expected) ||
      !lock.isActive(expected)
    ) {
      throw new Error("Factory could not confirm the claim and work branch after acquisition.");
    }
    return lease(issue, expected, after.since);
  }

  return {
    readClaim,
    async readLease(issue) {
      const { claim, since } = await lock.observe(itemOf(issue));
      return claim ? lease(issue, claim.record, since) : null;
    },
    async acquire(issue, generation) {
      const ready = await options.prepare(issue);
      if ("outcome" in ready) return ready;
      const seen = await lock.observe(itemOf(issue));
      const { claim: current, head } = seen;
      if (ready.checkedHeadSha && ready.checkedHeadSha !== head) {
        return {
          outcome: "refused",
          code: "head-moved",
          reason: "Recheck the pull request after its head settles.",
        };
      }
      if (!current && head) {
        return {
          outcome: "refused",
          code: "unsigned-work-branch",
          reason:
            "Reconcile the existing work branch before enabling machine claims for this issue.",
        };
      }
      const result = { ...ready, continueFrom: head ? workBranch(issue) : null };
      const save = (prior: string | null) => {
        const fields = {
          generation: generation ?? randomUUID(),
          ...(!format.signed && ready.workBase ? { workBase: ready.workBase } : {}),
          expiresAt: lock.nextExpiry(),
          released: false,
          submission: null,
        };
        return !head && !format.signed
          ? createHostWorkBranch(issue, prior, fields)
          : lock.write(itemOf(issue), prior, fields);
      };
      const taken = await lock.take(itemOf(issue), seen, save, generation);
      if (taken.kind === "foreign") {
        const { record, since } = taken;
        return { outcome: "foreign", lease: record ? lease(issue, record, since) : null };
      }
      if (taken.kind === "held") {
        const record = await recoverClaimedWorkBranch(issue, taken.claim, head);
        return { outcome: "held", lease: await confirmLease(issue, head, record), ...result };
      }
      return {
        outcome: "claimed",
        lease: await confirmLease(issue, head, taken.record),
        ...result,
      };
    },
    async renew(issue, generation) {
      const renewed = await lock.renew(
        itemOf(issue),
        ({ claim: { record }, head }, expiresAt) => {
          if (!lock.isActive(record)) throw new Error("Factory claim expired before renewal.");
          return {
            generation: record.generation,
            ...(record.workBase ? { workBase: record.workBase } : {}),
            ...(record.publishedHead ? { publishedHead: record.publishedHead } : {}),
            expiresAt,
            released: false,
            submission: head === record.submission?.head ? record.submission : null,
          };
        },
        generation,
      );
      if (renewed.kind === "not-held")
        throw new Error("This installation no longer holds the Factory claim.");
      if (renewed.kind === "changed") throw new Error("Factory claim changed during renewal.");
      return lease(issue, renewed.record);
    },
    async release(issue, why, generation) {
      const released = await lock.release(
        itemOf(issue),
        ({ claim: { record } }) => ({
          generation: record.generation,
          expiresAt: record.expiresAt,
          released: true,
          submission: null,
        }),
        async ({ claim, head: workHead }) => {
          if (why === "takeover")
            throw new Error("Acquire an expired Factory claim to take it over.");
          if (!lock.isActive(claim.record))
            throw new Error("Factory claim expired before release.");
          if (why === "done") return;
          const head = sha.parse(
            await options.pushSavedWork(issue, { claimRevision: claim.revision, workHead }),
          );
          if (head !== (await options.readWorkHead(issue)) || !lock.isActive(claim.record)) {
            throw new Error(
              "Factory could not confirm the saved work head before releasing its claim.",
            );
          }
        },
        generation,
      );
      if (released.kind === "expired") throw new Error("Factory claim expired before release.");
      if (released.kind === "changed") throw new Error("Factory claim changed before release.");
    },
    expired(entries, now) {
      return entries.filter(
        (entry) =>
          !entry.released &&
          mayTakeOver(
            {
              expiresAtMs: Date.parse(entry.expiresAt),
              since: Date.parse(entry.seenUnchangedSince),
            },
            now.getTime(),
          ),
      );
    },
    async advanceUnstartedBase(issue, transition, authorize) {
      const { from, to, generation, nextGeneration } = transition;
      const { current, head, own } = await ownActiveClaim(issue);
      if (
        format.signed ||
        !options.refs.compareAndSwapWork ||
        !options.verifyWorkBase ||
        current.record.generation !== generation ||
        generation === nextGeneration ||
        head !== from ||
        current.record.workBase !== from ||
        current.record.publishedHead ||
        current.record.submission
      )
        throw new Error("Factory cannot advance this claim and work branch.");
      const verifyBase = options.verifyWorkBase;
      const fields = {
        generation: nextGeneration,
        workBase: to,
        expiresAt: lock.nextExpiry(),
        released: false,
        submission: null,
      };
      const outcome = await lock.push(itemOf(issue), own, fields, {
        ref: workRef(issue),
        expectedHead: from,
        head: to,
        async authorize() {
          const ready = await options.prepare(issue);
          if (
            "outcome" in ready ||
            ready.checkedHeadSha ||
            ready.workBase !== to ||
            !(await verifyBase(issue, to))
          )
            throw new Error(
              "The issue or current default branch no longer permits claim recovery.",
            );
          await authorize();
        },
      });
      if (outcome === "expired") throw new Error("The original claim expired before recovery.");
      if (outcome === "changed")
        throw new Error("Another update won the claim or issue branch during recovery.");
    },
    async publishWork(update) {
      const { issue, claimRevision, claimGeneration, expectedHead, head, builderProviderType } =
        update;
      const { current, head: observedHead, own } = await ownActiveClaim(issue);
      if (
        !options.refs.compareAndSwapWork ||
        current.revision !== claimRevision ||
        current.record.generation !== claimGeneration ||
        observedHead !== expectedHead ||
        head === expectedHead
      )
        throw new Error("Factory publication no longer matches the claim and work branch.");

      const fields = {
        generation: claimGeneration,
        expiresAt: current.record.expiresAt,
        released: false,
        ...(format.signed
          ? { submission: { head, builderProviderType } }
          : { workBase: current.record.workBase, publishedHead: head, submission: null }),
      };
      const outcome = await lock.push(itemOf(issue), own, fields, {
        ref: workRef(issue),
        expectedHead,
        head,
        sourceGitDirectory: update.sourceGitDirectory,
        authorize: () => update.authorize(),
      });
      if (outcome === "expired") throw new Error("Factory claim expired before publication.");
      if (outcome === "changed")
        throw new Error("Factory publication lost the claim or work-branch race.");
      const confirmed = await ownActiveClaim(issue);
      if (
        confirmed.current.record.generation !== claimGeneration ||
        (format.signed
          ? confirmed.current.record.submission?.head !== head ||
            confirmed.current.record.submission.builderProviderType !== builderProviderType
          : confirmed.current.record.publishedHead !== head) ||
        confirmed.head !== head
      )
        throw new Error("Factory could not confirm the atomic publication.");
    },
    async registerSubmission(issue, expectedRevision, intendedHead, builderProviderType) {
      if (!format.signed)
        throw new Error("Unsigned Host claims cannot register trusted submissions.");
      sha.parse(intendedHead);
      const { current, head } = await ownActiveClaim(issue);
      if (
        current.revision !== expectedRevision ||
        intendedHead !== head ||
        !lock.isActive(current.record)
      ) {
        throw new Error("Factory submission no longer matches the claim and work branch.");
      }
      const saved = await lock.write(itemOf(issue), current.revision, {
        generation: current.record.generation,
        expiresAt: current.record.expiresAt,
        released: false,
        submission: { head: intendedHead, builderProviderType },
      });
      if (!saved) throw new Error("Factory claim changed before the submission was registered.");
    },
    async readSubmission(issue, pullHead) {
      if (!format.signed) return null;
      const { claim: current, head } = await lock.observe(itemOf(issue));
      if (
        !current ||
        !lock.isActive(current.record) ||
        current.record.submission?.head !== pullHead ||
        head !== pullHead
      )
        return null;
      const after = await lock.observe(itemOf(issue));
      return after.claim?.revision === current.revision &&
        lock.isActive(after.claim.record) &&
        after.head === pullHead
        ? after.claim
        : null;
    },
    async deleteCompletedClaim(issue, expectedRevision) {
      if (!(await options.isPrimary()))
        throw new Error("Only the Factory primary can delete a completed claim.");
      if ((await readClaim(issue))?.revision !== expectedRevision) return false;
      return lock.remove(itemOf(issue), expectedRevision);
    },
  };
}

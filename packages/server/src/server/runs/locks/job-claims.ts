import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  CLAIM_TTL_MS,
  createClaimLock,
  type ClaimFormat,
  type ClaimStore,
  type EncodedClaim,
} from "./claim-lock.js";
import { isSignedBy, readClaimKeys, signFor, type KeySource } from "./claim-signature.js";
import { elapsedMs } from "./elapsed-clock.js";
import type { HoldVerdict, WorkClaims } from "./work-claims.js";
import { sameRepository, type JobItem, type WorkItem } from "./work-item.js";

/** Claims on jobs that run one at a time in a repository, such as merge, release and intake. */

/**
 * What a Host writes when it holds a job. Hosts of different versions read each other's claims,
 * so a new fact goes into `extensions`, under a name of its own. Raise the version only for a
 * change that an older Host must not ignore: it will then refuse the claim and leave it alone.
 */
const recordSchema = z.strictObject({
  version: z.literal(1),
  installation: z.string().regex(/^[A-Za-z0-9_/-]{1,160}$/),
  generation: z.string().uuid(),
  nonce: z.string().uuid(),
  /**
   * How long the claim was made to last. Every reader goes by this, not by a time of its own, so
   * Hosts may differ. At most a week, so a wrong value cannot keep a job from everyone for good.
   */
  durationSeconds: z
    .number()
    .int()
    .min(60)
    .max(7 * 24 * 60 * 60),
  expiresAt: z.number().int().positive().max(8_640_000_000_000).safe(),
  released: z.boolean(),
  /** Facts a reader may not know. It ignores those, and a holder keeps them when it renews. */
  extensions: z.record(z.string(), z.unknown()),
});
const subject = { repository: z.string(), job: z.string(), record: recordSchema };
const signedSchema = z.strictObject({
  kind: z.literal("signed-job"),
  ...subject,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
const unsignedSchema = z.strictObject({ kind: z.literal("unsigned-job"), ...subject });

type JobRecord = z.infer<typeof recordSchema>;
type JobFields = Pick<JobRecord, "generation" | "expiresAt" | "released" | "extensions"> &
  Partial<Pick<JobRecord, "durationSeconds">>;

export interface JobClaimOptions {
  /** `owner/name`. Items of any other repository are refused. */
  repository: string;
  installation: string;
  store: ClaimStore;
  now(): Date;
  /** A clock nobody can set. Left out, the real one. */
  elapsedMs?(): number;
  /**
   * Without keys, claims are unsigned: anyone who can push to the repository could write one. A
   * Host with keys refuses an unsigned claim, and a Host without them refuses a signed one.
   */
  keys: KeySource | null;
}

/** The first entry keeps a signature on a job from ever passing for one on an issue. */
function signingBytes(repository: string, job: string, record: JobRecord): Uint8Array {
  return Buffer.from(
    JSON.stringify([
      "vorteo/lock/job/v1",
      repository,
      job,
      record.installation,
      record.generation,
      record.nonce,
      record.durationSeconds,
      record.expiresAt,
      record.released,
      record.extensions,
    ]),
  );
}

/** This Host understands the claim and does not accept it. `durationSeconds` is what it states. */
class RefusedClaimError extends Error {
  constructor(
    message: string,
    readonly durationSeconds: number,
  ) {
    super(message);
  }
}

function contentOf(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Throws a plain error for anything else, which a newer Vorteo may well have written. */
function parseClaim(body: string) {
  const parsed = z
    .discriminatedUnion("kind", [signedSchema, unsignedSchema])
    .safeParse(contentOf(body));
  if (!parsed.success)
    throw new Error("This Vorteo does not understand the claim. A newer one may have written it.");
  return parsed.data;
}

function jobFormat(
  options: Pick<JobClaimOptions, "repository" | "installation" | "keys">,
): ClaimFormat<JobRecord, JobFields> {
  const { installation } = options;
  const repository = options.repository.toLowerCase();

  function jobOf(item: WorkItem): JobItem {
    if (item.kind !== "job" || !sameRepository(item.repository, repository))
      throw new Error("This claim store holds the jobs of one repository.");
    return item;
  }

  return {
    async decode(item, body) {
      const job = jobOf(item).name;
      // Read before anything is judged, and only once, so all of it is judged by the same list.
      const keys = options.keys && (await readClaimKeys(options.keys, installation));
      const parsed = parseClaim(body);
      const { record } = parsed;
      const refuse = (why: string) => new RefusedClaimError(why, record.durationSeconds);
      if (!keys && parsed.kind === "signed-job")
        throw new Error("The claim is signed, and this Host has no keys to check it with.");
      if (keys && parsed.kind === "unsigned-job") throw refuse("The job claim is not signed.");
      if (parsed.repository !== repository || parsed.job !== job)
        throw refuse("The claim belongs to a different job or repository.");
      if (keys && parsed.kind === "signed-job") {
        const bytes = signingBytes(repository, parsed.job, record);
        if (!(await isSignedBy(keys, record.installation, bytes, parsed.signature)))
          throw refuse(
            `The job claim's signature is invalid by the keys this Host has for ${record.installation}.`,
          );
      }
      return record;
    },
    async encode(item, fields): Promise<EncodedClaim<JobRecord>> {
      const job = jobOf(item).name;
      const record = recordSchema.parse({
        version: 1,
        installation,
        nonce: randomUUID(),
        durationSeconds: CLAIM_TTL_MS / 1000,
        ...fields,
      });
      const content = { repository, job, record };
      const source = options.keys;
      if (!source) {
        const body = JSON.stringify(unsignedSchema.parse({ kind: "unsigned-job", ...content }));
        return { record, body, async assertCurrent() {} };
      }
      const bytes = signingBytes(repository, job, record);
      const signature = await signFor(
        await readClaimKeys(source, installation),
        installation,
        bytes,
      );
      if (!signature) throw new Error("This installation's signing key is not enrolled.");
      const body = JSON.stringify(
        signedSchema.parse({ kind: "signed-job", ...content, signature }),
      );
      return {
        record,
        body,
        async assertCurrent() {
          const keysNow = await readClaimKeys(source, installation);
          if (!(await isSignedBy(keysNow, installation, bytes, signature)))
            throw new Error("This installation's signing key is no longer enrolled.");
        },
      };
    },

    lastsMs: (record) => record.durationSeconds * 1000,
  };
}

export function createJobClaims(options: JobClaimOptions): WorkClaims {
  const { installation, store, now } = options;
  const lock = createClaimLock({
    installation,
    store,
    format: jobFormat(options),
    now,
    elapsedMs: options.elapsedMs ?? elapsedMs,
  });

  async function check(item: WorkItem, generation: string): Promise<HoldVerdict> {
    const held = await lock.own(item, generation);
    return held
      ? { kind: "held", expiresAtMs: held.claim.record.expiresAt * 1000 }
      : { kind: "lost" };
  }

  async function renew(item: WorkItem, generation: string): Promise<HoldVerdict> {
    const outcome = await lock.renew(
      item,
      ({ claim }, expiresAt) => ({
        generation,
        expiresAt,
        released: false,
        extensions: claim.record.extensions,
      }),
      generation,
    );
    // What changed it may be an earlier renewal of this very claim that landed late.
    if (outcome.kind === "changed") return check(item, generation);
    if (outcome.kind === "not-held") return { kind: "lost" };
    return { kind: "held", expiresAtMs: outcome.record.expiresAt * 1000 };
  }

  return {
    check,
    renew,
    async take(item, generation) {
      const taken = await lock.take(
        item,
        await lock.observe(item),
        (expected) =>
          lock.write(item, expected, {
            generation,
            expiresAt: lock.nextExpiry(),
            released: false,
            extensions: {},
          }),
        generation,
      );
      if (taken.kind === "foreign")
        return { kind: "elsewhere", installation: taken.record?.installation ?? null };
      // One it already had is written anew. A new one is read back, so that a claim somebody
      // replaced at once is not reported as taken.
      const held = await (taken.kind === "held" ? renew : check)(item, generation);
      if (held.kind === "lost") return { kind: "elsewhere", installation: null };
      return { kind: "taken", expiresAtMs: held.expiresAtMs, continueFrom: null };
    },
    async release(item, generation) {
      const release = () =>
        lock.release(
          item,
          ({ claim }) => ({
            generation,
            expiresAt: claim.record.expiresAt,
            released: true,
            extensions: {},
          }),
          undefined,
          generation,
        );
      // What changed it may be a renewal of this very claim, which would then stay held.
      if ((await release()).kind !== "changed" || (await release()).kind !== "changed") return;
      throw new Error("The claim kept changing and may not have been released.");
    },
    async push(item, generation, { ref, expectedHead, head, sourceGitDirectory, authorize }) {
      const held = await lock.own(item, generation);
      if (!held) return "lost";
      // The claim runs out when it did before, so it must also say it was made to last as long.
      const { expiresAt, durationSeconds, extensions } = held.claim.record;
      const outcome = await lock.push(
        item,
        held,
        { generation, expiresAt, durationSeconds, released: false, extensions },
        {
          ref,
          expectedHead,
          head,
          sourceGitDirectory,
          fastForwardOnly: true,
          claimProvesPush: true,
          authorize: async () => authorize?.(),
        },
      );
      if (outcome === "pushed") return "pushed";
      if ((await check(item, generation)).kind === "lost") return "lost";
      throw new Error("The branch moved before the push. The claim is still held.");
    },
  };
}

export interface JobClaimReport {
  kind:
    | "none"
    /** This Host accepts the claim, so there is nothing to repair. */
    | "valid"
    /** This Host does not accept the claim. The message says what is missing before it may go. */
    | "refused"
    | "removed"
    /** It is no longer the claim that the person looked at. */
    | "changed"
    /** This Host could not find out, or does not understand the claim. */
    | "not-checked"
    /** The removal was sent, and it is not known whether it went through. */
    | "not-confirmed";
  /** The claim that was looked at. A person confirms this one. Null when there was none to read. */
  revision: string | null;
  /** For the person who asked. */
  message: string;
}

/** A person looked at the claim with this revision, knows its holder has stopped, and says so. */
export interface PersonsConfirmation {
  revision: string;
}

/** A clock this far ahead of the other is worth telling a person about. */
const WRONG_CLOCK_MS = 5 * 60 * 1000;

const minutes = (ms: number): number => Math.ceil(ms / 60_000);

/**
 * Repairs for a person to ask for, never something a run does. A claim that this Host does not
 * accept is never taken over, so it blocks its job for good. That happens when the claim's Host left
 * the list of keys, or when it was written unsigned before there were keys.
 *
 * A claim can look just as wrong while its holder is at work: this Host's list of keys may be old.
 * So asking only reports. A claim is removed when all of this holds:
 * - this Host understands the claim, and refuses it by one reading of a list that knows this Host;
 * - this process has seen it unchanged for as long as it says it lasts, which no live holder allows;
 * - a person confirmed this very claim.
 */
export function createJobClaimRepair(
  options: JobClaimOptions,
): (name: string, confirmed?: PersonsConfirmation) => Promise<JobClaimReport> {
  const { repository, store } = options;
  const format = jobFormat(options);
  const elapsed = options.elapsedMs ?? elapsedMs;
  const seen = new Map<string, { revision: string; since: number }>();

  function unchangedFor(name: string, revision: string): number {
    const before = seen.get(name);
    if (before?.revision === revision) return elapsed() - before.since;
    seen.set(name, { revision, since: elapsed() });
    return 0;
  }

  function describe(record: JobRecord): string {
    if (record.released) return "The claim is valid. It was given back, so the job is free.";
    const lastsMs = record.durationSeconds * 1000;
    const endsAtMs = record.expiresAt * 1000;
    const clocks =
      endsAtMs - lastsMs - options.now().getTime() > WRONG_CLOCK_MS
        ? " It is dated ahead of this Host's clock, so one of the two clocks is wrong."
        : "";
    return `The claim is valid. ${record.installation} wrote it, dated to run out at ${new Date(endsAtMs).toISOString()}.${clocks} Another Host can take the job once it has seen the claim unchanged for ${minutes(lastsMs)} minutes, whatever the date.`;
  }

  async function remove(job: JobItem, revision: string, why: string): Promise<JobClaimReport> {
    try {
      if (await store.compareAndSwap(job, revision, null))
        return { kind: "removed", revision, message: `${why} It was removed.` };
      const message = "The claim changed just now, so nothing was removed. Look again.";
      return { kind: "changed", revision, message };
    } catch (error) {
      const message = `${why} Its removal could not be confirmed, so look again. ${messageOf(error)}`;
      return { kind: "not-confirmed", revision, message };
    }
  }

  /** What to say of a claim this Host accepts, or its refusal. Throws when it cannot tell. */
  async function refusalOf(job: JobItem, body: string): Promise<string | RefusedClaimError> {
    try {
      return describe(await format.decode(job, body));
    } catch (error) {
      if (error instanceof RefusedClaimError) return error;
      throw error;
    }
  }

  return async (name, confirmed) => {
    const job: JobItem = { kind: "job", repository, name };
    let revision: string | null = null;
    try {
      const stored = await store.read(job);
      if (!stored)
        return { kind: "none", revision, message: "There is no claim. The job is free." };
      revision = stored.revision;
      const unchangedMs = unchangedFor(name, revision);
      if (confirmed && confirmed.revision !== revision) {
        const message = "This is not the claim you looked at, so nothing was removed. Look again.";
        return { kind: "changed", revision, message };
      }
      const refusal = await refusalOf(job, stored.body);
      if (typeof refusal === "string") return { kind: "valid", revision, message: refusal };
      const missing: string[] = [];
      const waitMs = refusal.durationSeconds * 1000 - unchangedMs;
      if (waitMs > 0)
        missing.push(`this Host has seen it unchanged for ${minutes(waitMs)} more minutes`);
      if (!confirmed) missing.push("a person confirms that its holder has stopped");
      if (!missing.length) return await remove(job, revision, refusal.message);
      const message = `${refusal.message} Nothing was removed. It can be removed once ${missing.join(" and ")}. If its holder is at work, this Host's list of keys may be out of date.`;
      return { kind: "refused", revision, message };
    } catch (error) {
      const message = `The claim could not be checked, so it was left alone. ${messageOf(error)}`;
      return { kind: "not-checked", revision, message };
    }
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  CLAIM_TTL_MS,
  createClaimLock,
  isDatedAhead,
  type ClaimFormat,
  type ClaimStore,
  type EncodedClaim,
} from "./claim-lock.js";
import { isSignedBy, signFor, type ClaimKeys } from "./claim-signature.js";
import type { HoldVerdict, WorkClaims } from "./work-claims.js";
import { sameRepository, type JobItem, type WorkItem } from "./work-item.js";

/** Claims on jobs that run one at a time in a repository, such as merge, release and intake. */

/**
 * How far ahead of the reader's clock a job claim may be dated. A holder renews with an hour left,
 * so a clock up to an hour slow never makes its claim look run out to others. This gives a clock
 * that is fast the same hour, and covers a missed change to or from summer time. The five minutes
 * are for ordinary drift on top. Shorter would cost a live holder its claim over such a mistake.
 * Longer would only make others wait longer for a claim nobody renews.
 */
const MAX_AHEAD_MS = CLAIM_TTL_MS / 2 + 5 * 60 * 1000;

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
const newerSchema = z.object({ record: z.object({ version: z.number().int().min(2) }) });

type JobRecord = z.infer<typeof recordSchema>;
type JobFields = Pick<JobRecord, "generation" | "expiresAt" | "released" | "extensions"> &
  Partial<Pick<JobRecord, "durationSeconds">>;

export interface JobClaimOptions {
  /** `owner/name`. Items of any other repository are refused. */
  repository: string;
  installation: string;
  store: ClaimStore;
  now(): Date;
  /**
   * Without keys, claims are unsigned: anyone who can push to the repository could write one. A
   * Host with keys refuses an unsigned claim, and a Host without them refuses a signed one.
   */
  keys: ClaimKeys | null;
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

/** The claim is known to be wrong. Any other error means this Host could not check it. */
class InvalidClaimError extends Error {}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (cause) {
    throw new InvalidClaimError("It is not a job claim.", { cause });
  }
}

function parseClaim(body: string, hasKeys: boolean) {
  const content = parseJson(body);
  const signed = signedSchema.safeParse(content);
  const unsigned = unsignedSchema.safeParse(content);
  if (hasKeys && signed.success) return signed.data;
  if (!hasKeys && unsigned.success) return unsigned.data;
  if (signed.success) throw new Error("It is signed, and this Host has no keys to check it with.");
  if (unsigned.success) throw new InvalidClaimError("The job claim is not signed.");
  if (newerSchema.safeParse(content).success) throw new Error("A newer Vorteo wrote it.");
  throw new InvalidClaimError("It is not a job claim.");
}

function jobFormat(
  options: Pick<JobClaimOptions, "repository" | "installation" | "keys">,
): ClaimFormat<JobRecord, JobFields> {
  const { installation, keys } = options;
  const repository = options.repository.toLowerCase();

  function jobOf(item: WorkItem): JobItem {
    if (item.kind !== "job" || !sameRepository(item.repository, repository))
      throw new Error("This claim store holds the jobs of one repository.");
    return item;
  }

  return {
    async decode(item, body) {
      const job = jobOf(item).name;
      const parsed = parseClaim(body, keys !== null);
      const { record } = parsed;
      if (parsed.repository !== repository || parsed.job !== job)
        throw new InvalidClaimError("The claim belongs to a different job or repository.");
      if (keys && parsed.kind === "signed-job") {
        const bytes = signingBytes(repository, parsed.job, record);
        if (!(await isSignedBy(keys, record.installation, bytes, parsed.signature)))
          throw new InvalidClaimError("The job claim's signature is invalid.");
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
      if (!keys) {
        const body = JSON.stringify(unsignedSchema.parse({ kind: "unsigned-job", ...content }));
        return { record, body, async assertCurrent() {} };
      }
      const bytes = signingBytes(repository, job, record);
      const signature = await signFor(keys, installation, bytes);
      if (!signature) throw new Error("This installation's signing key is not enrolled.");
      const body = JSON.stringify(
        signedSchema.parse({ kind: "signed-job", ...content, signature }),
      );
      return {
        record,
        body,
        async assertCurrent() {
          if (!(await isSignedBy(keys, installation, bytes, signature)))
            throw new Error("This installation's signing key is no longer enrolled.");
        },
      };
    },

    lastsMs: (record) => record.durationSeconds * 1000,
    maxAheadMs: MAX_AHEAD_MS,
  };
}

export function createJobClaims(options: JobClaimOptions): WorkClaims {
  const { installation, store, now } = options;
  const lock = createClaimLock({ installation, store, format: jobFormat(options), now });

  async function check(item: WorkItem, generation: string): Promise<HoldVerdict> {
    const held = await lock.own(item, generation);
    return held
      ? { kind: "held", expiresAtMs: held.claim.record.expiresAt * 1000 }
      : { kind: "lost" };
  }

  return {
    check,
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
      // Read it back, so a claim somebody replaced at once is not reported as taken.
      const held = await check(item, generation);
      if (held.kind === "lost") return { kind: "elsewhere", installation: null };
      return { kind: "taken", expiresAtMs: held.expiresAtMs, continueFrom: null };
    },
    async renew(item, generation) {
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

/** What the repair found and did. The message is for the person who asked for it. */
export interface JobClaimRepair {
  kind:
    | "removed"
    /** This Host can read the claim, so there is nothing to repair. */
    | "valid"
    /** Valid, but dated too far ahead. Nobody holds it, and a Host can take it over by itself. */
    | "dated-ahead"
    /** It is no longer the claim that was looked at. */
    | "changed"
    /** This Host could not find out whether the claim is valid. */
    | "not-checked"
    /** The claim is invalid, and it is not known whether its removal went through. */
    | "not-confirmed";
  message: string;
}

const CHANGED: JobClaimRepair = {
  kind: "changed",
  message: "The claim is no longer the one you looked at, so nothing was removed. Look again.",
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type RepairOptions = Pick<
  JobClaimOptions,
  "repository" | "installation" | "keys" | "store" | "now"
>;

/** Throws when this Host cannot tell whether the claim is valid. */
async function judge(options: RepairOptions, job: JobItem, body: string) {
  const { installation, keys, now } = options;
  const format = jobFormat(options);
  try {
    const record = await format.decode(job, body);
    const runsOut = `It is from ${record.installation} and runs out at ${new Date(record.expiresAt * 1000).toISOString()}`;
    if (!record.released && isDatedAhead(format, record, now().getTime())) {
      const message = `The claim is dated too far ahead, so one of the clocks is wrong. ${runsOut}. It was left alone. Nobody holds it, and another Host can take the job after seeing the claim unchanged for ${record.durationSeconds / 60} minutes.`;
      return { kind: "dated-ahead", message } as const;
    }
    const end = record.released ? "It was given back, so the job is free." : `${runsOut}.`;
    return { kind: "valid", message: `The claim is valid and was left alone. ${end}` } as const;
  } catch (error) {
    if (!(error instanceof InvalidClaimError)) throw error;
    // A list of keys without this Host's own did not load properly, and would call any claim wrong.
    if (keys && !(await signFor(keys, installation, Buffer.from("vorteo/lock/own-key/v1"))))
      throw new Error("This Host's own key is not in the list of keys.", { cause: error });
    return { kind: "invalid", message: error.message } as const;
  }
}

/**
 * A repair for a person to ask for, never something a run does. A claim that is invalid to this
 * Host is never taken over, so it blocks its job for good. That happens when its Host left the list
 * of keys, or when it was written unsigned before there were keys.
 *
 * Find out first that the claim's holder has stopped: this Host cannot tell. Only the claim at
 * `revision`, the one that was looked at, is deleted, and only when it is known to be invalid. A
 * claim this Host could not check, or one by a newer Vorteo, is left alone. Never throws.
 */
export async function removeUnreadableJobClaim(
  options: RepairOptions,
  name: string,
  revision: string,
): Promise<JobClaimRepair> {
  const { store, repository } = options;
  const job: JobItem = { kind: "job", repository, name };
  let reason: string;
  try {
    const stored = await store.read(job);
    if (stored?.revision !== revision) return CHANGED;
    const { kind, message } = await judge(options, job, stored.body);
    if (kind !== "invalid") return { kind, message };
    reason = message;
  } catch (error) {
    const message = `The claim could not be checked, so it was left alone. ${messageOf(error)}`;
    return { kind: "not-checked", message };
  }
  try {
    if (!(await store.compareAndSwap(job, revision, null))) return CHANGED;
  } catch (error) {
    const message = `The claim is invalid, but its removal could not be confirmed. Look at it again. ${messageOf(error)}`;
    return { kind: "not-confirmed", message };
  }
  return { kind: "removed", message: `The invalid claim was removed. ${reason}` };
}

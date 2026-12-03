import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { FactoryGitHub, GitHubResponse } from "../project/claims.js";
import { projectFactoryClaimBranch } from "@getpaseo/server/factory-project";
import type { ClaimState } from "../project/state.js";
import { readTrustedAccounts } from "../project/trust.js";
import type { LaunchLedger } from "./runners.js";
import { LEAN_PROTOCOL_MAJOR, type LeanStateStore } from "./types.js";

const issueNumber = z.number().int().positive();
const issueComment = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("lease"),
    issue: issueNumber,
    previous: z.string().min(1).nullable(),
    release: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("same-account"),
    issue: issueNumber,
    reviewer: z.string().min(1),
    head: z.string().regex(/^[0-9a-f]{40}$/u),
  }),
]);
export type IssueComment = z.infer<typeof issueComment>;
type Disclosure = Extract<IssueComment, { kind: "same-account" }>;
interface Written {
  body: string;
  response: GitHubResponse;
}
export interface CommentClient extends FactoryGitHub {
  writeIssueComment?(intent: IssueComment): Promise<Written>;
}
interface CommentContext {
  repository: string;
  projectId: string;
  here: string;
  now(): Date;
  leaseTtlMs: number;
}
export const sameAccountDisclosure =
  "The Reviewer used the Builder's account in a separate, clean session. Factory recorded why the eligible alternatives could not be used.";

function key(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function disclosureReceipt(projectId: string, intent: Disclosure) {
  const id = key("same-account", intent.issue, intent.head, intent.reviewer);
  return { id, marker: `<!-- factory-runtime v1 receipt=${key(projectId, intent.issue, id)} -->` };
}

function leaseBody(installation: string, expires: string, releasedAt: string | null) {
  const released = releasedAt ? ` released=${releasedAt}` : "";
  return [
    "(AI Generated)",
    "",
    `<!-- factory-lease v1 installation=${installation} protocol=${LEAN_PROTOCOL_MAJOR} expires=${expires}${released} -->`,
    releasedAt ? "Factory released the issue lease." : "Factory holds the issue lease.",
  ].join("\n");
}

function isLeaseBody(body: string, installation: string) {
  const marker = / expires=([0-9TZ:.-]+)(?: released=([0-9TZ:.-]+))? -->/u.exec(body);
  return !!marker && body === leaseBody(installation, marker[1], marker[2] ?? null);
}

function updateLeaseComment(backend: FactoryGitHub, nodeId: string, body: string) {
  return backend.rest("POST", "graphql", {
    query:
      "mutation($id:ID!,$body:String!) { updateIssueComment(input:{id:$id,body:$body}) { issueComment { id } } }",
    variables: { id: nodeId, body },
  });
}

export async function sendIssueComment(
  backend: FactoryGitHub,
  ctx: CommentContext,
  intent: IssueComment,
): Promise<Written> {
  const route = `repos/${ctx.repository}/issues/${intent.issue}/comments`;
  if (intent.kind === "same-account") {
    const { marker } = disclosureReceipt(ctx.projectId, intent);
    const body = `(AI Generated)\n\n${sameAccountDisclosure}\n\n${marker}`;
    return { body, response: await backend.rest("POST", route, { body }) };
  }
  const now = ctx.now();
  const expires = new Date(+now + ctx.leaseTtlMs).toISOString();
  const body = leaseBody(ctx.here, expires, intent.release ? now.toISOString() : null);
  const response =
    intent.previous === null
      ? await backend.rest("POST", route, { body })
      : await updateLeaseComment(backend, intent.previous, body);
  return { body, response };
}

interface LeaseCommentIdentity {
  nodeId: string;
  id: number;
  issueUrl: string;
  authorId: number;
}

interface PauseLeaseIntent {
  comment: LeaseCommentIdentity;
  attemptId: string;
  previous: string;
  body: string;
}

interface CommentLedger extends LaunchLedger {
  runtimeClaims?: Record<string, ClaimState>;
  rehearsalLeaseComments?: Record<string, LeaseCommentIdentity | null>;
  pausedLeaseReleases?: Record<string, PauseLeaseIntent>;
}

const listedLeaseComment = z.object({
  id: z.number().int().positive(),
  node_id: z.string().min(1),
  issue_url: z.url(),
  body: z.string(),
  user: z.object({ id: z.number().int().positive(), login: z.string().min(1) }).nullable(),
});

const createdLeaseComment = z.object({
  id: z.number().int().positive(),
  node_id: z.string().min(1),
  user: z.object({ id: z.number().int().positive() }),
  issue_url: z.url(),
  body: z.string(),
});

function parseCreatedLeaseIdentity(
  body: unknown,
  expectedBody: string,
  repository: string,
  issue: number,
): LeaseCommentIdentity {
  const saved = createdLeaseComment.parse(body);
  const issueUrl = `https://api.github.com/repos/${repository}/issues/${issue}`;
  if (saved.body !== expectedBody || saved.issue_url.toLowerCase() !== issueUrl.toLowerCase()) {
    throw new Error("GitHub returned a lease comment for a different issue or body.");
  }
  return {
    id: saved.id,
    nodeId: saved.node_id,
    issueUrl: saved.issue_url,
    authorId: saved.user.id,
  };
}

export async function recordLiveIssueComment(
  backend: FactoryGitHub,
  ctx: CommentContext & { issue: number; state: LeanStateStore },
  intent: IssueComment,
): Promise<Written> {
  const parsed = issueComment.parse(intent);
  const receipt = JSON.stringify([ctx.repository, ctx.here, ctx.issue]);
  const branch = projectFactoryClaimBranch(ctx.issue);
  let expectedAttemptId: string | null = null;
  let priorHadReceipt = false;
  let priorReceipt: LeaseCommentIdentity | null | undefined;
  if (parsed.kind === "lease" && parsed.previous === null) {
    const before: CommentLedger = await ctx.state.read(ctx.projectId);
    const claim = before.runtimeClaims?.[ctx.issue];
    if (claim?.status === "held" && claim.branch === branch) {
      expectedAttemptId = claim.attemptId;
    }
    priorHadReceipt = Object.hasOwn(before.rehearsalLeaseComments ?? {}, receipt);
    priorReceipt = before.rehearsalLeaseComments?.[receipt];
  }
  const result = await sendIssueComment(backend, ctx, parsed);
  if (
    parsed.kind === "lease" &&
    parsed.previous === null &&
    result.response.status === 201 &&
    expectedAttemptId !== null &&
    priorReceipt !== null
  ) {
    const identity = parseCreatedLeaseIdentity(
      result.response.body,
      result.body,
      ctx.repository,
      ctx.issue,
    );
    await ctx.state.mutate(ctx.projectId, (data: CommentLedger) => {
      const claim = data.runtimeClaims?.[ctx.issue];
      const currentHasReceipt = Object.hasOwn(data.rehearsalLeaseComments ?? {}, receipt);
      const currentReceipt = data.rehearsalLeaseComments?.[receipt];
      if (
        claim?.status !== "held" ||
        claim.branch !== branch ||
        claim.attemptId !== expectedAttemptId ||
        currentReceipt === null ||
        currentHasReceipt !== priorHadReceipt ||
        !isDeepStrictEqual(currentReceipt, priorReceipt)
      )
        return;
      (data.rehearsalLeaseComments ??= {})[receipt] = identity;
    });
  }
  return result;
}

function pauseLeaseClaimAndLease(data: CommentLedger, issue: number, here: string) {
  const claim = data.runtimeClaims?.[issue];
  const lease = data.leases[issue];
  if (
    claim?.status !== "held" ||
    claim.branch !== projectFactoryClaimBranch(issue) ||
    lease?.installation !== here ||
    lease.issue !== issue ||
    lease.branch !== claim.branch ||
    lease.protocol !== LEAN_PROTOCOL_MAJOR ||
    lease.released
  )
    throw new Error("Factory pause requires the recorded claim and exact lease comment.");
  return { claim, lease };
}

function pauseLeaseSource(data: CommentLedger, issue: number, here: string, receipt: string) {
  const { claim, lease } = pauseLeaseClaimAndLease(data, issue, here);
  const comment = data.rehearsalLeaseComments?.[receipt];
  if (!comment)
    throw new Error("Factory pause requires the recorded claim and exact lease comment.");
  return { comment, attemptId: claim.attemptId, previous: leaseBody(here, lease.expiresAt, null) };
}

async function listIssueCommentsStrict(
  backend: FactoryGitHub,
  repository: string,
  issue: number,
): Promise<Array<z.infer<typeof listedLeaseComment>>> {
  const byId = new Map<number, z.infer<typeof listedLeaseComment>>();
  const maxPages = 50;
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await backend.rest(
      "GET",
      `repos/${repository}/issues/${issue}/comments?per_page=100&page=${page}`,
    );
    if (response.status !== 200 || !Array.isArray(response.body))
      throw new Error("Factory pause could not read issue comments to verify the lease.");
    for (const raw of response.body) {
      const parsed = listedLeaseComment.safeParse(raw);
      if (!parsed.success)
        throw new Error("Factory pause received an invalid issue comment record.");
      byId.set(parsed.data.id, parsed.data);
    }
    if (response.body.length < 100) return [...byId.values()];
  }
  throw new Error("Factory pause could not inspect every issue comment.");
}

async function resolveUnrecordedPausedLeaseComment(
  backend: FactoryGitHub,
  ctx: PausedLeaseRelease,
  receipt: string,
): Promise<void> {
  const { state, projectId, repository, here, issue } = ctx;
  const before: CommentLedger = await state.read(projectId);
  if (Object.hasOwn(before.rehearsalLeaseComments ?? {}, receipt)) return;
  const { claim, lease } = pauseLeaseClaimAndLease(before, issue, here);
  const [actorResponse, trusted] = await Promise.all([
    backend.rest("GET", "user"),
    readTrustedAccounts(backend, repository),
  ]);
  const actor = z
    .object({ id: z.number().int().positive(), login: z.string().min(1) })
    .safeParse(actorResponse.body);
  if (actorResponse.status !== 200 || !actor.success || !(await trusted(actor.data.login)))
    throw new Error("Factory pause could not verify the authenticated lease author.");
  const comments = await listIssueCommentsStrict(backend, repository, issue);
  const expectedIssueUrl =
    `https://api.github.com/repos/${repository}/issues/${issue}`.toLowerCase();
  const expectedBody = leaseBody(here, lease.expiresAt, null);
  const ownLeaseComments = comments.filter(
    (entry) => entry.user?.id === actor.data.id && isLeaseBody(entry.body, here),
  );
  const exactMatches = ownLeaseComments.filter(
    (entry) =>
      entry.user?.login.toLowerCase() === actor.data.login.toLowerCase() &&
      entry.issue_url.toLowerCase() === expectedIssueUrl &&
      entry.body === expectedBody,
  );
  if (ownLeaseComments.length !== 1 || exactMatches.length !== 1)
    throw new Error("Factory pause could not uniquely identify the recorded lease comment.");
  const match = exactMatches[0];
  await ctx.requirePaused();
  await state.mutate(projectId, (current: CommentLedger) => {
    if (Object.hasOwn(current.rehearsalLeaseComments ?? {}, receipt)) return;
    const latest = pauseLeaseClaimAndLease(current, issue, here);
    if (latest.claim.attemptId !== claim.attemptId || latest.lease.expiresAt !== lease.expiresAt)
      throw new Error("Factory pause lease source changed.");
    (current.rehearsalLeaseComments ??= {})[receipt] = {
      id: match.id,
      nodeId: match.node_id,
      issueUrl: match.issue_url,
      authorId: actor.data.id,
    };
  });
}

async function readPausedLease(
  backend: FactoryGitHub,
  repository: string,
  identity: LeaseCommentIdentity,
): Promise<string> {
  const response = await backend.rest("GET", `repos/${repository}/issues/comments/${identity.id}`);
  const exact = z.object({
    id: z.literal(identity.id),
    node_id: z.literal(identity.nodeId),
    issue_url: z.literal(identity.issueUrl),
    body: z.string(),
    user: z.object({ id: z.literal(identity.authorId) }),
  });
  const parsed = exact.safeParse(response.body);
  if (response.status !== 200 || !parsed.success)
    throw new Error("Factory pause could not verify the exact lease comment and author.");
  return parsed.data.body;
}

interface PausedLeaseRelease {
  issue: number;
  projectId: string;
  repository: string;
  here: string;
  state: LeanStateStore;
  now: Date;
  operatorRetry: boolean;
  requirePaused(): Promise<void>;
}

export async function releasePausedLease(backend: FactoryGitHub, ctx: PausedLeaseRelease) {
  const { state, projectId, repository, here, issue } = ctx;
  const receipt = JSON.stringify([repository, here, issue]);
  await resolveUnrecordedPausedLeaseComment(backend, ctx, receipt);
  const data: CommentLedger = await state.read(projectId);
  const source = pauseLeaseSource(data, issue, here, receipt);
  if (
    source.comment.issueUrl.toLowerCase() !==
    `https://api.github.com/repos/${repository}/issues/${issue}`.toLowerCase()
  )
    throw new Error("Factory pause lease receipt names a different issue.");
  const prior = data.pausedLeaseReleases?.[receipt];
  const timestamp = ctx.now.toISOString();
  const intent = prior ?? { ...source, body: leaseBody(here, timestamp, timestamp) };
  const { body, ...savedSource } = intent;
  if (!isDeepStrictEqual(savedSource, source))
    throw new Error("Factory pause lease identity or claim changed during recovery.");

  const [actor, trusted] = await Promise.all([
    backend.rest("GET", "user"),
    readTrustedAccounts(backend, repository),
  ]);
  const currentActor = z
    .object({ id: z.literal(source.comment.authorId), login: z.string() })
    .safeParse(actor.body);
  if (actor.status !== 200 || !currentActor.success || !(await trusted(currentActor.data.login)))
    throw new Error("Factory pause could not verify the authenticated lease author.");

  function verifySource(current: CommentLedger) {
    if (!isDeepStrictEqual(pauseLeaseSource(current, issue, here, receipt), source))
      throw new Error("Factory pause lease source changed.");
  }
  const observed = await readPausedLease(backend, repository, source.comment);
  if (prior && observed !== body && !ctx.operatorRetry)
    throw new Error("Factory pause is waiting for confirmation of its saved lease release.");
  if (!prior || observed !== body) {
    if (observed !== source.previous)
      throw new Error("Factory pause lease body differs from the saved lease.");
    await ctx.requirePaused();
    if (!prior) {
      await state.mutate(projectId, (current: CommentLedger) => {
        verifySource(current);
        const pending = (current.pausedLeaseReleases ??= {});
        if (pending[receipt]) throw new Error("Factory pause already recorded a lease release.");
        pending[receipt] = intent;
      });
    }
    // Reuse the same body on retry and refuse edits visible before dispatch.
    // GitHub's updateIssueComment has no body precondition, so an edit during
    // the request can still be overwritten. The readback only confirms our result.
    if ((await readPausedLease(backend, repository, source.comment)) !== source.previous)
      throw new Error("Factory pause lease body changed before release.");
    verifySource(await state.read(projectId));
    await ctx.requirePaused();
    const updated = await updateLeaseComment(backend, source.comment.nodeId, body);
    const response = z.object({
      errors: z.array(z.unknown()).max(0).optional(),
      data: z.object({
        updateIssueComment: z.object({
          issueComment: z.object({ id: z.literal(source.comment.nodeId) }),
        }),
      }),
    });
    if (
      updated.status !== 200 ||
      !response.safeParse(updated.body).success ||
      (await readPausedLease(backend, repository, source.comment)) !== body
    )
      throw new Error("Factory pause could not confirm its lease release.");
  }
  await ctx.requirePaused();
  await state.mutate(projectId, (current: CommentLedger) => {
    verifySource(current);
    current.leases[issue].released = true;
    delete current.pausedLeaseReleases?.[receipt];
  });
}

function authorizeDisclosure(data: CommentLedger, intent: Disclosure, allowed: boolean) {
  const runner = data.runners[intent.reviewer];
  const review = runner?.reviewAccountSelection;
  if (
    !allowed ||
    runner?.role !== "reviewer" ||
    runner.serverId !== null ||
    runner.closedAt !== null ||
    runner.issue !== intent.issue ||
    runner.agentId !== intent.reviewer ||
    review?.mode !== "same-account" ||
    review.issue !== intent.issue ||
    review.reviewerAgentId !== intent.reviewer ||
    review.headSha !== intent.head
  )
    throw new Error("Factory rehearsal disclosure requires the assigned same-account review.");
}

export function createRehearsalComments(
  ctx: CommentContext & {
    issue: number;
    state: LeanStateStore;
    sameAccountAllowed(): boolean;
  },
) {
  const receipt = JSON.stringify([ctx.repository, ctx.here, ctx.issue]);
  function authorize(data: CommentLedger, intent: IssueComment) {
    const claim = data.runtimeClaims?.[ctx.issue];
    if (
      intent.issue !== ctx.issue ||
      claim?.status !== "held" ||
      claim.branch !== projectFactoryClaimBranch(ctx.issue)
    )
      throw new Error("Factory rehearsal comments require the assigned issue and its held claim.");
    if (intent.kind === "same-account") {
      authorizeDisclosure(data, intent, ctx.sameAccountAllowed());
    } else if (
      intent.previous !== null &&
      data.rehearsalLeaseComments?.[receipt]?.nodeId !== intent.previous
    ) {
      throw new Error(
        "Factory rehearsal can update only the lease comment recorded for this issue.",
      );
    }
  }
  return async (
    backend: FactoryGitHub,
    request: IssueComment,
    stillRehearsing: () => Promise<boolean>,
  ) => {
    const intent = issueComment.parse(request);
    if (intent.kind === "lease" && intent.previous !== null) {
      const data: CommentLedger = await ctx.state.read(ctx.projectId);
      authorize(data, intent);
      const saved = data.rehearsalLeaseComments?.[receipt];
      if (!saved) throw new Error("Factory has no confirmed lease comment for this issue.");
      const read = await backend.rest("GET", `repos/${ctx.repository}/issues/comments/${saved.id}`);
      const exact = z.object({
        id: z.literal(saved.id),
        node_id: z.literal(saved.nodeId),
        issue_url: z.literal(saved.issueUrl),
        body: z.string().refine((text) => isLeaseBody(text, ctx.here)),
        user: z.object({ id: z.literal(saved.authorId) }),
      });
      if (read.status !== 200 || !exact.safeParse(read.body).success)
        throw new Error(
          "Factory could not verify the recorded lease comment on its original issue.",
        );
    }
    if (!(await stillRehearsing())) throw new Error("Factory rehearsal comment authority changed.");
    authorize(await ctx.state.read(ctx.projectId), intent);
    if (intent.kind === "lease" && intent.previous === null) {
      await ctx.state.mutate(ctx.projectId, (data: CommentLedger) => {
        authorize(data, intent);
        const saved = (data.rehearsalLeaseComments ??= {});
        if (intent.release || Object.hasOwn(saved, receipt))
          throw new Error(
            "Factory needs to verify its previous lease comment before another creation.",
          );
        // An ambiguous response must never turn a retry into a second comment.
        saved[receipt] = null;
      });
    }
    const result = await sendIssueComment(backend, ctx, intent);
    if (
      intent.kind === "lease" &&
      intent.previous === null &&
      [400, 401, 403, 404, 422, 429].includes(result.response.status)
    ) {
      await ctx.state.mutate(ctx.projectId, (data: CommentLedger) => {
        if (data.rehearsalLeaseComments?.[receipt] === null)
          delete data.rehearsalLeaseComments[receipt];
      });
    }
    if (intent.kind === "lease" && intent.previous === null && result.response.status === 201) {
      const saved = z
        .object({
          id: z.number().int().positive(),
          node_id: z.string().min(1),
          user: z.object({ id: z.number().int().positive() }),
          issue_url: z.url(),
          body: z.literal(result.body),
        })
        .parse(result.response.body);
      const issueUrl = `https://api.github.com/repos/${ctx.repository}/issues/${ctx.issue}`;
      if (saved.issue_url.toLowerCase() !== issueUrl.toLowerCase())
        throw new Error("GitHub returned a lease comment for a different issue.");
      await ctx.state.mutate(ctx.projectId, (data: CommentLedger) => {
        if (data.rehearsalLeaseComments?.[receipt] !== null)
          throw new Error("The rehearsal lease comment receipt changed.");
        data.rehearsalLeaseComments[receipt] = {
          id: saved.id,
          nodeId: saved.node_id,
          issueUrl: saved.issue_url,
          authorId: saved.user.id,
        };
      });
    }
    return result;
  };
}

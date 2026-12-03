import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import type { AgentStorage } from "../../agent/agent-storage.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import type { FactoryGitHub } from "../project/claims.js";
import { z } from "zod";

import {
  createBuilderBindingReader,
  createBuilderGitInvocation,
  createBuilderIngress,
  createBuilderPublicationVerifier,
} from "./builder-ingress.js";
import {
  BuilderGitRefusal,
  builderOpenPullInput,
  type BuilderGitDependencies,
} from "./builder-git.js";
import { builderGitMethods } from "./builder-git-tools.js";
import {
  builderUploadRequest,
  createMacBuilderUploader,
  type BuilderUploadSession,
} from "./builder-upload.js";
import type { LeanLedger, LeanStateStore, RunnerRef } from "./types.js";

const replyHeader = "FACTORY BUILDER READY";
const planHeader = "FACTORY BUILDER PLAN";
const structuredHeaders = [planHeader, replyHeader] as const;
const planLine = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((line) => !/\p{Cc}/u.test(line) && !line.includes("<!--"));
const builderPlanReply = z.strictObject({
  issue: z.number().int().positive(),
  planRequest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  approach: planLine,
  tests: planLine,
  risks: planLine,
  outOfScope: planLine,
  files: z
    .array(
      z
        .string()
        .max(255)
        .regex(/^[\w.@+-][\w.@+/-]*$/)
        .refine(
          (path) =>
            !path.split("/").some((segment) => !segment || segment === "." || segment === ".."),
        ),
    )
    .min(1)
    .max(64),
  heavy: z.boolean(),
});
const replySchema = builderUploadRequest.extend({
  planId: z.string().regex(/^[a-f0-9]{64}$/),
  title: builderOpenPullInput.shape.title,
  body: builderOpenPullInput.shape.body,
});
const published = z.object({ head: builderOpenPullInput.shape.expectedHead });
const pull = z.object({
  number: z.number().int().positive(),
  head: builderOpenPullInput.shape.expectedHead,
});

interface ApprovedPlan {
  planId: string;
  expectedHead: string;
  approvedPaths: readonly string[];
  protectedPaths: readonly string[];
  baseBranch: string;
}

export interface BuilderPublicationOptions {
  socketRoot: string;
  privateRoot: string;
  /** Set by the daemon-local loader so a workspace cannot contain its own provisioning. */
  provisionFile?: string;
  /** Configured Host Codex CLI capable of a one-process Unix socket allowance. */
  codexPath: string;
  /** Optional Builder-only GitHub port with protected PR creation; never a shared caller ingress. */
  github?: FactoryGitHub;
  /** Bound by the daemon after verifying project publication authority. */
  authorizeGitPush?(): Promise<string>;
}

interface BuilderRuntimeDependencies {
  options: BuilderPublicationOptions;
  projectId: string;
  installation: string;
  repository: string;
  issue: number;
  state: LeanStateStore;
  now(): Date;
  github: FactoryGitHub;
  machineClaims?: BuilderGitDependencies["machineClaims"];
  agents: Pick<AgentStorage, "get">;
  workspaces: Pick<WorkspaceRegistry, "get">;
  /** Null unless this installation holds an active publication-capable intake lane. */
  readIntakeEpoch(): Promise<number | null>;
  readApprovedPlan(agentId: string): Promise<ApprovedPlan | null>;
}

interface ReplyLedger extends LeanLedger {
  builderReplyPublications?: {
    [key: string]: { issue: number; agentId: string; head: string; pull: number | null };
  };
}

export function builderReplyInstructions(
  planId: string,
  expectedHead: string,
  issue: number,
): string {
  return `When finished, end your reply with the exact standalone line ${replyHeader} followed only by one raw JSON object (no code fence or trailing text). Use issue ${issue}, planId "${planId}", expectedHead "${expectedHead}", and files (an array of changed paths, each with kind "write" or "delete"). The daemon reads the bytes and writes the commit and pull request with its own metadata.`;
}

export function builderPlanInstructions(issue: number): string {
  return `Finish your planning turn with the exact standalone line ${planHeader} followed only by one raw JSON object (no code fence or trailing text) with issue ${issue}, approach, tests, risks, outOfScope (each a single line), files (an array of repository-relative paths), and heavy (true or false). The daemon keeps this plan private. Wait for go before editing.`;
}

export function readBuilderPlanReply(reply: string, issue: number) {
  const raw = extractStructuredReply(reply, planHeader);
  if (raw === null) return null;
  try {
    if (Buffer.byteLength(raw) <= 24 * 1024) {
      const parsed = builderPlanReply.parse(JSON.parse(raw));
      if (parsed.issue === issue) return parsed;
    }
  } catch {
    // The same structure is required for every planning turn.
  }
  throw new BuilderGitRefusal(
    "The Builder reply must contain a valid plan for the assigned issue.",
  );
}

/** The daemon supplies the assigned idle runner and its durable last assistant message. */
export function createProjectBuilderRuntime(deps: BuilderRuntimeDependencies) {
  const { projectId, state, issue, repository, installation, now, agents, workspaces } = deps;
  let uploader: ((session: BuilderUploadSession) => Promise<void>) | null = null;
  const readBinding = createBuilderBindingReader({
    projectId,
    installation,
    state,
    agents,
    workspaces,
    now,
    readIntakeEpoch: deps.readIntakeEpoch,
    readApprovedPlan: (agentId, requestedIssue) =>
      requestedIssue === issue ? deps.readApprovedPlan(agentId) : Promise.resolve(null),
  });
  async function currentBinding(agentId: string) {
    const binding = await readBinding(agentId);
    if (!binding) return null;
    const { socketRoot, privateRoot, provisionFile, codexPath } = deps.options;
    if (
      [provisionFile, codexPath, socketRoot, privateRoot].some(
        (path) => path && (contains(binding.cwd, path) || contains(path, binding.cwd)),
      )
    )
      return null;
    return binding;
  }
  const ingress = createBuilderIngress({
    socketRoot: deps.options.socketRoot,
    currentBinding,
    async runUploader(session) {
      uploader ??= createMacBuilderUploader(deps.options.codexPath);
      await uploader(session);
    },
    invokeGit: createBuilderGitInvocation(async (requestedProjectId) => {
      if (requestedProjectId !== projectId) return null;
      return {
        projectId,
        repository,
        installation,
        state,
        now,
        privateRoot: deps.options.privateRoot,
        github: deps.options.github ?? deps.github,
        machineClaims: deps.machineClaims,
        async authorizeGitPush() {
          if (!deps.options.authorizeGitPush) {
            throw new BuilderGitRefusal("Factory Builder publication lacks a GitHub write budget.");
          }
          return deps.options.authorizeGitPush();
        },
        async allowWrites() {
          return (await deps.readIntakeEpoch()) !== null;
        },
        async readAuthority(agentId, requestedIssue) {
          if (requestedIssue !== issue) return null;
          const authorized = await currentBinding(agentId);
          const plan = await deps.readApprovedPlan(agentId);
          if (!authorized || !plan || authorized.planId !== plan.planId) return null;
          return { ...plan, workspaceId: authorized.workspaceId };
        },
      };
    }),
  });

  async function capture(runner: RunnerRef, reply: string | null): Promise<boolean> {
    if (runner.role !== "lead" || runner.serverId !== null || !reply) return false;
    const raw = extractStructuredReply(reply, replyHeader);
    if (raw === null) return false;
    if (Buffer.byteLength(raw) > 96 * 1024)
      throw new BuilderGitRefusal("The Builder publication reply is too large.");
    const request = parseReply(raw);
    const key = createHash("sha256")
      .update(JSON.stringify([runner.agentId, request]))
      .digest("hex");
    const recorded: ReplyLedger = await state.read(projectId);
    const previous = recorded.builderReplyPublications?.[key];
    if (previous?.pull) return false;
    const current = await currentBinding(runner.agentId);
    const plan = current && (await deps.readApprovedPlan(runner.agentId));
    if (
      !current ||
      !plan ||
      request.issue !== issue ||
      current.issue !== issue ||
      request.planId !== current.planId ||
      request.planId !== plan.planId ||
      request.expectedHead !== plan.expectedHead
    ) {
      throw new BuilderGitRefusal(
        "The Builder reply does not match the active issue, approved plan and issued head.",
      );
    }
    const { planId: _planId, ...upload } = request;
    const receipt =
      previous ??
      published.parse(await ingress.invoke(runner.agentId, builderGitMethods.publish, upload));
    if (!previous) {
      await state.mutate(projectId, (ledger: ReplyLedger) => {
        (ledger.builderReplyPublications ??= {})[key] ??= {
          issue,
          agentId: runner.agentId,
          head: receipt.head,
          pull: null,
        };
      });
    }
    const opened = pull.parse(
      await ingress.invoke(runner.agentId, builderGitMethods.openPullRequest, {
        issue,
        expectedHead: receipt.head,
      }),
    );
    if (opened.head !== receipt.head)
      throw new BuilderGitRefusal("Factory could not verify the published pull request head.");
    await state.mutate(projectId, (ledger: ReplyLedger) => {
      (ledger.builderReplyPublications ??= {})[key] = {
        issue,
        agentId: runner.agentId,
        head: receipt.head,
        pull: opened.number,
      };
    });
    return true;
  }

  return {
    ingress,
    capture,
    verifyBuilderPublication: createBuilderPublicationVerifier(state, projectId),
  };
}

function extractStructuredReply(reply: string, expectedHeader: string): string | null {
  let matchedHeader: string | null = null;
  let payloadStart = -1;
  let lineStart = 0;

  while (lineStart <= reply.length) {
    const newline = reply.indexOf("\n", lineStart);
    const hasNewline = newline !== -1;
    const rawLineEnd = hasNewline ? newline : reply.length;
    const lineEnd =
      rawLineEnd > lineStart && reply.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const lineLength = lineEnd - lineStart;

    for (const candidate of structuredHeaders) {
      if (lineLength === candidate.length && reply.startsWith(candidate, lineStart)) {
        if (matchedHeader !== null) {
          throw new BuilderGitRefusal(
            "The Builder reply must not contain multiple structured reply header lines.",
          );
        }
        matchedHeader = candidate;
        payloadStart = hasNewline ? newline + 1 : reply.length;
        break;
      }
    }

    if (!hasNewline) break;
    lineStart = newline + 1;
  }

  if (matchedHeader !== expectedHeader) return null;
  return reply.slice(payloadStart);
}

function parseReply(raw: string) {
  try {
    const { issue, planId, expectedHead, files } = replySchema.parse(JSON.parse(raw));
    return { issue, planId, expectedHead, files };
  } catch {
    throw new BuilderGitRefusal(
      "The Builder reply must contain one valid publication object after its header.",
    );
  }
}

function contains(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

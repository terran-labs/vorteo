import { createHash, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import type { AgentManager } from "../../agent/agent-manager.js";
import type { BoundCreateAgentCommand } from "../../agent/create-agent/create.js";
import {
  createPersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { FactoryGitHub } from "../project/claims.js";
import type { IssueFacts } from "../project/trust.js";
import { readIssueFacts, readTrustedAccounts } from "../project/trust.js";
import { runnerStatusFromAgent } from "./runners.js";
import type { LeanTriageOptions, TriageEvaluator, TriageIssueSummary } from "./triage.js";
import type { AccountTable } from "./types.js";

const MAX_LIST_PAGES = 3;
const MAX_COMMENT_HISTORY_PAGES = 50;
const TRIAGE_EVAL_TIMEOUT_MS = 180_000;

const COMMENT_HISTORY_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String) {
  repository(owner:$owner,name:$name) {
    issue(number:$number) {
      comments(last:100,before:$before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { author { login } body createdAt editor { login } }
      }
    }
  }
}`;

const commentHistoryPageSchema = z.object({
  pageInfo: z.object({
    hasPreviousPage: z.boolean(),
    startCursor: z.string().nullable(),
  }),
  nodes: z.array(
    z.object({
      author: z.object({ login: z.string() }).nullable(),
      body: z.string(),
      createdAt: z.string(),
      editor: z.object({ login: z.string() }).nullable(),
    }),
  ),
});

const githubIssueSchema = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  title: z.string(),
  html_url: z.string().optional(),
  updated_at: z.string().optional(),
  pull_request: z.unknown().optional(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).optional(),
});

const refItemSchema = z.object({ ref: z.string() });

function toIssueSummary(
  repository: string,
  raw: z.infer<typeof githubIssueSchema>,
): TriageIssueSummary {
  const labels = (raw.labels ?? []).map((entry) =>
    typeof entry === "string" ? entry : entry.name,
  );
  return {
    number: raw.number,
    state: raw.state,
    title: raw.title,
    url: raw.html_url ?? `https://github.com/${repository}/issues/${raw.number}`,
    labels,
    updatedAt: raw.updated_at ?? "",
    pullRequest: raw.pull_request !== undefined,
  };
}

export function createTriageGitHubAdapter(input: {
  github: FactoryGitHub;
  repository: string;
  activeIssues(): Iterable<number>;
}): LeanTriageOptions["github"] {
  const { github, repository, activeIssues } = input;
  return {
    async listOpenIssues() {
      const results: TriageIssueSummary[] = [];
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const response = await github.rest(
          "GET",
          `repos/${repository}/issues?state=open&per_page=100&page=${page}`,
        );
        if (response.status !== 200) {
          throw new Error(
            `GitHub returned ${response.status} while listing open issues for triage.`,
          );
        }
        const batch = z.array(githubIssueSchema).parse(response.body);
        for (const item of batch) {
          if (item.pull_request !== undefined) continue;
          results.push(toIssueSummary(repository, item));
        }
        if (batch.length < 100) break;
      }
      return results;
    },
    async readIssueSummary(issue) {
      const response = await github.rest("GET", `repos/${repository}/issues/${issue}`);
      if (response.status === 404) return null;
      if (response.status !== 200) {
        throw new Error(`GitHub returned ${response.status} while reading issue #${issue}.`);
      }
      return toIssueSummary(repository, githubIssueSchema.parse(response.body));
    },
    readIssueFacts(issue) {
      return readIssueFacts(github, repository, issue);
    },
    readTrustedAccounts() {
      return readTrustedAccounts(github, repository);
    },
    async leasedIssues() {
      const leased = new Set<number>(activeIssues());
      const response = await github.rest(
        "GET",
        `repos/${repository}/git/matching-refs/heads/factory/issue-`,
      );
      if (response.status !== 200) {
        throw new Error(
          `GitHub returned ${response.status} while verifying active Factory claims for triage.`,
        );
      }
      const refs = z.array(refItemSchema).safeParse(response.body);
      if (!refs.success) {
        throw new Error("GitHub returned unreadable Factory claim refs for triage.");
      }
      for (const entry of refs.data) {
        const match = entry.ref.match(/^refs\/heads\/factory\/issue-(\d+)$/u);
        if (match) leased.add(Number(match[1]));
      }
      return leased;
    },
    async isIssueLeased(issue) {
      for (const active of activeIssues()) {
        if (active === issue) return true;
      }
      const response = await github.rest(
        "GET",
        `repos/${repository}/git/ref/heads/factory/issue-${issue}`,
      );
      if (response.status === 404) return false;
      if (response.status === 200) return true;
      throw new Error(
        `GitHub returned ${response.status} while checking claim branch for issue #${issue}.`,
      );
    },
    async addReadyLabel(issue) {
      const response = await github.rest("POST", `repos/${repository}/issues/${issue}/labels`, {
        labels: ["factory:ready"],
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`GitHub refused factory:ready label on #${issue} (${response.status}).`);
      }
    },
    async removeReadyLabel(issue) {
      const response = await github.rest(
        "DELETE",
        `repos/${repository}/issues/${issue}/labels/${encodeURIComponent("factory:ready")}`,
      );
      if (response.status === 404 || (response.status >= 200 && response.status < 300)) return;
      throw new Error(
        `GitHub refused removing factory:ready label on #${issue} (${response.status}).`,
      );
    },
    async postApprovalComment(issue, body) {
      const response = await github.rest("POST", `repos/${repository}/issues/${issue}/comments`, {
        body,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error(
          `GitHub refused posting triage approval marker on #${issue} (${response.status}).`,
        );
      }
      const parsed = z.object({ id: z.number().int().positive() }).safeParse(response.body);
      if (!parsed.success) {
        throw new Error(`GitHub returned an unreadable comment response for #${issue}.`);
      }
      return parsed.data;
    },
    async deleteApprovalComment(commentId) {
      const response = await github.rest(
        "DELETE",
        `repos/${repository}/issues/comments/${commentId}`,
      );
      if (response.status === 404 || (response.status >= 200 && response.status < 300)) return;
      throw new Error(
        `GitHub refused deleting superseded triage approval comment ${commentId} (${response.status}).`,
      );
    },
    async readCommentHistoryPages(issue, visitor) {
      const [owner, name] = repository.split("/");
      let before: string | null = null;
      for (let page = 0; page < MAX_COMMENT_HISTORY_PAGES; page++) {
        const response = await github.rest("POST", "graphql", {
          query: COMMENT_HISTORY_QUERY,
          variables: { owner, name, number: issue, before },
        });
        if (response.status !== 200) return false;
        const envelope = z
          .object({
            data: z
              .object({
                repository: z
                  .object({
                    issue: z.object({ comments: commentHistoryPageSchema }).nullable(),
                  })
                  .nullable(),
              })
              .nullable()
              .optional(),
            errors: z.array(z.object({ message: z.string() })).optional(),
          })
          .safeParse(response.body);
        if (!envelope.success || envelope.data.errors?.length) return false;
        const pageData = envelope.data.data?.repository?.issue?.comments;
        if (!pageData) return false;
        const stop = await visitor(pageData.nodes as IssueFacts["comments"]["nodes"]);
        if (stop) return true;
        if (!pageData.pageInfo.hasPreviousPage) return true;
        if (!pageData.pageInfo.startCursor) return false;
        before = pageData.pageInfo.startCursor;
      }
      return false;
    },
  };
}

interface TriageConfinement {
  modeId: string;
  toolAccess?: "none";
  factoryCodexBoundary?: "no-tool-effects";
}

function resolveTriageConfinement(
  providerType: string | null,
  allowHostCodexNoTools: boolean,
): TriageConfinement | null {
  if (providerType === "claude") {
    return { modeId: "default", toolAccess: "none" };
  }
  if (providerType === "codex" && process.platform === "darwin" && allowHostCodexNoTools) {
    return { modeId: "auto", factoryCodexBoundary: "no-tool-effects" };
  }
  return null;
}

function verifyTriageBoundary(
  providerType: string | null,
  agent: ReturnType<AgentManager["getAgent"]>,
  toolPolicyEnabled: boolean | undefined,
): boolean {
  const boundaryOk =
    providerType === "claude"
      ? agent?.config.toolAccess === "none" && agent.currentModeId === "default"
      : agent?.config.factoryCodexBoundary === "no-tool-effects" && agent.currentModeId === "auto";
  return Boolean(boundaryOk) && toolPolicyEnabled === false;
}

async function ensureTriageWorkspace(
  workspaces: Pick<WorkspaceRegistry, "get" | "upsert">,
  projectId: string,
  rootPath: string,
) {
  const workspaceId = `wks_${createHash("sha256")
    .update(`${projectId}/lean-triage`)
    .digest("hex")
    .slice(0, 16)}`;
  const existing = await workspaces.get(workspaceId);
  if (existing && existing.archivedAt === null && existing.cwd === rootPath) return existing;
  const at = new Date().toISOString();
  const created = createPersistedWorkspaceRecord({
    workspaceId,
    projectId,
    cwd: rootPath,
    displayName: "Factory Triage",
    kind: "directory",
    title: "Factory Triage",
    background: true,
    createdAt: at,
    updatedAt: at,
  });
  await workspaces.upsert(created);
  return created;
}

function subscribeTriageTurn(
  agentManager: Pick<AgentManager, "subscribe">,
  agentId: string,
  signal: AbortSignal,
): {
  settled: Promise<"idle" | "error" | "removed" | "timeout" | "aborted">;
  unsubscribe: () => void;
} {
  let unsubscribe = () => {};
  let settle: ((outcome: "idle" | "error" | "removed" | "timeout" | "aborted") => void) | null =
    null;
  const settled = new Promise<"idle" | "error" | "removed" | "timeout" | "aborted">((resolve) => {
    settle = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (outcome: "idle" | "error" | "removed" | "timeout" | "aborted") => {
    const resolve = settle;
    if (!resolve) return;
    settle = null;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    signal.removeEventListener("abort", onAbort);
    resolve(outcome);
  };
  const onAbort = () => finish("aborted");
  if (signal.aborted) {
    finish("aborted");
    return { settled, unsubscribe };
  }
  signal.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(() => finish("timeout"), TRIAGE_EVAL_TIMEOUT_MS);
  unsubscribe = agentManager.subscribe(
    (event) => {
      if (event.type === "agent_removed") {
        finish("removed");
        return;
      }
      if (event.type !== "agent_state") return;
      const status = runnerStatusFromAgent(event.agent);
      if (status.kind === "idle") finish("idle");
      else if (status.kind === "error" || status.kind === "quota" || status.kind === "detached") {
        finish("error");
      }
    },
    { agentId, includeInternal: true },
  );
  return {
    settled,
    unsubscribe: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
    },
  };
}

async function isTriageAuthorized(
  isStopped: () => boolean,
  signal: AbortSignal,
  verifyAuthority: () => Promise<boolean>,
): Promise<boolean> {
  if (isStopped() || signal.aborted) return false;
  return await verifyAuthority();
}

function stripCodexSeparator(
  providerType: string,
  reply: string | null | undefined,
): string | null {
  if (!reply) return null;
  const separator = "\n\n---\n\n";
  if (providerType === "codex" && reply.startsWith(separator)) {
    return reply.slice(separator.length);
  }
  return reply;
}

/**
 * Runs one short-lived, zero-tool-effects confined `foreman-op` session on the local Host to
 * qualify or summarize one candidate issue, then archives it. Fails closed on missing boundary,
 * cancellation, or authority loss.
 */
export function createConfinedTriageEvaluator(input: {
  projectId: string;
  installation: string;
  accounts: Pick<AccountTable, "choose">;
  projects: {
    get(
      projectId: string,
    ): Promise<
      { projectId: string; rootPath: string; archivedAt: string | null } | null | undefined
    >;
  };
  workspaces: Pick<WorkspaceRegistry, "get" | "upsert">;
  agentManager: Pick<
    AgentManager,
    | "subscribe"
    | "getAgent"
    | "getPaseoToolPolicy"
    | "getLastAssistantMessage"
    | "archiveAgent"
    | "cancelAgentRun"
  >;
  createAgent: BoundCreateAgentCommand;
  allowHostCodexNoTools: boolean;
  logger: Logger;
  isStopped(): boolean;
}): TriageEvaluator {
  return {
    async evaluate({ systemPrompt, prompt, signal, verifyAuthority }) {
      const stillAuthorized = () => isTriageAuthorized(input.isStopped, signal, verifyAuthority);
      if (!(await stillAuthorized())) return null;
      const choice = await input.accounts.choose({ role: "foreman-op", serverId: null, avoid: [] });
      if ("parked" in choice || !choice.account) return null;

      const confinement = resolveTriageConfinement(
        choice.providerType,
        input.allowHostCodexNoTools,
      );
      if (!confinement) {
        input.logger.warn(
          { projectId: input.projectId, providerType: choice.providerType },
          "Lean triage skipped: selected provider has no verified zero-tool-effects boundary",
        );
        return null;
      }

      const project = await input.projects.get(input.projectId);
      if (!project || project.archivedAt !== null || !(await stillAuthorized())) return null;
      const workspace = await ensureTriageWorkspace(
        input.workspaces,
        input.projectId,
        project.rootPath,
      );
      const agentId = randomUUID();
      const { settled, unsubscribe } = subscribeTriageTurn(input.agentManager, agentId, signal);

      try {
        await input.createAgent({
          kind: "session",
          expectedQuotaModel: choice.expectedQuotaModel,
          agentId,
          provisionalTitle: "Factory Triage",
          workspaceId: workspace.workspaceId,
          config: {
            cwd: workspace.cwd,
            provider: choice.account,
            ...(choice.profileId ? { profileId: choice.profileId } : {}),
            ...confinement,
            systemPrompt,
          },
          labels: {
            "factory.role": "triage",
            "factory.installation": input.installation,
          },
          initialPrompt: prompt,
          firstAgentContext: { prompt },
          origin: "agent",
          async onCreated({ agentId: createdId }) {
            if (!(await stillAuthorized())) {
              throw new Error("Factory triage lost authority before starting evaluation.");
            }
            const agent = input.agentManager.getAgent(createdId);
            const toolPolicy = input.agentManager.getPaseoToolPolicy(createdId);
            if (!verifyTriageBoundary(choice.providerType, agent, toolPolicy?.enabled)) {
              throw new Error("The daemon did not apply the verified triage zero-tool boundary.");
            }
          },
        });

        const live = input.agentManager.getAgent(agentId);
        const outcome =
          live && runnerStatusFromAgent(live).kind === "idle" ? "idle" : await settled;
        if (outcome !== "idle" || !(await stillAuthorized())) return null;

        const reply = await input.agentManager.getLastAssistantMessage(agentId);
        return stripCodexSeparator(choice.providerType, reply);
      } finally {
        unsubscribe();
        await input.agentManager.cancelAgentRun(agentId).catch(() => {});
        await input.agentManager.archiveAgent(agentId).catch(() => {});
      }
    },
  };
}

import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect, it } from "vitest";
import { buildFolderTree } from "@/folders-view/model/rows";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { createSidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { createShareReader, createSummaryKeeper, summarizeFoldedFolders } from "./folder-summaries";
import { toFolderSidebarThreads } from "./folder-view-threads";

const day = (date: number) => new Date(Date.UTC(2026, 11, date));
const folder = (id: string) => ({ id, name: id, parentId: null, createdAt: day(1).toISOString() });

const tree = readTreeState({
  treeFolders: { kitchen: folder("kitchen"), bath: folder("bath"), attic: folder("attic") },
  treeCollapsed: { kitchen: true, bath: true },
});

function space(id: string, changed: number): WorkspaceDescriptor {
  return {
    id,
    projectId: "redwood",
    projectDisplayName: "Redwood Homes",
    projectRootPath: "/work/redwood-homes",
    workspaceDirectory: `/work/redwood-homes/${id}`,
    workspaceKind: "directory",
    projectKind: "directory",
    name: id,
    createdAt: day(1),
    lastUserMessageAt: null,
    status: "done",
    statusEnteredAt: day(changed),
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

const entries = [space("oak", 4), space("elm", 6)].map((workspace) =>
  createSidebarWorkspaceEntry({ serverId: "host", workspace }),
);
const workspaceEntries = new Map(entries.map((entry) => [entry.workspaceKey, entry]));

function agent(id: string, filedIn: string | null, rest: Partial<Agent> = {}): Agent {
  return {
    serverId: "host",
    id,
    workspaceId: "oak",
    parentAgentId: null,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: day(1),
    updatedAt: day(1),
    lastUserMessageAt: day(1),
    lastActivityAt: day(1),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    cwd: "/work/redwood-homes",
    model: null,
    labels: filedIn ? { [THREAD_FOLDER_ID_LABEL]: filedIn } : {},
    ...rest,
  };
}

const working: Agent["turn"] = {
  phase: "open",
  turnId: null,
  startedAt: null,
  cancellationRequestId: null,
};
const question: NonNullable<Agent["questions"]>[number] = {
  id: "00000000-0000-4000-8000-000000000001",
  question: "Which worktop?",
  why: "The order goes out today",
  recommendedDefault: "Oak",
  askedAt: day(2).toISOString(),
  askedBy: "measure",
  status: "open",
};

function summarize(agents: Agent[], pending: string[] = []) {
  const agentsByServer = new Map([["host", new Map(agents.map((one) => [one.id, one]))]]);
  const pendingArchiveByServer = new Map([["host", new Set(pending)]]);
  const threads = toFolderSidebarThreads({
    agentsByServer,
    workspaceEntries,
    pendingArchiveByServer,
  });
  return summarizeFoldedFolders({
    tree: buildFolderTree({ tree, threads }),
    shares: createShareReader()(agentsByServer),
    pendingArchiveByServer,
    workspaceEntries,
  });
}

const cabinets = agent("cabinets", "kitchen", {
  queuedMessageCount: 2,
  activeProviderSubagentCount: 1,
  tasks: [
    { text: "Order doors", completed: true },
    { text: "Fit doors", completed: false, status: "in_progress" },
  ],
});
/** Works in the cabinets thread's own Space, so it has no row of its own. */
const measure = agent("measure", null, {
  parentAgentId: "cabinets",
  turn: working,
  questions: [question],
});
/** Works in another Space, where it is a thread; it still works for the cabinets thread. */
const deliver = agent("deliver", "attic", {
  parentAgentId: "cabinets",
  workspaceId: "elm",
  turn: working,
});
const tiles = agent("tiles", "bath", { workspaceId: "elm" });

it("says for a folded folder what its threads and their helpers would, and nothing for an open one", () => {
  const summaries = summarize([cabinets, measure, deliver, tiles]);
  expect(summaries.get("kitchen")).toMatchObject({
    openQuestions: 1,
    queuedMessages: 2,
    workingHelpers: 3,
    // The delivery is drawn under the cabinets, so its Space, which changed last, counts here.
    changedAt: day(6).getTime(),
    completed: 1,
    active: 1,
    total: 2,
  });
  expect(summaries.get("bath")).toMatchObject({ openQuestions: 0, workingHelpers: 0, total: 0 });
  expect(summaries.has("attic")).toBe(false);
  // A helper being archived leaves at once, as its row would.
  expect(summarize([cabinets, measure, deliver, tiles], ["measure"]).get("kitchen")).toMatchObject({
    openQuestions: 0,
    workingHelpers: 2,
  });
});

it("changes only the summary of the folder an update is in, and none for one that shows nothing", () => {
  const read = createShareReader();
  const shares = (one: Agent) => read(new Map([["host", new Map([[one.id, one]])]]));
  const before = shares(cabinets);
  expect(shares({ ...cabinets, updatedAt: day(9), tasks: [...(cabinets.tasks ?? [])] })).toBe(
    before,
  );
  expect(shares({ ...cabinets, queuedMessageCount: 3 })).not.toBe(before);

  const keep = createSummaryKeeper();
  const first = keep(summarize([cabinets, measure, tiles]));
  expect(keep(summarize([{ ...cabinets, updatedAt: day(9) }, measure, tiles]))).toBe(first);

  const queued = keep(summarize([{ ...cabinets, queuedMessageCount: 3 }, measure, tiles]));
  expect(queued.get("kitchen")).not.toBe(first.get("kitchen"));
  expect(queued.get("bath")).toBe(first.get("bath"));
});

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, onTestFinished, test } from "vitest";
import { getOpenAgentTabLabel, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentPromptSource } from "../agent/agent-prompt.js";
import { createAgentMessageDelivery } from "../agent/agent-messages/index.js";
import { AgentManager } from "../agent/agent-manager.js";
import { sendPreparedPromptToAgent } from "../agent/agent-prompt.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { ScheduleStore } from "../schedule/store.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { openFinishedHelpers } from "./open.js";

const MINUTE = 60_000;
const logger = pino({ level: "silent" });

/** The real records, thread manager, schedules and message delivery, on a clock of our own. */
async function daemon(before: (home: string) => Promise<unknown> = async () => {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "finished-helpers-"));
  await before(home);
  const storage = new AgentStorage(path.join(home, "agents"), logger);
  await storage.initialize();
  const workspace = (workspaceId: string) =>
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: "project",
      cwd: home,
      kind: "worktree",
      displayName: workspaceId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
  const prompts: unknown[] = [];
  const codex = createTestAgentClient("codex", { onStartTurn: (sent) => void prompts.push(sent) });
  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    workspaceLookup: async (id) => workspace(id),
    logger,
  });
  const messages = createAgentMessageDelivery({
    schedule: (_delayMs, callback) => {
      const now = setTimeout(callback, 0);
      return () => clearTimeout(now);
    },
    dispatch: async ({ recipientId, prompt }) => {
      const sent = await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: recipientId,
        prompt,
        unarchive: false,
        logger,
      });
      return sent.disposition === "queued" ? "deferred" : sent.disposition;
    },
    onError: (error) => {
      throw error;
    },
  });
  let timer = 0;
  const announced: string[][] = [];
  const open = () =>
    openFinishedHelpers({
      quietHours: 24,
      paseoHome: home,
      serverId: "here",
      agentManager: manager,
      agentStorage: storage,
      schedules: new ScheduleStore(path.join(home, "schedules"), logger),
      workspaces: { getLoadedRecord: workspace },
      previews: { globalLiveUrls: async () => ({ revision: 1, versions: [], variantSets: [] }) },
      finishSubscriptions: { hasPendingForCaller: () => false, hasPendingForChild: () => false },
      server: () => ({
        agentMessages: messages,
        ownerCommands: { hasRunningCommand: () => false } as never,
        queuedMessageCount: () => 0,
      }),
      announce: (ids) => void announced.push([...ids]),
      timer: () => timer,
      logger,
    });
  const helpers = open();
  onTestFinished(async () => {
    await messages.close();
    await helpers.stop();
    for (const agent of manager.listAgents({ includeInternal: true }))
      await manager.closeAgent(agent.id);
    await manager.flush();
    await rm(home, { recursive: true, force: true });
  });

  /** A thread whose first turn has ended, and whose result was read. */
  const thread = async (startedBy?: string, workspaceId = "shared") => {
    const { id } = await manager.createAgent({ provider: "codex", cwd: home }, randomUUID(), {
      workspaceId,
      labels: startedBy ? { [PARENT_AGENT_ID_LABEL]: startedBy } : {},
      createdByAgentId: startedBy,
    });
    await manager.runAgent(id, "Do it");
    await manager.flush();
    await manager.clearAgentAttention(id);
    return id;
  };
  /** Looks again every 20 minutes for this long. */
  const watch = async (hours: number) => {
    for (let look = 0; look < hours * 3; look += 1) {
      timer += 20 * MINUTE;
      await helpers.look();
    }
  };
  const records = async () => {
    await storage.flush();
    const files = await readdir(path.join(home, "agents"), { recursive: true });
    const names = files.filter((file) => file.endsWith(".json")).toSorted();
    return Promise.all(names.map((file) => readFile(path.join(home, "agents", file), "utf8")));
  };
  return {
    home,
    storage,
    manager,
    messages,
    prompts,
    helpers,
    open,
    thread,
    watch,
    records,
    announced,
  };
}

test("a finished helper is hidden after 24 quiet hours, and nothing about it is written", async () => {
  const { helpers, open, thread, watch, records, announced, manager } = await daemon();
  await thread();
  await helpers.start();
  const lead = await thread();
  const helper = await thread(lead);
  const below = await thread(helper);
  const alone = await thread(lead, "its-own-worktree");
  // A closed session says less than a loaded one, and still enough.
  await manager.closeAgent(below);
  await helpers.look();
  await watch(23);
  expect(announced).toEqual([]);
  const before = await records();
  await watch(1);
  expect(announced.map((ids) => ids.toSorted())).toEqual([[helper, below].toSorted()]);
  for (const id of [helper, below]) expect(helpers.hiddenSince(id)).toEqual(expect.any(String));
  // The last thread of a workspace stays, and so does a thread nobody else started.
  for (const id of [alone, lead]) expect(helpers.hiddenSince(id)).toBeNull();
  expect(await records()).toEqual(before);

  await helpers.stop();
  const restarted = open();
  onTestFinished(() => restarted.stop());
  await restarted.start();
  expect(restarted.hiddenSince(helper)).toEqual(expect.any(String));
});

test.each<[string, AgentPromptSource]>([
  ["a message", { kind: "agent-message", agentId: "worker" }],
  ["a finish notice", { kind: "agent-notification", agentId: "worker", event: "finished" }],
])("a hidden thread still receives %s, and is listed again", async (_name, source) => {
  const { helpers, thread, watch, messages, prompts, manager, storage } = await daemon();
  await helpers.start();
  const lead = await thread();
  const helper = await thread(lead);
  const below = await thread(helper);
  await manager.closeAgent(below);
  await helpers.look();
  await watch(24);
  prompts.length = 0;
  expect(helpers.hiddenSince(below)).not.toBeNull();
  // Looking at it loads its session, and changes nothing the rule asks about.
  await manager.resumeAgentFromPersistence(
    storage.getLoadedRecord(below)!.persistence!,
    { cwd: storage.getLoadedRecord(below)!.cwd },
    below,
    {
      workspaceId: "shared",
      labels: storage.getLoadedRecord(below)!.labels,
      createdByAgentId: helper,
    },
  );
  await helpers.look();
  expect(helpers.hiddenSince(below)).not.toBeNull();

  messages.enqueue({ recipientId: below, messageId: "m1", prompt: "One more thing", source });
  await messages.waitForDispatch(below, AbortSignal.timeout(5_000));
  await manager.waitForAgentEvent(below);
  expect(JSON.stringify(prompts)).toContain("One more thing");
  expect(helpers.hiddenSince(below)).toBeNull();
  // Nobody has read the new result, so it stays, and so does the one above it.
  await helpers.look();
  await watch(25);
  expect(helpers.hiddenSince(below)).toBeNull();
  expect(helpers.hiddenSince(helper)).toBeNull();
  // Once read, the quiet hours start again.
  await manager.clearAgentAttention(below);
  await helpers.look();
  await watch(23);
  expect(helpers.hiddenSince(below)).toBeNull();
  expect(helpers.hiddenSince(helper)).toBeNull();
  await watch(1);
  expect(helpers.hiddenSince(below)).not.toBeNull();
  await manager.setLabels(below, { [getOpenAgentTabLabel("phone")]: "true" });
  expect(helpers.hiddenSince(below)).toBeNull();
});

test("nothing is hidden while a fact cannot be read", async () => {
  const { helpers, thread, watch, home, announced } = await daemon();
  await helpers.start();
  const helper = await thread(await thread());
  await helpers.look();
  await watch(24);
  expect(helpers.hiddenSince(helper)).not.toBeNull();
  for (const file of ["schedules/broken.json", "graphs/broken/v1.json", "runs/broken/run.json"]) {
    const broken = path.join(home, file);
    await mkdir(path.dirname(broken), { recursive: true });
    await writeFile(broken, "{ not json");
    announced.length = 0;
    await helpers.look();
    expect(helpers.hiddenSince(helper)).toBeNull();
    expect(announced).toEqual([[helper]]);
    await rm(file.startsWith("schedules") ? broken : path.dirname(broken), { recursive: true });
    await helpers.look();
    expect(helpers.hiddenSince(helper)).not.toBeNull();
  }

  // It may be a child of any thread.
  const unread = await daemon(async (other) => {
    await mkdir(path.join(other, "agents", "work"), { recursive: true });
    await writeFile(path.join(other, "agents", "work", `${randomUUID()}.json`), "{ not json");
  });
  await unread.helpers.start();
  const kept = await unread.thread(await unread.thread());
  await unread.helpers.look();
  await unread.watch(25);
  expect(unread.helpers.hiddenSince(kept)).toBeNull();
});

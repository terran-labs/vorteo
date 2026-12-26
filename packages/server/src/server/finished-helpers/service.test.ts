import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  getFinishedHelperTabLabel,
  getOpenAgentTabLabel,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { AgentPromptSource } from "../agent/agent-prompt.js";
import { createAgentMessageDelivery } from "../agent/agent-messages/index.js";
import { AgentManager } from "../agent/agent-manager.js";
import { sendPreparedPromptToAgent } from "../agent/agent-prompt.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { writeFileAtomic } from "../atomic-file.js";
import { extractAttention } from "../persistence-hooks.js";
import { createGraphStore } from "../runs/graph/store.js";
import { createRunRecordStore } from "../runs/record/store.js";
import { ScheduleStore } from "../schedule/store.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { noteScheduleChange, openFinishedHelpers } from "./open.js";

const MINUTE = 60_000;
const logger = pino({ level: "silent" });

/** The real records, thread manager, schedules and message delivery, on a clock of our own. */
async function daemon(
  before: (home: string) => Promise<unknown> = async () => {},
  existingHome?: string,
) {
  const home = existingHome ?? (await mkdtemp(path.join(os.tmpdir(), "finished-helpers-")));
  await before(home);
  const disk = { write: writeFileAtomic };
  const storage = new AgentStorage(path.join(home, "agents"), logger, (...file) =>
    disk.write(...file),
  );
  await storage.initialize();
  const workspace = (workspaceId: string) =>
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: "project",
      cwd: home,
      kind: "worktree",
      displayName: workspaceId,
      background: workspaceId === "background",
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
  const schedules = new ScheduleStore(path.join(home, "schedules"), logger, (change) =>
    noteScheduleChange(helpers, change),
  );
  const open = (quietHours: number | null = 24) =>
    openFinishedHelpers({
      quietHours,
      paseoHome: home,
      serverId: "here",
      agentManager: manager,
      agentStorage: storage,
      schedules,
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
  /** As the daemon stops: the records are saved before the notes about them. */
  const stop = async () => {
    await messages.close();
    for (const agent of manager.listAgents({ includeInternal: true }))
      await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();
    await helpers.stop();
  };
  onTestFinished(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });

  /**
   * Its starter was told of the result and got through a turn. Written directly, because a real turn
   * of a starter that is a helper too would open its own result again.
   */
  const handled = async (id: string, startedBy: string) => {
    await manager.flush();
    const at = new Date().toISOString();
    await storage.updateStopFacts(id, () => ({
      stopSeenByParentId: startedBy,
      stopSeenByParentAt: at,
      stopHandledByParentAt: at,
    }));
  };
  /** A thread whose first turn has ended. Nobody told its starter. */
  const unhandled = async (startedBy?: string, workspaceId = "shared") => {
    const { id } = await manager.createAgent({ provider: "codex", cwd: home }, randomUUID(), {
      workspaceId,
      labels: startedBy ? { [PARENT_AGENT_ID_LABEL]: startedBy } : {},
      createdByAgentId: startedBy,
    });
    await manager.runAgent(id, "Do it");
    await manager.flush();
    return id;
  };
  /** The same, and its starter handled the result. Nobody opened it. */
  const thread = async (startedBy?: string, workspaceId?: string) => {
    const id = await unhandled(startedBy, workspaceId);
    if (startedBy) await handled(id, startedBy);
    return id;
  };
  /** Looks again every 20 minutes for this long. */
  const watch = async (hours: number, by = helpers) => {
    for (let look = 0; look < hours * 3; look += 1) {
      timer += 20 * MINUTE;
      await by.look();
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
    disk,
    stop,
    storage,
    manager,
    messages,
    prompts,
    helpers,
    open,
    handled,
    unhandled,
    thread,
    watch,
    records,
    announced,
    schedules,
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
  // History does not show a background workspace, so nobody could find one hidden there.
  const inBackground = [await thread(lead, "background"), await thread(lead, "background")];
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
  for (const id of [alone, lead, ...inBackground]) expect(helpers.hiddenSince(id)).toBeNull();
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
  const { helpers, handled, thread, watch, messages, prompts, manager, storage } = await daemon();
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
  // Its starter has not handled the new result, so it stays, and so does the one above it.
  await helpers.look();
  await watch(25);
  expect(helpers.hiddenSince(below)).toBeNull();
  expect(helpers.hiddenSince(helper)).toBeNull();
  // Once handled, the quiet hours start again.
  await handled(below, helper);
  await helpers.look();
  await watch(23);
  expect(helpers.hiddenSince(below)).toBeNull();
  expect(helpers.hiddenSince(helper)).toBeNull();
  await watch(1);
  expect(helpers.hiddenSince(below)).not.toBeNull();
  // A look from History protects it from its parent's archive and lists nothing.
  const openTab = getOpenAgentTabLabel("phone");
  const lookedAt = getFinishedHelperTabLabel(openTab);
  await manager.setLabels(below, { [openTab]: "true", [lookedAt]: "true" });
  expect(helpers.hiddenSince(below)).not.toBeNull();
  await manager.setLabels(below, { [lookedAt]: "false" });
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

type Daemon = Awaited<ReturnType<typeof daemon>>;

const wakeAndForget = async ({ schedules }: Daemon, helper: string) => {
  const at = "2026-12-24T00:00:00.000Z";
  const { id } = await schedules.create({
    name: "Wake it",
    prompt: "Go on",
    cadence: { type: "every", everyMs: MINUTE },
    target: { type: "agent", agentId: helper },
    status: "active",
    createdAt: at,
    updatedAt: at,
    nextRunAt: at,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
  });
  await schedules.delete(id);
};

test.each<[string, (on: Daemon, helper: string) => Promise<unknown>]>([
  [
    "a pin that is taken off again",
    async ({ manager }, helper) => {
      await manager.updateAgentMetadata(helper, {
        labels: { "vorteo.pinned-at": "2026-12-24T00:00:00.000Z" },
      });
      await manager.updateAgentMetadata(helper, { labels: { "vorteo.pinned-at": "" } });
    },
  ],
  ["a schedule that is deleted again", wakeAndForget],
])("%s between two looks starts the 24 hours again", async (_name, happens) => {
  const on = await daemon();
  const { helpers, thread, watch, manager } = on;
  await helpers.start();
  const lead = await thread();
  const loaded = await thread(lead);
  const closed = await thread(lead);
  const quiet = await thread(lead);
  await manager.closeAgent(closed);
  await helpers.look();
  await watch(23);
  for (const helper of [loaded, closed]) await happens(on, helper);
  await watch(23);
  expect(helpers.hiddenSince(quiet)).not.toBeNull();
  for (const helper of [loaded, closed]) expect(helpers.hiddenSince(helper)).toBeNull();
  await watch(2);
  for (const helper of [loaded, closed]) expect(helpers.hiddenSince(helper)).not.toBeNull();
});

test("a run lists the hidden thread that started it at once, even one that already ended", async () => {
  const { helpers, thread, watch, home } = await daemon();
  await helpers.start();
  const lead = await thread();
  const starters = [await thread(lead), await thread(lead)];
  await helpers.look();
  await watch(24);
  for (const starter of starters) expect(helpers.hiddenSince(starter)).not.toBeNull();

  const doer = { by: "agent-profile", profile: "planner" };
  const items = [{ kind: "step", name: "Plan", doer }];
  await createGraphStore({ home, actions: new Set() }).save({
    format: 1,
    id: "ship",
    name: "Ship",
    spendingLimitTokens: null,
    items,
  });
  const runs = createRunRecordStore({ home, now: () => new Date() });
  for (const [at, starter] of starters.entries()) {
    await runs.create({
      format: 1,
      runId: `run-${at}`,
      startedAt: new Date().toISOString(),
      request: "Ship it",
      directory: home,
      fromCommit: null,
      startedBy: { agentId: starter },
      inner: null,
      graph: { id: "ship", version: 1 },
      spendingLimitTokens: null,
    });
    if (at === 1) await runs.append(`run-${at}`, { move: "ended", end: "done" });
    helpers.runChanged(`run-${at}`);
  }
  for (const starter of starters)
    await expect.poll(() => helpers.hiddenSince(starter), { timeout: 10_000 }).toBeNull();
});

test("a helper stays when an owner may have answered its approval, and not for being unread", async () => {
  const { helpers, thread, watch, manager, storage } = await daemon();
  await helpers.start();
  const lead = await thread();
  const [approved, byAgent] = [await thread(lead), await thread(lead)];
  const allow = { behavior: "allow" } as const;
  await manager.respondToPermission(approved, "ask", allow, {
    ownerAdmitted: false,
    mayBeOwner: true,
  });
  await manager.respondToPermission(byAgent, "ask", allow, { ownerAdmitted: false });
  // A session that is loaded again does not know who answered. The record does.
  await manager.closeAgent(approved);
  const record = storage.getLoadedRecord(approved)!;
  await manager.resumeAgentFromPersistence(record.persistence!, { cwd: record.cwd }, approved, {
    workspaceId: "shared",
    labels: record.labels,
    createdByAgentId: lead,
  });
  await manager.flush();
  await manager.closeAgent(approved);
  await helpers.look();
  await watch(25);
  // Nobody opened this one, and its starter has handled it.
  expect(helpers.hiddenSince(byAgent)).not.toBeNull();
  expect(helpers.hiddenSince(approved)).toBeNull();
});

test("a helper marked unread stays, also when the clock was set back since it was handled", async () => {
  const { helpers, thread, watch, manager, storage } = await daemon();
  await helpers.start();
  const lead = await thread();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T12:00:00.000Z") });
  onTestFinished(() => void vi.useRealTimers());
  const [loaded, closed, reloaded] = [await thread(lead), await thread(lead), await thread(lead)];
  const marked = [loaded, closed, reloaded];
  await manager.closeAgent(closed);
  for (const id of marked) await manager.clearAgentAttention(id);
  vi.setSystemTime(new Date("2026-12-25T11:55:00.000Z"));
  for (const id of marked) await manager.markAgentUnread(id);
  await manager.closeAgent(reloaded);
  const record = storage.getLoadedRecord(reloaded)!;
  await manager.resumeAgentFromPersistence(record.persistence!, { cwd: record.cwd }, reloaded, {
    workspaceId: "shared",
    labels: record.labels,
    createdByAgentId: lead,
    attention: extractAttention(record),
  });
  await manager.flush();
  await helpers.look();
  await watch(25);
  for (const id of marked) expect(helpers.hiddenSince(id)).toBeNull();
  for (const id of marked) await manager.clearAgentAttention(id);
  await helpers.look();
  await watch(24);
  for (const id of marked) expect(helpers.hiddenSince(id)).not.toBeNull();
});

/** Tells the starter that this thread stopped, the way a finish notice that reached it does. */
const tell = ({ manager, storage }: Daemon, id: string, starter: string) =>
  manager.noteStopNoticeTaken(id, starter, storage.getLoadedRecord(id)!.updatedAt);

test.each<[string, (on: Daemon, id: string, starter: string) => Promise<unknown>]>([
  ["its starter was never told", async () => {}],
  ["its starter is still in the turn that was told", tell],
  [
    "its starter's turn failed after it was told",
    async (on, id, starter) => {
      await tell(on, id, starter);
      await expect(on.manager.runAgent(starter, "Emit a turn failure")).rejects.toThrow();
    },
  ],
])("a helper that was read stays listed when %s", async (_name, happens) => {
  const on = await daemon();
  const { helpers, thread, unhandled, watch, manager, storage } = on;
  await helpers.start();
  const lead = await thread();
  const helper = await unhandled(lead);
  await manager.clearAgentAttention(helper);
  await happens(on, helper, lead);
  await manager.flush();
  expect(storage.getLoadedRecord(helper)!.stopHandledByParentAt).toBeUndefined();
  await helpers.look();
  await watch(48);
  expect(helpers.hiddenSince(helper)).toBeNull();
});

test("the 24 hours start when the starter handled the result, and again after new activity", async () => {
  const on = await daemon();
  const { helpers, thread, unhandled, watch, manager } = on;
  await helpers.start();
  const lead = await thread();
  const helper = await unhandled(lead);
  await manager.clearAgentAttention(helper);
  const handle = async () => {
    await manager.flush();
    await tell(on, helper, lead);
    await manager.runAgent(lead, "Go on");
    await manager.flush();
    await helpers.look();
  };
  await helpers.look();
  await watch(23);
  await handle();
  await watch(23);
  expect(helpers.hiddenSince(helper)).toBeNull();
  await watch(1);
  expect(helpers.hiddenSince(helper)).not.toBeNull();

  await manager.runAgent(helper, "One more thing");
  await manager.clearAgentAttention(helper);
  expect(helpers.hiddenSince(helper)).toBeNull();
  await helpers.look();
  await watch(25);
  expect(helpers.hiddenSince(helper)).toBeNull();
  await handle();
  await watch(23);
  expect(helpers.hiddenSince(helper)).toBeNull();
  await watch(1);
  expect(helpers.hiddenSince(helper)).not.toBeNull();
});

test("a helper that an earlier version marked unread after it was handled stays", async () => {
  const { helpers, thread, watch, manager, storage } = await daemon();
  await helpers.start();
  const lead = await thread();
  const [marked, other] = [await thread(lead), await thread(lead)];
  await manager.closeAgent(marked);
  const record = storage.getLoadedRecord(marked)!;
  const later = new Date(Date.parse(record.stopHandledByParentAt!) + MINUTE).toISOString();
  await storage.upsert({
    ...record,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: later,
    markedUnread: undefined,
  });
  await helpers.look();
  await watch(25);
  expect(helpers.hiddenSince(other)).not.toBeNull();
  expect(helpers.hiddenSince(marked)).toBeNull();
});

test.each([
  ["the daemon keeps running", false],
  ["the daemon restarts", true],
])("an old handling that could not be removed does not count when %s", async (_name, restarts) => {
  const first = await daemon();
  await first.helpers.start();
  const lead = await first.thread();
  const [helper, other] = [await first.thread(lead), await first.thread(lead)];
  // The first write without the handling is the one that removes it as the next turn starts.
  let failed = 0;
  first.disk.write = async (file, text) => {
    const isRemoval =
      file.includes(helper) && !JSON.parse(String(text)).stopHandledByParentAt && failed === 0;
    if (!isRemoval) return writeFileAtomic(file, text);
    failed += 1;
    throw new Error("The disk is full");
  };
  await first.manager.runAgent(helper, "One more thing");
  await first.manager.clearAgentAttention(helper);
  await first.manager.flush();
  await first.helpers.look();
  expect(failed).toBe(1);

  if (restarts) await first.stop();
  const on = restarts ? await daemon(undefined, first.home) : first;
  if (restarts) await on.helpers.start();
  await on.helpers.look();
  await on.watch(25);
  expect(on.helpers.hiddenSince(other)).not.toBeNull();
  expect(on.helpers.hiddenSince(helper)).toBeNull();
});

test("a thread with a child on another machine stays after a crash, and if hiding was off", async () => {
  const { helpers, open, thread, watch } = await daemon();
  await helpers.start();
  const lead = await thread();
  const [whileOn, whileOff, none] = [await thread(lead), await thread(lead), await thread(lead)];
  await helpers.look();
  await helpers.noteRemoteChild(whileOn);
  await open(null).noteRemoteChild(whileOff);
  // The first one never stopped, so it saved nothing more.
  const restarted = open();
  onTestFinished(() => restarted.stop());
  await restarted.start();
  await watch(25, restarted);
  expect(restarted.hiddenSince(none)).not.toBeNull();
  expect(restarted.hiddenSince(whileOn)).toBeNull();
  expect(restarted.hiddenSince(whileOff)).toBeNull();
});

test("no thread is created on another machine while nobody could write down who started it", async () => {
  const { helpers, open, thread, home } = await daemon();
  await helpers.start();
  const lead = await thread();
  // A file where the folder belongs.
  const folder = path.join(home, "finished-helpers-remote");
  await writeFile(folder, "");
  for (const host of [helpers, open(null)])
    await expect(host.noteRemoteChild(lead)).rejects.toThrow("No thread was created");
  await rm(folder);
  // It was not taken as written down, so the next try writes it.
  await helpers.noteRemoteChild(lead);
  expect(await readdir(folder)).toEqual([`${lead}.json`]);
});

test("a crash does not bring back quiet hours that a short-lived schedule ended", async () => {
  const on = await daemon();
  const { helpers, open, thread, watch } = on;
  await helpers.start();
  const lead = await thread();
  const helper = await thread(lead);
  await helpers.look();
  await watch(23);
  await wakeAndForget(on, helper);
  // The first one never stopped, so nothing says what it last knew.
  const restarted = open();
  onTestFinished(() => restarted.stop());
  await restarted.start();
  await watch(23, restarted);
  expect(restarted.hiddenSince(helper)).toBeNull();
  await watch(2, restarted);
  expect(restarted.hiddenSince(helper)).not.toBeNull();
});

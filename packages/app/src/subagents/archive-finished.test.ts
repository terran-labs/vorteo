import { describe, expect, it, vi } from "vitest";
import { MutationObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import {
  clearArchiveMutationFn,
  bulkArchiveMessage,
  createArchiveFinishedSubagents,
  type ClearArchiveConnection,
  describeArchiveFinishedResult,
  type ManagedArchiveAnswer,
  type ManagedSubagentLookup,
} from "./archive-finished";
import { isManagedWorkerBulkArchivable } from "./row-group";
import type { PaseoSubagentRow, ProviderSubagentRow } from "./select";

function paseo(id: string, status: PaseoSubagentRow["status"] = "idle"): PaseoSubagentRow {
  return {
    kind: "paseo",
    address: { serverId: "server-1", agentId: id },
    id,
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    turn:
      status === "running"
        ? { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null }
        : { phase: "idle", cancellationRequestId: null },
    requiresAttention: false,
    createdAt: new Date(),
  };
}

function provider(
  id: string,
  status: ProviderSubagentRow["status"] = "completed",
): ProviderSubagentRow {
  return {
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    requiresAttention: false,
    createdAt: new Date(),
  };
}

const ARCHIVED: ManagedArchiveAnswer = { archived: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("createArchiveFinishedSubagents", () => {
  it("does not substitute another environment's newly finished child after confirmation", async () => {
    const a = paseo("a"),
      b = paseo("b");
    const sent: string[] = [];
    const archive = createArchiveFinishedSubagents([a, b], {
      getManagedSubagent: (address) => paseo(address.agentId),
      archiveManagedSubagent: async ({ serverId, agentId }) => {
        sent.push(`${serverId}:${agentId}`);
        return ARCHIVED;
      },
      dismissProviderSubagents: () => {},
    });
    const confirmed = [a.address, b.address];
    archive.setRows([a, { ...b, address: { ...b.address, serverId: "another-host" } }]);
    await archive.archiveFinished(confirmed);
    // Exactly the confirmed workers are asked for; the newcomer on another host is not.
    expect(sent).toEqual(["server-1:a", "server-1:b"]);
  });

  it("dismisses provider rows before sequential managed archives and reports combined progress", async () => {
    const first = deferred<ManagedArchiveAnswer>();
    const second = deferred<ManagedArchiveAnswer>();
    const current = new Map<string, ManagedSubagentLookup>([
      ["first", paseo("first")],
      ["second", paseo("second")],
      ["resumed", paseo("resumed", "running")],
    ]);
    const events: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [provider("native"), paseo("first"), paseo("second"), paseo("resumed")],
      {
        getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
        archiveManagedSubagent: ({ agentId: id }) => {
          events.push(`archive:${id}`);
          return id === "first" ? first.promise : second.promise;
        },
        dismissProviderSubagents: (ids) => events.push(`dismiss:${ids.join(",")}`),
      },
    );
    const progress: string[] = [];
    archive.subscribe(() => {
      const status = archive.getState().status;
      if (status.kind === "archiving") {
        progress.push(`${status.completedCount}/${status.totalCount}`);
      }
    });

    const operation = archive.archiveFinished();
    expect(archive.getState().status).toEqual({
      kind: "archiving",
      completedCount: 1,
      totalCount: 4,
    });
    expect(events).toEqual(["dismiss:native", "archive:first"]);

    first.resolve(ARCHIVED);
    await expect.poll(() => events).toEqual(["dismiss:native", "archive:first", "archive:second"]);

    second.resolve(ARCHIVED);
    await expect(operation).resolves.toMatchObject({
      archivedPaseoIds: ["first", "second"],
      dismissedProviderIds: ["native"],
      skippedPaseoIds: ["resumed"],
      failures: [],
    });
    expect(progress).toEqual(["0/4", "1/4", "2/4", "3/4", "4/4"]);
    expect(archive.getState().result).toEqual({
      totalCount: 4,
      clearedCount: 3,
      kept: [
        { reason: "working", workers: [{ address: paseo("resumed").address, label: "resumed" }] },
      ],
      failures: [],
    });
  });

  it("keeps failed workers visible and rechecks workers that looked idle", async () => {
    // "flipped" looked idle when the track rendered but had failed by the time Clear ran.
    const current = new Map<string, ManagedSubagentLookup>([
      ["done", paseo("done")],
      ["broken", paseo("broken", "error")],
      ["flipped", paseo("flipped", "error")],
    ]);
    const events: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [provider("native", "failed"), paseo("done"), paseo("broken", "error"), paseo("flipped")],
      {
        getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
        archiveManagedSubagent: async ({ agentId: id }) => {
          events.push(`archive:${id}`);
          return ARCHIVED;
        },
        dismissProviderSubagents: (ids) => events.push(`dismiss:${ids.join(",")}`),
      },
    );

    // A failed provider row stays for inspection too, like a failed managed worker.
    expect(archive.getState().eligibleCount).toBe(2);
    await expect(archive.archiveFinished()).resolves.toMatchObject({
      archivedPaseoIds: ["done"],
      dismissedProviderIds: [],
      kept: [{ worker: { label: "flipped" }, reason: "failed" }],
    });
    expect(events).toEqual(["archive:done"]);
  });

  it("counts and archives a worker whose idle session was released", async () => {
    const released = paseo("released", "closed");
    const failed = { ...paseo("failed", "closed"), lastError: "Turn failed" };
    const current = new Map<string, ManagedSubagentLookup>([
      ["released", released],
      ["failed", failed],
    ]);
    const archive = createArchiveFinishedSubagents([released, failed], {
      getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
      archiveManagedSubagent: async () => ARCHIVED,
      dismissProviderSubagents: () => {},
    });

    expect(archive.getState().eligibleCount).toBe(1);
    expect((await archive.archiveFinished()).archivedPaseoIds).toEqual(["released"]);
  });

  // A released builder whose internal reviewer is running: the app cannot see the reviewer, so
  // only the updated daemon's guarded archive may take the builder.
  function fakeHost() {
    const sent: string[] = [];
    const host = {
      sent,
      handshake: null as { features: { finishedWorkerArchive: boolean } } | null,
      connection: (): ClearArchiveConnection => ({
        serverInfo: () => host.handshake,
        archivePlain: async ({ agentId }) => {
          sent.push(`plain:${agentId}`);
          return { archivedAt: "2026-12-12T00:00:00.000Z" };
        },
        archiveGuarded: async ({ agentId }) => {
          sent.push(`guarded:${agentId}`);
          return { archivedAt: "2026-12-12T00:00:00.000Z" };
        },
      }),
    };
    return host;
  }

  it("sends nothing while reconnecting, then the archive the request was selected under", async () => {
    const host = fakeHost();
    const send = clearArchiveMutationFn(host.connection);
    const builder = { serverId: "server-1", agentId: "builder", guarded: true };

    // Reconnecting: the capability is unknown, so nothing is sent.
    await expect(send(builder)).resolves.toEqual({ refused: "connecting" });
    expect(host.sent).toEqual([]);
    host.handshake = { features: { finishedWorkerArchive: true } };
    await send(builder);
    expect(host.sent).toEqual(["guarded:builder"]);
  });

  // Clear is pressed, the browser goes offline before the request runs, and the same host comes
  // back on another daemon version. The request sends only the archive it was selected under.
  it.each([
    { change: "selected guarded, run after rollback", guarded: true, after: false },
    { change: "selected plain, run after update", guarded: false, after: true },
  ])("a request paused offline sends nothing when $change", async ({ guarded, after }) => {
    const host = fakeHost();
    host.handshake = { features: { finishedWorkerArchive: guarded } };
    const queryClient = new QueryClient();
    // Mounted, as the app's client is, so it resumes paused requests when the browser is back.
    queryClient.mount();
    const clear = new MutationObserver(queryClient, {
      mutationFn: clearArchiveMutationFn(host.connection),
    });
    onlineManager.setOnline(false);
    try {
      const done = clear.mutate({ serverId: "server-1", agentId: "builder", guarded });
      await vi.waitFor(() => expect(clear.getCurrentResult().isPaused).toBe(true));
      host.handshake = { features: { finishedWorkerArchive: after } };
      onlineManager.setOnline(true);
      await expect(done).resolves.toEqual({ refused: "connecting" });
    } finally {
      onlineManager.setOnline(true);
      queryClient.unmount();
    }
    // A rolled-back daemon's plain archive would take a running reviewer below the builder.
    expect(host.sent).toEqual([]);
  });

  it("neither counts nor offers an idle worker whose turn is still open", async () => {
    const open = {
      ...paseo("open"),
      turn: { phase: "open" as const, turnId: null, startedAt: null, cancellationRequestId: null },
    };
    const events: string[] = [];
    const archive = createArchiveFinishedSubagents([open, paseo("done")], {
      getManagedSubagent: ({ agentId: id }) => (id === "open" ? open : paseo(id)),
      archiveManagedSubagent: async ({ agentId: id }) => {
        events.push(`archive:${id}`);
        return ARCHIVED;
      },
      dismissProviderSubagents: () => {},
    });

    expect(archive.getState().eligibleCount).toBe(1);
    await expect(archive.archiveFinished()).resolves.toMatchObject({
      archivedPaseoIds: ["done"],
      skippedPaseoIds: [],
    });
    expect(events).toEqual(["archive:done"]);
  });

  it("reports a kept worker with the host's reason, reads it again, and keeps the line", async () => {
    const refreshed: string[] = [];
    const archive = createArchiveFinishedSubagents([paseo("done"), paseo("resumed")], {
      getManagedSubagent: (address) => paseo(address.agentId),
      // The card's copy says idle; the host knows the worker started a new turn.
      archiveManagedSubagent: async ({ agentId: id }) =>
        id === "resumed" ? { refused: "working" } : ARCHIVED,
      refreshManagedSubagent: async ({ agentId: id }) => {
        refreshed.push(id);
        return true;
      },
      dismissProviderSubagents: () => {},
    });

    await archive.archiveFinished();
    const result = archive.getState().result;
    expect(result).toEqual({
      totalCount: 2,
      clearedCount: 1,
      kept: [
        { reason: "working", workers: [{ address: paseo("resumed").address, label: "resumed" }] },
      ],
      failures: [],
    });
    expect(refreshed).toEqual(["resumed"]);
    // The line names the worker it kept, not only how many.
    expect(describeArchiveFinishedResult(result!)).toBe(
      "Cleared 1 of 2. Kept 1: resumed started working again.",
    );

    // The line is about the last Clear: other rows changing leave it alone.
    archive.setRows([paseo("resumed", "running"), paseo("later")]);
    expect(archive.getState().result).toBe(result);
    archive.dismissResult();
    expect(archive.getState().result).toBeNull();
  });

  it("reports why nothing could be archived instead of hiding the reason", async () => {
    const refreshed: string[] = [];
    const archive = createArchiveFinishedSubagents([paseo("a"), paseo("b")], {
      getManagedSubagent: (address) => paseo(address.agentId),
      archiveManagedSubagent: async () => {
        throw new Error(
          "Archive blocked: this workspace is protected from archival. Remove schedules to archive. The workspace and its threads were not archived.",
        );
      },
      refreshManagedSubagent: async ({ agentId: id }) => {
        refreshed.push(id);
        return true;
      },
      dismissProviderSubagents: () => {},
    });

    await archive.archiveFinished();
    const result = archive.getState().result;
    expect(result).toMatchObject({ totalCount: 2, clearedCount: 0, kept: [] });
    expect(result?.failures).toHaveLength(1);
    expect(result?.failures[0]?.workers.map((worker) => worker.label)).toEqual(["a", "b"]);
    expect(archive.getState().eligibleCount).toBe(2);
    expect(refreshed).toEqual([]);
    // The workspace-wide schedule rule gets words the owner can act on.
    expect(describeArchiveFinishedResult(result!)).toBe(
      "Nothing was cleared. a, b: their top-level thread has a schedule, and while it stands no thread under it can be archived. Complete or remove the schedule to clear them.",
    );
  });

  it("explains a schedule only for the workers it stopped and names the other failures", () => {
    const worker = (id: string) => ({ address: paseo(id).address, label: id });
    const line = describeArchiveFinishedResult({
      totalCount: 2,
      clearedCount: 0,
      kept: [],
      failures: [
        {
          message:
            "Archive blocked: this workspace is protected from archival. Remove schedules to archive.",
          workers: [worker("scheduled")],
        },
        { message: "this app lost its connection", workers: [worker("remote")] },
      ],
    });
    expect(line).toBe(
      "Nothing was cleared. scheduled: their top-level thread has a schedule, and while it stands no thread under it can be archived. Complete or remove the schedule to clear it; remote: this app lost its connection.",
    );
  });

  it("rechecks each managed child before asking its host", async () => {
    const rows = [
      paseo("first"),
      paseo("resumed"),
      paseo("missing"),
      paseo("archived"),
      paseo("reparented"),
      paseo("running"),
      paseo("initializing"),
      paseo("builder"),
    ];
    const current = new Map<string, ManagedSubagentLookup>([
      ["first", paseo("first")],
      ["resumed", paseo("resumed")],
      ["archived", "archived"],
      ["reparented", "moved"],
      ["running", { ...paseo("running"), turn: paseo("running", "running").turn }],
      ["initializing", paseo("initializing", "initializing")],
      // Finished itself, but a worker it started is still at work.
      ["builder", { ...paseo("builder"), unfinishedBelow: true }],
    ]);
    const archived: string[] = [];
    const archive = createArchiveFinishedSubagents(rows, {
      getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
      archiveManagedSubagent: async ({ agentId: id }) => {
        archived.push(id);
        current.set("resumed", paseo("resumed", "running"));
        return ARCHIVED;
      },
      dismissProviderSubagents: () => undefined,
    });

    await expect(archive.archiveFinished()).resolves.toMatchObject({
      // Archived elsewhere is what Clear wanted. A worker merely missing from the store is not
      // counted as archived: without its host's word it cannot be confirmed.
      archivedPaseoIds: ["first", "archived"],
      kept: [
        { worker: { label: "resumed" }, reason: "working" },
        { worker: { label: "reparented" }, reason: "moved" },
        { worker: { label: "running" }, reason: "working" },
        { worker: { label: "initializing" }, reason: "working" },
        { worker: { label: "builder" }, reason: "subagents" },
      ],
      failures: [{ worker: { label: "missing" } }],
    });
    expect(archived).toEqual(["first"]);
  });

  it("reports every confirmed worker, even one that changed before its turn", async () => {
    const current = new Map<string, ManagedSubagentLookup>([
      ["builder", paseo("builder")],
      ["reviewer", paseo("reviewer")],
    ]);
    const archive = createArchiveFinishedSubagents([paseo("builder"), paseo("reviewer")], {
      getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
      archiveManagedSubagent: async () => ARCHIVED,
      dismissProviderSubagents: () => {},
    });
    const confirmed = [paseo("builder").address, paseo("reviewer").address];
    // While the confirmation is open, the reviewer starts working again.
    current.set("reviewer", paseo("reviewer", "running"));
    archive.setRows([paseo("builder"), paseo("reviewer", "running")]);

    await archive.archiveFinished(confirmed);
    const result = archive.getState().result;
    expect(result).toMatchObject({ totalCount: 2, clearedCount: 1 });
    expect(describeArchiveFinishedResult(result!)).toBe(
      "Cleared 1 of 2. Kept 1: reviewer started working again.",
    );
  });

  it("asks the host about a worker the card lacks or would keep before deciding", async () => {
    // The card lost `vanished` and `unreachable`, its copy of `resumed` is out of date, and it
    // shows `relocated` under another thread although its host has archived it.
    const current = new Map<string, ManagedSubagentLookup>([
      ["resumed", paseo("resumed", "running")],
      ["relocated", "moved"],
    ]);
    const hostHas = new Map<string, ManagedSubagentLookup | null>([
      ["vanished", null],
      ["resumed", paseo("resumed")],
      ["relocated", null],
    ]);
    const archived: string[] = [];
    const refreshedHosts: string[][] = [];
    const rows = [paseo("vanished"), paseo("unreachable"), paseo("resumed"), paseo("relocated")];
    const archive = createArchiveFinishedSubagents(rows, {
      getManagedSubagent: ({ agentId: id }) => current.get(id) ?? "missing",
      archiveManagedSubagent: async ({ agentId: id }) => {
        archived.push(id);
        return ARCHIVED;
      },
      refreshManagedSubagent: async ({ agentId: id }) => {
        if (!hostHas.has(id)) throw new Error("host unavailable");
        const fresh = hostHas.get(id);
        if (fresh) current.set(id, fresh);
        return Boolean(fresh);
      },
      onArchivedOn: (serverIds) => refreshedHosts.push([...serverIds]),
      dismissProviderSubagents: () => {},
    });

    await expect(archive.archiveFinished(rows.map((row) => row.address))).resolves.toMatchObject({
      // The host has no such thread: archived. Its fresh copy says finished: archived now.
      archivedPaseoIds: ["vanished", "resumed", "relocated"],
      // A host that cannot be asked confirms nothing, so the worker is reported, not counted.
      failures: [{ worker: { label: "unreachable" } }],
    });
    expect(archived).toEqual(["resumed"]);
    // The lists refresh once per host after the run, not once per worker.
    expect(refreshedHosts).toEqual([["server-1"]]);
  });

  it("settles an archive still pending elsewhere with the host, not with its local time", async () => {
    // Another archive of `pending` wrote its time locally and is waiting for the host, which
    // then refuses it: the worker started working again.
    let local: ManagedSubagentLookup = "missing";
    const archive = createArchiveFinishedSubagents([paseo("pending")], {
      getManagedSubagent: () => local,
      refreshManagedSubagent: async () => {
        local = paseo("pending");
        return true;
      },
      archiveManagedSubagent: async () => ({ refused: "working" }),
      dismissProviderSubagents: () => {},
    });
    await expect(archive.archiveFinished([paseo("pending").address])).resolves.toMatchObject({
      archivedPaseoIds: [],
      kept: [{ worker: { label: "pending" }, reason: "working" }],
    });
  });

  it("dismisses finished provider rows locally without removing their descriptors", async () => {
    const finished = provider("finished");
    const running = provider("running", "running");
    const descriptors = new Map([
      ["finished", finished],
      ["running", running],
    ]);
    const dismissed: string[][] = [];
    const archive = createArchiveFinishedSubagents([...descriptors.values()], {
      getManagedSubagent: () => "missing",
      archiveManagedSubagent: async () => ARCHIVED,
      dismissProviderSubagents: (ids) => dismissed.push(ids),
    });

    await expect(archive.archiveFinished()).resolves.toMatchObject({
      archivedPaseoIds: [],
      dismissedProviderIds: ["finished"],
      skippedPaseoIds: [],
      failures: [],
    });

    expect(dismissed).toEqual([["finished"]]);
    expect(descriptors.get("finished")).toBe(finished);
    expect(descriptors.get("running")).toBe(running);
    expect(archive.getState().result).toBeNull();
  });

  // Bulk archive is an allow list: a worker is archived only when every condition holds.
  // Archiving another thread of the workspace, or the open thread, would be data loss.
  it.each([
    ["another thread of the workspace", { ...paseo("sibling"), ownWorker: false }, false, false],
    ["the open thread", { ...paseo("open"), ownWorker: false, current: true }, false, false],
    ["a worker with a turn open", paseo("busy", "running"), false, false],
    [
      "a worker with a running worker below",
      { ...paseo("parent"), hasRunningBelow: true, unfinishedBelow: true },
      false,
      false,
    ],
    [
      "a worker whose worker below waits for you",
      { ...paseo("p"), unfinishedBelow: true },
      false,
      false,
    ],
    [
      "a worker that waits for your answer",
      { ...paseo("asking"), openQuestionCount: 1 },
      false,
      false,
    ],
    ["a failed worker", paseo("failed", "error"), true, true],
    ["a finished worker", paseo("done"), false, true],
    [
      "a worker held on usage or with a recorded wait",
      { ...paseo("held"), recordedWait: true },
      false,
      false,
    ],
  ] as const)("archives %s: failed %s, stopped %s", (_label, row, failed, stopped) => {
    expect(isManagedWorkerBulkArchivable(row, "failed")).toBe(failed);
    expect(isManagedWorkerBulkArchivable(row, "stopped")).toBe(stopped);
  });

  it("bulk sweep re-checks each worker on the host and keeps anything not allowed", async () => {
    const failed = paseo("failed", "error");
    const finished = paseo("finished");
    const waiting: PaseoSubagentRow = { ...paseo("waiting"), recordedWait: true };
    const waitingBelow: PaseoSubagentRow = { ...paseo("waiting-below"), unfinishedBelow: true };
    const withRunningChild: PaseoSubagentRow = {
      ...paseo("parent-live-child"),
      unfinishedBelow: true,
      hasRunningBelow: true,
    };
    const retried = paseo("retried", "running");
    const asking: PaseoSubagentRow = { ...paseo("asking"), openQuestionCount: 1 };
    const rows = [failed, finished, waiting, waitingBelow, withRunningChild, retried, asking];
    const lookup = new Map<string, ManagedSubagentLookup>(rows.map((item) => [item.id, item]));
    // A sibling thread or the open thread is not this thread's worker on the host: "moved".
    lookup.set("sibling", "moved");
    const hostArchived: string[] = [];

    const archive = createArchiveFinishedSubagents(rows, {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      archiveManagedSubagent: async () => {
        throw new Error("guarded archive should not be called by bulk sweep");
      },
      archiveBulkManagedSubagent: async (address, mode) => {
        expect(mode).toBe("stopped");
        hostArchived.push(address.agentId);
        return ARCHIVED;
      },
      dismissProviderSubagents: () => {},
    });

    const outcome = await archive.archiveBulkStopped("stopped", [
      ...rows.map((item) => item.address),
      { serverId: "server-1", agentId: "sibling" },
    ]);
    expect(hostArchived).toEqual(["failed", "finished"]);
    expect(outcome.archivedPaseoIds).toEqual(["failed", "finished"]);
    expect(outcome.kept.map((item) => [item.worker.address.agentId, item.reason])).toEqual([
      ["waiting", "waiting"],
      ["waiting-below", "subagents"],
      ["parent-live-child", "subagents"],
      ["retried", "working"],
      ["asking", "needs_you"],
      ["sibling", "moved"],
    ]);
  });

  it("in failed bulk mode, skips a worker that is no longer failed by the time its turn arrives", async () => {
    const stillFailed = paseo("still-failed", "error");
    const recovered = paseo("recovered", "idle");
    const lookup = new Map<string, ManagedSubagentLookup>([
      ["still-failed", stillFailed],
      ["recovered", recovered],
    ]);
    const hostArchived: string[] = [];

    const archive = createArchiveFinishedSubagents([stillFailed, recovered], {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      archiveManagedSubagent: async () => ARCHIVED,
      archiveBulkManagedSubagent: async (address) => {
        hostArchived.push(address.agentId);
        return ARCHIVED;
      },
      dismissProviderSubagents: () => {},
    });

    const outcome = await archive.archiveBulkStopped("failed", [
      stillFailed.address,
      recovered.address,
    ]);
    expect(hostArchived).toEqual(["still-failed"]);
    expect(outcome.kept.map((item) => [item.worker.label, item.reason])).toEqual([
      ["recovered", "not_failed"],
    ]);
    expect(archive.getState().result?.clearedCount).toBe(1);
  });

  // The confirmation lists the threads it will archive, so none is archived unseen.
  it("names up to ten of the sub-agents a bulk archive will archive, then counts the rest", () => {
    const targets = Array.from({ length: 12 }, (_, index) => paseo(`worker-${index + 1}`));
    const message = bulkArchiveMessage(targets, "");
    for (const target of targets.slice(0, 10)) expect(message).toContain(target.title!);
    expect(message).not.toContain("worker-11");
    expect(message).toContain("2 more");
  });

  // The card's rule is a preview: the host's answer when it archives decides.
  it("keeps a worker the host refuses at the moment of archiving, and asks no host without the bulk archive", async () => {
    const failed = paseo("failed-then-review", "error");
    const lookup = new Map<string, ManagedSubagentLookup>([["failed-then-review", failed]]);
    const asked: string[] = [];
    const withHost = createArchiveFinishedSubagents([failed], {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      archiveManagedSubagent: async () => ARCHIVED,
      archiveBulkManagedSubagent: async (address, mode) => {
        asked.push(`${address.agentId}:${mode}`);
        return { refused: "waiting" };
      },
      dismissProviderSubagents: () => {},
    });
    const outcome = await withHost.archiveBulkStopped("failed", [failed.address]);
    expect(asked).toEqual(["failed-then-review:failed"]);
    expect(outcome.archivedPaseoIds).toEqual([]);
    expect(outcome.kept.map((item) => item.reason)).toEqual(["waiting"]);

    const plainArchive = vi.fn(async () => ARCHIVED);
    const olderHost = createArchiveFinishedSubagents([failed], {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      archiveManagedSubagent: plainArchive,
      dismissProviderSubagents: () => {},
    });
    const none = await olderHost.archiveBulkStopped("failed", [failed.address]);
    expect(plainArchive).not.toHaveBeenCalled();
    expect(none.archivedPaseoIds).toEqual([]);
    expect(none.failures).toHaveLength(1);
    // A read that finds no thread is not counted as archived; the host's "gone" is a failure.
    const vanished = createArchiveFinishedSubagents([failed], {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      refreshManagedSubagent: async () => false,
      archiveManagedSubagent: async () => ARCHIVED,
      archiveBulkManagedSubagent: async () => ({ refused: "gone" }),
      dismissProviderSubagents: () => {},
    });
    const gone = await vanished.archiveBulkStopped("failed", [failed.address]);
    expect(gone.archivedPaseoIds).toEqual([]);
    expect(gone.failures).toHaveLength(1);
  });

  it("refreshes locally-failed workers from host before the bulk archive and fails closed on refresh error", async () => {
    const staleFailed = paseo("retried-on-host", "error");
    const offlineFailed = paseo("offline-host", "error");
    const reopenedTurn: PaseoSubagentRow = {
      ...paseo("reopened-turn", "error"),
      turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
    };
    const lookup = new Map<string, ManagedSubagentLookup>([
      ["retried-on-host", staleFailed],
      ["offline-host", offlineFailed],
      ["reopened-turn", reopenedTurn],
    ]);
    const hostArchived: string[] = [];

    const archive = createArchiveFinishedSubagents([staleFailed, offlineFailed, reopenedTurn], {
      getManagedSubagent: (address) => lookup.get(address.agentId) ?? "missing",
      refreshManagedSubagent: async (address) => {
        if (address.agentId === "retried-on-host") {
          lookup.set("retried-on-host", paseo("retried-on-host", "running"));
          return true;
        }
        if (address.agentId === "offline-host") {
          throw new Error("connection lost");
        }
        return true;
      },
      archiveManagedSubagent: async () => ARCHIVED,
      archiveBulkManagedSubagent: async (address) => {
        hostArchived.push(address.agentId);
        return ARCHIVED;
      },
      dismissProviderSubagents: () => {},
    });

    const outcome = await archive.archiveBulkStopped("failed", [
      staleFailed.address,
      offlineFailed.address,
      reopenedTurn.address,
    ]);
    expect(hostArchived).toEqual([]);
    expect(outcome.kept.map((item) => [item.worker.label, item.reason])).toEqual([
      ["retried-on-host", "working"],
      ["reopened-turn", "working"],
    ]);
    expect(outcome.failures.map((item) => item.worker.label)).toEqual(["offline-host"]);
  });
});

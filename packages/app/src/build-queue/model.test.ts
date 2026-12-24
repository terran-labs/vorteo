import type { HeavyJob, HeavyJobStatus } from "@getpaseo/protocol/heavy-jobs";
import { describe, expect, it } from "vitest";
import { currentJobCounts } from "./count-summary";
import {
  deriveBuildQueueView,
  findBuildQueueThreadOwner,
  type BuildQueueEnvironmentInput,
} from "./model";

const NOW = Date.parse("2026-12-07T22:00:05Z");
const at = (hms: string) => Date.parse(`2026-12-07T${hms}Z`);
const titles: Record<string, string> = {
  gate: "heavy-work gate",
  quota: "quota switch",
  codex: "codex resume blocked",
};
const threadOwner = (agentId: string) =>
  titles[agentId] ? { serverId: "host", title: titles[agentId] } : null;

function job(id: string, overrides: Partial<HeavyJob>): HeavyJob {
  return { id, label: id, state: "waiting", ...overrides };
}

// A representative processor-budget queue snapshot: two jobs running, the first in
// line waiting for three cores of room under the 80% target, the rest behind it.
const budgetLine: HeavyJobStatus = {
  version: 1,
  kind: "budget",
  observedAt: NOW - 2_000,
  budget: {
    cores: 10,
    targetPercent: 80,
    usedPercent: 67,
    roomCores: 1.3,
    measuredAt: NOW - 3_000,
  },
  hold: null,
  jobs: [
    job("bench", {
      state: "running",
      agentId: "gate",
      cores: 3,
      arrivedAt: at("21:31:43"),
      startedAt: at("21:44:12"),
    }),
    job("trial", { state: "running", agentId: "gate", cores: 2, startedAt: at("21:51:58") }),
    job("quota-commit", {
      agentId: "quota",
      cores: 3,
      arrivedAt: at("21:43:20"),
      wait: { reason: "processor", text: "First in line." },
    }),
    job("codex-e2e", {
      agentId: "codex",
      cores: 3,
      arrivedAt: at("21:44:16"),
      wait: { reason: "processor", text: 'Behind "quota-commit".', behind: "quota-commit" },
    }),
    job("held-by-line", {
      agentId: "someone-unknown",
      cores: 1,
      arrivedAt: at("21:50:00"),
      wait: { reason: "queue", text: "Held by the line." },
    }),
    job("no-thread", { cores: 3, arrivedAt: at("21:53:59"), wait: { reason: "processor" } }),
  ],
};

const options = { now: NOW, viewerServerId: "host", viewerAgentId: "codex", threadOwner };

describe("deriveBuildQueueView", () => {
  it("shows who runs, who waits in line order, who each waits behind and why", () => {
    const view = deriveBuildQueueView(
      [{ serverId: "host", label: "Host", status: budgetLine }],
      options,
    );
    expect(view.runningCount).toBe(2);
    expect(view.waitingCount).toBe(4);
    const [host] = view.environments;

    expect(host.running.map((row) => [row.id, row.thread?.title, row.cores])).toEqual([
      ["bench", "heavy-work gate", 3],
      ["trial", "heavy-work gate", 2],
    ]);
    expect(host.waiting.map((row) => [row.id, row.position, row.wait?.kind])).toEqual([
      ["quota-commit", 1, "room"],
      ["codex-e2e", 2, "behind"],
      ["held-by-line", 3, "line"],
      ["no-thread", 4, "behind"],
    ]);
    // The first in line waits for room for the 3 cores it needs.
    expect(host.waiting[0].wait?.needCores).toBe(3);
    // The viewer's own job is marked, and an unknown thread is left unlinked with hasThread: true.
    expect(host.waiting.filter((row) => row.mine).map((row) => row.id)).toEqual(["codex-e2e"]);
    expect(host.waiting[2]).toMatchObject({ thread: null, hasThread: true });
    expect(host.waiting[3]).toMatchObject({ thread: null, hasThread: false });
    // What the line holds up: four waiting jobs from three threads (one job has no thread).
    expect(host.heldThreads).toBe(3);
    expect(view.visible).toBe(true);

    // Capacity: granted cores per running job, and the rest of the measured use as other load.
    expect(host.capacity).toMatchObject({ cores: 10, targetPercent: 80, usedPercent: 67 });
    expect(host.capacity?.segments.map((segment) => [segment.jobId, segment.cores])).toEqual([
      ["bench", 3],
      ["trial", 2],
    ]);
    expect(host.capacity?.otherCores).toBeCloseTo(1.7);
    expect(host.stale).toBe(false);
  });

  it("puts the first waiter of a one-at-a-time queue behind the running job", () => {
    const slot: HeavyJobStatus = {
      version: 1,
      kind: "slot",
      observedAt: NOW,
      jobs: [
        job("server build", { state: "running", startedAt: NOW - 60_000 }),
        job("typecheck", { wait: { reason: "slot" } }),
        job("web build", { wait: { reason: "slot" } }),
      ],
    };
    const [env] = deriveBuildQueueView([{ serverId: "dev", label: "Dev", status: slot }], {
      ...options,
      viewerAgentId: null,
    }).environments;
    expect(env.capacity).toBeNull();
    expect(env.waiting.map((row) => [row.id, row.wait?.kind, row.wait?.behindId])).toEqual([
      ["typecheck", "slot", "server build"],
      ["web build", "behind", "typecheck"],
    ]);
  });

  it("explains a hold on all new work and leaves out environments without a line", () => {
    const quiet: HeavyJobStatus = {
      ...budgetLine,
      observedAt: NOW - 120_000,
      hold: { reason: "quiet", text: "Vorteo restarted 40s ago.", until: NOW + 80_000 },
      jobs: [
        job("quota-commit", {
          agentId: "quota",
          arrivedAt: at("21:43:20"),
          wait: { reason: "quiet" },
        }),
        job("codex-e2e", {
          agentId: "codex",
          arrivedAt: at("21:44:16"),
          wait: { reason: "quiet" },
        }),
      ],
    };
    const view = deriveBuildQueueView(
      [
        { serverId: "host", label: "Host", status: quiet },
        { serverId: "dev", label: "Dev", status: null },
      ],
      { ...options, viewerAgentId: null },
    );
    expect(view.environments.map((env) => env.label)).toEqual(["Host"]);
    const [host] = view.environments;
    expect(host.hold).toMatchObject({ kind: "restart", until: NOW + 80_000 });
    expect(new Set(host.waiting.map((row) => row.wait?.kind))).toEqual(new Set(["restart"]));
    // A busy line written two minutes ago is shown with its time, not as current.
    expect(host.stale).toBe(true);
  });

  it("draws no capacity bar without cores, and no hold time a clock cannot show", () => {
    const odd: HeavyJobStatus = {
      ...budgetLine,
      budget: { cores: 0, targetPercent: 80, usedPercent: 50 },
      hold: { reason: "quiet", until: NOW * 1_000_000 },
    };
    const [host] = deriveBuildQueueView([{ serverId: "host", label: "Host", status: odd }], {
      ...options,
      viewerAgentId: null,
    }).environments;
    expect(host.capacity).toBeNull();
    expect(host.hold).toMatchObject({ kind: "restart", until: null });
  });

  it("marks a computer stale when its last read failed, as of its last good read", () => {
    const slot: HeavyJobStatus = {
      version: 1,
      kind: "slot",
      observedAt: NOW - 600_000,
      jobs: [job("server build", { state: "running", startedAt: NOW - 600_000 })],
    };
    const read = (input: Partial<BuildQueueEnvironmentInput>) => {
      const [env] = deriveBuildQueueView(
        [{ serverId: "dev", label: "Dev", status: slot, ...input }],
        { ...options, viewerAgentId: null },
      ).environments;
      return [env.stale, env.asOf];
    };
    // A one-at-a-time queue writes only when something changes, so its age alone means nothing.
    expect(read({})).toEqual([false, null]);
    expect(read({ fetchFailed: true, readAt: NOW - 30_000 })).toEqual([true, NOW - 30_000]);
    // A time no clock can show, here nanoseconds, is never shown.
    const garbled = { ...slot, observedAt: NOW * 1_000_000 };
    expect(read({ status: garbled, fetchFailed: true })).toEqual([true, null]);
    // A refused file has no line, so nothing to date.
    expect(
      read({ status: null, error: "The status file is too large.", fetchFailed: true }),
    ).toEqual([true, null]);
  });

  it("stops counting a computer that has not answered for a minute, and keeps the others", () => {
    const counts = (away: Partial<BuildQueueEnvironmentInput>) =>
      currentJobCounts(
        deriveBuildQueueView(
          [
            { serverId: "host", label: "Host", status: budgetLine },
            {
              serverId: "dev",
              label: "Dev",
              status: {
                ...budgetLine,
                jobs: [job("server build", { state: "running", startedAt: NOW - 600_000 })],
              },
              ...away,
            },
          ],
          options,
        ),
      );
    expect(counts({})).toEqual({ runningCount: 3, waitingCount: 4 });
    // One missed read does not blink the count away.
    expect(counts({ fetchFailed: true, readAt: NOW - 20_000 }).runningCount).toBe(3);
    expect(counts({ fetchFailed: true, readAt: NOW - 90_000 }).runningCount).toBe(2);
  });

  it("shows a refused status file as that computer's error, and hides the card when nothing runs", () => {
    const idle: HeavyJobStatus = { version: 1, kind: "slot", observedAt: NOW, jobs: [] };
    const refused = deriveBuildQueueView(
      [
        { serverId: "host", label: "Host", status: null, error: "The status file is too large." },
        { serverId: "dev", label: "Dev", status: idle },
      ],
      { ...options, viewerAgentId: null },
    );
    expect(refused.visible).toBe(true);
    expect(refused.environments.map((env) => [env.label, env.error])).toEqual([
      ["Host", "The status file is too large."],
      ["Dev", null],
    ]);
    const quiet = deriveBuildQueueView([{ serverId: "dev", label: "Dev", status: idle }], {
      ...options,
      viewerAgentId: null,
    });
    expect(quiet.visible).toBe(false);
  });

  it("shows a shared queue once and links jobs to the daemon that owns each thread", () => {
    const shared = { ...budgetLine, queueId: "a".repeat(64) };
    const directory = {
      serverIds: ["peer", "host"],
      read: (serverId: string, agentId: string) => {
        if (serverId === "host" && titles[agentId]) return { title: titles[agentId] };
        if (serverId === "peer" && agentId === "quota") return { title: "Ambiguous thread" };
        if (serverId === "peer" && agentId === "someone-unknown") return { title: "Peer thread" };
        return null;
      },
    };
    const view = deriveBuildQueueView(
      [
        { serverId: "peer", label: "Peer", status: shared },
        { serverId: "host", label: "Host", status: shared },
      ],
      {
        ...options,
        threadOwner: (id) => findBuildQueueThreadOwner(id, directory),
      },
    );
    expect(view.environments.map((entry) => entry.serverId)).toEqual(["peer"]);
    expect([view.runningCount, view.waitingCount]).toEqual([2, 4]);
    expect(view.environments[0].running[0].thread).toMatchObject({
      serverId: "host",
      agentId: "gate",
    });
    expect(view.environments[0].waiting[0]).toMatchObject({ thread: null, hasThread: true });
    expect(view.environments[0].waiting[3]).toMatchObject({ thread: null, hasThread: false });
    expect(view.environments[0].waiting[1].mine).toBe(true);
    expect(view.environments[0].waiting[2].thread).toMatchObject({
      serverId: "peer",
      agentId: "someone-unknown",
    });
  });

  it("measures age by the computer's own clock, not the viewing device's", () => {
    // The phone's clock runs five minutes ahead of the computer that wrote the line.
    const [host] = deriveBuildQueueView(
      [{ serverId: "host", label: "Host", status: budgetLine, hostNow: NOW }],
      { ...options, now: NOW + 300_000, viewerAgentId: null },
    ).environments;
    expect(host.now).toBe(NOW);
    expect(host.stale).toBe(false);
  });

  it("deduplicates mixed-state duplicate job IDs before computing rows, counts and predecessors", () => {
    const duplicated: HeavyJobStatus = {
      version: 1,
      kind: "slot",
      observedAt: NOW - 1_000,
      jobs: [
        job("dup-build", {
          state: "waiting",
          agentId: "gate",
          arrivedAt: at("21:43:00"),
          wait: { reason: "slot" },
        }),
        job("dup-build", {
          state: "running",
          startedAt: at("21:44:00"),
        }),
        job("typecheck", {
          state: "waiting",
          agentId: "quota",
          arrivedAt: at("21:44:10"),
          wait: { reason: "slot" },
        }),
      ],
    };

    const view = deriveBuildQueueView(
      [{ serverId: "host", label: "Host", status: duplicated }],
      options,
    );
    expect([view.runningCount, view.waitingCount]).toEqual([1, 1]);
    const [host] = view.environments;
    expect(host.running.map((row) => row.id)).toEqual(["dup-build"]);
    expect(host.waiting.map((row) => row.id)).toEqual(["typecheck"]);
    expect(host.running[0]).toMatchObject({
      id: "dup-build",
      state: "running",
      arrivedAt: at("21:43:00"),
      startedAt: at("21:44:00"),
      thread: { serverId: "host", agentId: "gate", title: "heavy-work gate" },
      wait: null,
    });
    expect(host.waiting[0]).toMatchObject({
      id: "typecheck",
      state: "waiting",
      position: 1,
      wait: { kind: "slot", behindId: "dup-build" },
    });
  });
});

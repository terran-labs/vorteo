import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

test("two connected clients share sidebar order and expansion across reconnect", async () => {
  const daemon = await createTestPaseoDaemon({ agentClients: createTestAgentClients() });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const writer = new DaemonClient({ url, appVersion: "0.7.2" });
  let reader = new DaemonClient({ url, appVersion: "0.7.2" });
  try {
    await writer.connect();
    await reader.connect();
    await writer.changeSidebarState({
      type: "initialize",
      state: { projectOrder: ["first", "second"] },
    });
    await writer.changeSidebarState({
      type: "patch",
      patch: {
        projectOrder: ["second", "first"],
        workspaceOrderByProject: { first: ["two", "one"] },
        collapsedProjects: { second: true },
      },
    });
    expect((await reader.readSidebarState()).snapshot.state).toMatchObject({
      projectOrder: ["second", "first"],
      workspaceOrderByProject: { first: ["two", "one"] },
      collapsedProjects: { second: true },
    });
    await reader.changeSidebarState({
      type: "patch",
      patch: { collapsedProjects: { second: false, first: true } },
    });
    // The Host stores only what is collapsed.
    expect((await writer.readSidebarState()).snapshot.state?.collapsedProjects).toEqual({
      first: true,
    });
    await reader.close();
    reader = new DaemonClient({ url, appVersion: "0.7.2" });
    await reader.connect();
    expect((await reader.readSidebarState()).snapshot).toEqual(
      (await writer.readSidebarState()).snapshot,
    );
  } finally {
    await writer.close();
    await reader.close();
    await daemon.close();
  }
}, 30000);

test("sidebar conditional reads omit unchanged state and push events reach only subscribers", async () => {
  const daemon = await createTestPaseoDaemon({ agentClients: createTestAgentClients() });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const writer = new DaemonClient({ url, appVersion: "0.8.0" });
  const subscriber = new DaemonClient({ url, appVersion: "0.8.0" });
  const bystander = new DaemonClient({ url, appVersion: "0.8.0" });
  try {
    await writer.connect();
    await subscriber.connect();
    await bystander.connect();

    const bystanderEvents: unknown[] = [];
    bystander.on("sidebar.state.changed", (event) => bystanderEvents.push(event));

    // Uninitialized store never returns notModified even when revision 0 is passed.
    const initialRead = await writer.readSidebarState({ ifNoneMatchRevision: 0 });
    expect(initialRead.notModified).toBeUndefined();
    expect(initialRead.snapshot).toEqual({ revision: 0, state: null });

    const received: Array<{ revision: number; projectOrder: string[] }> = [];
    const observation = subscriber.observeEvents(["sidebar.state.changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "sidebar.state.changed") {
          received.push({
            revision: message.payload.revision,
            projectOrder: message.payload.state.projectOrder,
          });
        }
      },
    });
    await observation.ready;

    const initialized = await writer.changeSidebarState({
      type: "initialize",
      state: { projectOrder: ["one", "two"] },
    });
    expect(initialized.snapshot.revision).toBe(1);

    // Matching revision returns notModified without serializing state.
    const conditionalHit = await writer.readSidebarState({
      ifNoneMatchRevision: initialized.snapshot.revision,
    });
    expect(conditionalHit.notModified).toBe(true);
    expect(conditionalHit.snapshot).toEqual({ revision: 1, state: null });

    // Stale revision returns full state without notModified.
    const conditionalMiss = await writer.readSidebarState({ ifNoneMatchRevision: 0 });
    expect(conditionalMiss.notModified).toBeUndefined();
    expect(conditionalMiss.snapshot.state?.projectOrder).toEqual(["one", "two"]);

    await writer.changeSidebarState({
      type: "patch",
      patch: { projectOrder: ["two", "one"] },
    });

    await expect
      .poll(() => received, { timeout: 5000 })
      .toEqual([
        { revision: 1, projectOrder: ["one", "two"] },
        { revision: 2, projectOrder: ["two", "one"] },
      ]);
    expect(bystanderEvents).toEqual([]);
    await observation.release();
  } finally {
    await writer.close();
    await subscriber.close();
    await bystander.close();
    await daemon.close();
  }
}, 30000);

test("schedule.changed push events fire on mutations and reach only subscribed sessions", async () => {
  const daemon = await createTestPaseoDaemon({ agentClients: createTestAgentClients() });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const writer = new DaemonClient({ url, appVersion: "0.8.0" });
  const subscriber = new DaemonClient({ url, appVersion: "0.8.0" });
  const bystander = new DaemonClient({ url, appVersion: "0.8.0" });
  try {
    await writer.connect();
    await subscriber.connect();
    await bystander.connect();

    const bystanderEvents: unknown[] = [];
    bystander.on("schedule.changed", (event) => bystanderEvents.push(event));

    const received: Array<{ scheduleId: string; kind: "upsert" | "delete" }> = [];
    const observation = subscriber.observeEvents(["schedule.changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "schedule.changed") {
          received.push({
            scheduleId: message.payload.scheduleId,
            kind: message.payload.kind,
          });
        }
      },
    });
    await observation.ready;

    const created = await writer.scheduleCreate({
      prompt: "Check status",
      cadence: { type: "cron", expression: "0 * * * *" },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: daemon.paseoHome,
        },
      },
    });
    const scheduleId = created.schedule!.id;
    await writer.schedulePause({ id: scheduleId });
    await writer.scheduleDelete({ id: scheduleId });

    await expect
      .poll(() => received, { timeout: 5000 })
      .toEqual([
        { scheduleId, kind: "upsert" },
        { scheduleId, kind: "upsert" },
        { scheduleId, kind: "delete" },
      ]);
    expect(bystanderEvents).toEqual([]);
    await observation.release();
  } finally {
    await writer.close();
    await subscriber.close();
    await bystander.close();
    await daemon.close();
  }
}, 30000);

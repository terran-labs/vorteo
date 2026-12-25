import type {
  GraphPracticeIssue,
  GraphPracticeProject,
  GraphPracticeReport,
} from "@getpaseo/protocol/graph-practice";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import type { SavedGraph } from "../model/engine";
import { FACTORY_ONE_ISSUE } from "../model/starters";
import { useFlowProblems, useFlowVersions, useNewestFlow } from "../use-flows";
import { FlowPracticeSection } from "./practice-section";

const host = vi.hoisted(() => ({
  getGraphPractice: vi.fn(),
  setGraphPractice: vi.fn(),
  getGraph: vi.fn(),
  listGraphs: vi.fn(),
  checkGraph: vi.fn(),
  observeEvents: vi.fn(),
}));
const confirmDialog = vi.hoisted(() => vi.fn<(question: unknown) => Promise<boolean>>());

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getClient: () => host }),
  useHostRuntimeIsConnected: () => true,
  useHosts: () => [],
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog }));

const FLOW: SavedGraph = { ...FACTORY_ONE_ISSUE, id: "mine", version: 2, name: "Mine" };

const OFF: GraphPracticeProject = { projectId: "p1", repository: "acme/shop", state: "off" };
const REPORT: GraphPracticeReport = {
  matchedInARow: 7,
  matchesNeeded: 20,
  paths: [
    { path: "check failed", issues: 3 },
    { path: "sent back", issues: 0 },
  ],
  issues: [],
};
const ON: GraphPracticeProject = {
  ...OFF,
  state: "practice",
  graph: { graphId: "mine", version: 2 },
  since: "2026-12-20T10:00:00.000Z",
  report: REPORT,
};
const OTHER: GraphPracticeProject = {
  ...OFF,
  state: "practice",
  graph: { graphId: "theirs", version: 4 },
};

function issue(runId: string, more: Partial<GraphPracticeIssue>): GraphPracticeIssue {
  return {
    runId,
    issue: 41,
    graphVersion: 2,
    beganAt: "2026-12-24T10:00:00.000Z",
    result: "matched",
    ...more,
  };
}

/** What the Host says of its projects from now on. */
function hostHas(...projects: GraphPracticeProject[]) {
  host.getGraphPractice.mockResolvedValue({ projects, code: null, error: null });
}

let root: Root | undefined;
let container: HTMLDivElement;
/** Who follows what the Host tells of, by the name of the event. */
const followers = new Map<string, Set<(message: unknown) => void>>();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  for (const call of Object.values(host)) call.mockReset();
  confirmDialog.mockReset();
  host.getGraph.mockResolvedValue({ graph: FLOW, versions: [1, 2], code: null, error: null });
  host.checkGraph.mockResolvedValue({ problems: [], code: null, error: null });
  host.listGraphs.mockResolvedValue({
    graphs: [{ graphId: "theirs", name: "Theirs", version: 4, updatedAt: null }],
    error: null,
  });
  host.observeEvents.mockImplementation(([event]: string[]) => ({
    subscribe: ({ update }: { update: (message: unknown) => void }) => {
      const all = followers.get(event!) ?? new Set();
      followers.set(event!, all.add(update));
      return () => all.delete(update);
    },
    release: () => Promise.resolve(),
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  useSessionStore.setState({ sessions: {} });
  followers.clear();
});

const tell = (type: string, payload: unknown) =>
  act(() => followers.get(type)?.forEach((update) => update({ type, payload })));
const practiceChanged = () => tell("graph.practice.changed", { projectId: "p1" });

const section = (flow = FLOW, newest: number | null = flow.version, active = true) => (
  <FlowPracticeSection serverId="host" flow={flow} newest={newest} active={active} />
);

/** Opens a page, and gives what draws it anew with something else on it. */
function open(page = section(), features: Record<string, boolean> = { graphPractice: true }) {
  useSessionStore.setState({
    sessions: { host: { serverInfo: { features: { savedGraphs: true, ...features } } } },
  } as never);
  const queries = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const show = (what: typeof page) =>
    act(() => root!.render(<QueryClientProvider client={queries}>{what}</QueryClientProvider>));
  show(page);
  return show;
}

const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
const theSwitch = () => find("flow-practice-switch-p1")!;
const isOn = () => theSwitch().getAttribute("aria-checked") === "true";
const isDisabled = () => theSwitch().getAttribute("aria-disabled") === "true";

/** Lets what is on its way arrive, until the page shows what is expected. */
const until = (check: () => void) =>
  vi.waitFor(async () => {
    await act(() => Promise.resolve());
    check();
  });
const untilRead = () =>
  until(() => {
    expect(theSwitch()).not.toBeNull();
    expect(isDisabled()).toBe(false);
  });
const press = (element: Element | null) =>
  act(async () => (element as HTMLElement | null)?.click());

describe("practice mode on a flow's page", () => {
  it("is not there, and asks nothing, without the Host's word that this app may use it", () => {
    open(section(), {});
    expect(container.textContent).toBe("");
    expect(host.getGraphPractice).not.toHaveBeenCalled();
  });

  it("turns on with the newest saved version, and off again", async () => {
    hostHas(OFF);
    open();
    await untilRead();
    expect(isOn()).toBe(false);

    host.setGraphPractice.mockResolvedValueOnce({ project: ON, code: null, error: null });
    hostHas(ON);
    await press(theSwitch());
    await until(() => expect(isOn()).toBe(true));
    expect(confirmDialog).not.toHaveBeenCalled();
    expect(host.setGraphPractice).toHaveBeenLastCalledWith("p1", {
      mode: "practice",
      graphId: "mine",
      version: 2,
      expected: null,
    });

    await untilRead();
    host.setGraphPractice.mockResolvedValueOnce({ project: OFF, code: null, error: null });
    hostHas(OFF);
    await press(theSwitch());
    await until(() => expect(isOn()).toBe(false));
    expect(host.setGraphPractice).toHaveBeenLastCalledWith("p1", {
      mode: "off",
      graphId: "mine",
      expected: ON.graph,
    });
  });

  it("cannot be turned on for a flow the Host has no version of", async () => {
    hostHas(OFF);
    open(section(FLOW, null));
    await until(() => expect(find("flow-practice-save-first")).not.toBeNull());
    expect(isDisabled()).toBe(true);
  });

  it.each([
    ["another flow", OTHER, "flow-practice-switch-p1"],
    [
      "an earlier version",
      { ...ON, graph: { graphId: "mine", version: 1 } },
      "flow-practice-newer-p1",
    ],
  ])("replaces %s only after a yes", async (_, project, button) => {
    hostHas(project);
    open();
    await untilRead();
    // The other flow goes by its name, here and in the question.
    await until(() => expect(container.textContent).not.toContain("theirs"));

    confirmDialog.mockResolvedValueOnce(false);
    await press(find(button));
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(confirmDialog.mock.calls)).not.toContain("theirs");
    expect(host.setGraphPractice).not.toHaveBeenCalled();

    confirmDialog.mockResolvedValueOnce(true);
    host.setGraphPractice.mockResolvedValueOnce({ project: ON, code: null, error: null });
    await press(find(button));
    await until(() =>
      expect(host.setGraphPractice).toHaveBeenCalledWith("p1", {
        mode: "practice",
        graphId: "mine",
        version: 2,
        expected: project.graph,
      }),
    );
  });

  it.each<[string, (show: ReturnType<typeof open>) => unknown]>([
    [
      "another flow was chosen",
      () => {
        hostHas({ ...OTHER, graph: { graphId: "third", version: 1 } });
        practiceChanged();
        return until(() => expect(container.textContent).toContain("third"));
      },
    ],
    ["a newer version was saved", (show) => show(section(FLOW, 3))],
    ["the page went on to another flow", (show) => show(section({ ...FLOW, id: "next" }))],
  ])("does nothing on a yes when meanwhile %s", async (_, change) => {
    hostHas(OTHER);
    const show = open();
    await until(() => expect(container.textContent).toContain("Theirs"));
    let answer = (_yes: boolean) => undefined as void;
    confirmDialog.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await press(theSwitch());
    expect(isDisabled()).toBe(true);
    await change(show);
    await act(async () => answer(true));
    await untilRead();
    expect(host.setGraphPractice).not.toHaveBeenCalled();
  });

  it.each([
    ["left", [false]],
    ["left and opened again", [false, true]],
  ])("does nothing on a yes when meanwhile the page was %s", async (_, visits) => {
    hostHas({ ...ON, graph: { graphId: "mine", version: 1 } });
    const show = open();
    await untilRead();
    let answer = (_yes: boolean) => undefined as void;
    confirmDialog.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await press(find("flow-practice-newer-p1"));
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    for (const active of visits) show(section(FLOW, 2, active));
    await act(async () => answer(true));
    await untilRead();
    expect(host.setGraphPractice).not.toHaveBeenCalled();

    // Asked again on the open page, a yes counts.
    show(section());
    confirmDialog.mockResolvedValueOnce(true);
    host.setGraphPractice.mockResolvedValueOnce({ project: ON, code: null, error: null });
    await press(find("flow-practice-newer-p1"));
    await until(() => expect(host.setGraphPractice).toHaveBeenCalledTimes(1));
  });

  it("shows how the project stands when the Host found another choice than the page", async () => {
    hostHas(OFF);
    open();
    await untilRead();
    const changed = { code: "changed", error: "Changed meanwhile" };
    hostHas(OTHER);
    host.setGraphPractice.mockResolvedValueOnce({ project: OTHER, ...changed });
    await press(theSwitch());
    await until(() => expect(container.textContent).toContain("Theirs"));
    expect(isOn()).toBe(false);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    // The same request a second time: what was asked for is so already.
    hostHas(ON);
    confirmDialog.mockResolvedValueOnce(true);
    host.setGraphPractice.mockResolvedValueOnce({ project: ON, ...changed });
    await press(theSwitch());
    await until(() => expect(isOn()).toBe(true));
    await untilRead();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("takes a second press for the first, until that one is over", async () => {
    const twice = () =>
      act(async () => {
        for (let presses = 0; presses < 2; presses += 1) (theSwitch() as HTMLElement).click();
      });
    hostHas(OTHER);
    open();
    await untilRead();
    confirmDialog.mockResolvedValueOnce(false);
    await twice();
    expect(confirmDialog).toHaveBeenCalledTimes(1);

    hostHas(OFF);
    practiceChanged();
    await until(() => expect(container.textContent).not.toContain("Theirs"));
    host.setGraphPractice.mockRejectedValueOnce(new Error("Lost"));
    await twice();
    await until(() => expect(container.textContent).toContain("Lost"));
    expect(host.setGraphPractice).toHaveBeenCalledTimes(1);

    await untilRead();
    host.setGraphPractice.mockResolvedValueOnce({ project: ON, code: null, error: null });
    await press(theSwitch());
    expect(host.setGraphPractice).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["its board", BoardLike],
    ["its editor", EditorLike],
  ])("asks nothing more about a changed flow when it is on %s", async (_, Page) => {
    hostHas(OTHER);
    const readsOfOneChange = async (practice: boolean) => {
      open(<Page practice={practice} />);
      if (practice) await until(() => expect(container.textContent).toContain("Theirs"));
      await until(() => expect(followers.get("graph.changed")?.size).toBeGreaterThan(0));
      await settled();
      for (const call of [host.getGraph, host.checkGraph]) call.mockClear();
      tell("graph.changed", { graph: { graphId: "mine", version: 3 } });
      await until(() => expect(host.getGraph).toHaveBeenCalled());
      await settled();
      const reads = [host.getGraph.mock.calls.length, host.checkGraph.mock.calls.length];
      act(() => root?.unmount());
      container.remove();
      return reads;
    };
    const without = await readsOfOneChange(false);
    expect(await readsOfOneChange(true)).toEqual(without);
    expect(followers.get("graph.changed")?.size).toBe(0);
  });

  it.each(["owner_only", "refused", "failed"])(
    "says why a change was not made (%s)",
    async (code) => {
      hostHas(OFF);
      open();
      await untilRead();
      host.setGraphPractice.mockResolvedValueOnce({ project: null, code, error: "Not this one" });
      await press(theSwitch());
      await until(() => expect(container.textContent).toContain("Not this one"));
      expect(isOn()).toBe(false);
    },
  );

  it("hides what was read before from an app that is refused, and asks only once", async () => {
    hostHas(ON);
    open();
    await untilRead();
    host.getGraphPractice.mockClear();
    host.getGraphPractice.mockResolvedValue({ projects: [], code: "owner_only", error: "No" });
    practiceChanged();
    await until(() => expect(find("flow-practice-problem")?.textContent).toContain("No"));
    expect(theSwitch()).toBeNull();
    expect(host.getGraphPractice).toHaveBeenCalledTimes(1);
  });

  it("asks once for several changes the Host tells of together", async () => {
    hostHas(ON);
    open();
    await untilRead();
    await until(() => expect(filledDots()).toBe(7));
    host.getGraphPractice.mockClear();
    hostHas({ ...ON, report: { ...REPORT, matchedInARow: 8 } });
    for (let change = 0; change < 5; change += 1) practiceChanged();
    await until(() => expect(filledDots()).toBe(8));
    expect(host.getGraphPractice).toHaveBeenCalledTimes(1);
  });

  it("shows a report that cannot be read as such, and leaves the switch usable", async () => {
    const { report: _, ...unread } = ON;
    hostHas({ ...unread, reportError: "Line 3 is damaged" });
    open();
    await untilRead();
    expect(find("flow-practice-report-p1")?.textContent).toContain("Line 3 is damaged");
    expect(find("flow-practice-dots")).toBeNull();
    expect(isOn()).toBe(true);
  });

  it("leaves a project alone whose state it does not know", async () => {
    hostHas({ ...ON, state: "rehearsing" });
    open();
    await until(() => expect(theSwitch()).not.toBeNull());
    expect(isDisabled()).toBe(true);
  });

  it("shows each issue with what Factory did and what the flow wanted", async () => {
    const difference = { result: "different", did: "Merge", wanted: "Review", foundBy: "order" };
    const issues = [
      issue("different", { ...difference, on: "0123456789abcdef0123456789abcdef01234567" }),
      issue("not-compared", { result: "not-compared", reason: "It had begun", stepsNotSeen: 2 }),
      issue("unknown", { result: "rehearsed", did: "Merge" }),
    ];
    hostHas({ ...ON, report: { ...REPORT, issues } });
    open();
    const words = (runId: string) => find(`flow-practice-issue-${runId}`)?.textContent ?? "";
    await until(() => expect(words("different")).toContain("#41"));
    for (const word of ["Merge", "Review", "0123456"]) expect(words("different")).toContain(word);
    expect(words("not-compared")).toContain("It had begun");
    expect(words("unknown")).toContain("#41");
    expect(words("unknown")).not.toContain("Merge");
  });
});

/** Longer than a check of a flow waits for the next key. */
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 400)));

/** What the board's page reads about a flow, with and without the section. */
function BoardLike({ practice }: { practice: boolean }) {
  const { data } = useNewestFlow("host", FLOW.id, true);
  return practice && data ? section(FLOW, data.version) : null;
}

/** What the editor's page reads about a flow that is open. */
function EditorLike({ practice }: { practice: boolean }) {
  const versions = useFlowVersions("host", FLOW.id).data;
  useFlowProblems("host", FLOW);
  return practice && versions ? section(FLOW, versions.at(-1)) : null;
}

/** Dots of issues that matched. They alone have a fill. */
function filledDots(): number {
  const dots = [...(find("flow-practice-dots")?.children ?? [])];
  expect(dots).toHaveLength(20);
  return dots.filter((dot) => {
    const { backgroundColor } = getComputedStyle(dot);
    return backgroundColor !== "rgba(0, 0, 0, 0)";
  }).length;
}

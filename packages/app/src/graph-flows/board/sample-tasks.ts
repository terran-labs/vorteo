import { sampleFactory } from "@/screens/factory/overview-sample";
import { factoryTasks } from "./factory-tasks";
import type { FlowTask, FlowTaskList, TaskPlace, TaskReason } from "./tasks";

const said = (text: string): TaskReason => ({ kind: "said", text });

/** What the Sample Factory's own short list of stages does not say about an issue. */
const SAMPLE_DETAILS: Readonly<Record<string, Partial<FlowTask>>> = {
  "398": { at: { step: "Checks" } },
  "372": { reason: said("Checks failed three times. Say whether to try again or drop it.") },
  "365": { reason: said("How long should journal attachments be kept?") },
};

const sampleTask = (issue: number, title: string, at: TaskPlace, pull: number): FlowTask => ({
  key: String(issue),
  label: `#${issue}`,
  title,
  at,
  reason: null,
  machine: null,
  threads: [],
  pull: { number: pull, url: "", checks: "passing" },
  url: null,
  run: null,
});

/** Issues at places the Sample Factory has none, so every column of the board shows a card. */
const SAMPLE_EXTRAS: readonly FlowTask[] = [
  {
    ...sampleTask(380, "Keep the unsent message when switching threads", { step: "Accept" }, 400),
    threads: [{ role: "lead", agentId: "sample-lead-380", status: "running" }],
  },
  sampleTask(369, "Show which machine built a pull request", "finished", 392),
  sampleTask(361, "Open the changed file from a review comment", "finished", 388),
  sampleTask(356, "Group finished threads by day", "finished", 381),
];

/** The Sample Factory's issues on the board. Its addresses are made up, so none of them open. */
export function sampleTaskList(serverId: string, now: number): FlowTaskList {
  const { entry } = sampleFactory(serverId, now);
  const issues = factoryTasks({
    queue: { fetchedAt: "", error: null, issues: entry.issues ?? [] },
    status: null,
    view: null,
    repository: null,
    serverId,
  });
  const tasks = [...issues, ...SAMPLE_EXTRAS].map((task): FlowTask => {
    const pull = task.pull && Object.assign({}, task.pull, { url: "" });
    const threads = task.threads.map((thread) => Object.assign({}, thread, { serverId: null }));
    return Object.assign({}, task, SAMPLE_DETAILS[task.key], { pull, threads, url: null });
  });
  return {
    status: "ready",
    tasks,
    waitingKnown: true,
    moreFinished: false,
    message: null,
    updatedAt: null,
    retry: () => undefined,
  };
}

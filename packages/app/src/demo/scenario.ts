import type { QuestionInput } from "@getpaseo/protocol/agent-questions";
import { DEMO_STORIES } from "./catalog";
import { demoQuestionMediaId } from "./question-media";
import {
  AgentSnapshotPayloadSchema,
  AgentTimelineEntryPayloadSchema,
  ProjectPlacementPayloadSchema,
  WorkspaceDescriptorPayloadSchema,
  WorkspaceProjectDescriptorPayloadSchema,
} from "@getpaseo/protocol/validation/client";

export const DEMO_SERVER_ID = "vorteo-demo";
export const DEMO_TIMESTAMP = "2026-10-01T12:00:00.000Z";

const PROJECTS = [
  { id: "atlas", name: "Atlas", description: "A travel planner with accessible maps." },
  {
    id: "observatory",
    name: "Observatory",
    description: "A dashboard for a small telescope network.",
  },
  { id: "field-notes", name: "Field Notes", description: "An offline notebook for researchers." },
];

/** Three more projects, so the settings project list grows past its summary limit. */
const QUIET_PROJECTS = [
  { id: "harbor", name: "Harbor", workspace: "Dock schedule" },
  { id: "lexicon", name: "Lexicon", workspace: "Glossary import" },
  { id: "relay-board", name: "Relay Board", workspace: "Status page" },
];

/** Fresh, deterministic data for every demo session. No paths identify real files. */
/** Representative progress: alternate stories show check-based and estimated progress. */
function demoTaskProgress(status: string, storyIndex: number) {
  if (status !== "in_progress" && status !== "blocked") return {};
  if (storyIndex % 2 === 0) {
    return {
      progress: 65,
      checks: [
        { text: "Behavior covered by tests", done: true },
        { text: "Reviewed on desktop and mobile", done: true },
        { text: "Owner approved the result", done: false },
      ],
    };
  }
  return { progress: status === "blocked" ? 40 : 50 };
}

/**
 * Sample owner questions on two threads in different projects, so the sidebar's Open questions
 * card has something to show. Questions carry a recommended answer rather than fixed options;
 * the alternative is named in `why`. Authored examples, never asked by a real agent.
 */
interface DemoQuestion {
  question: string;
  why: string;
  answer: string;
  blocks: number[];
  input?: QuestionInput;
  recommended?: string[];
}

function sketch(name: string, caption: string) {
  return [{ id: demoQuestionMediaId(name), caption, mimeType: "image/svg+xml" }];
}

const DEMO_QUESTIONS: Record<number, DemoQuestion[]> = {
  1: [
    {
      question: "Should previews reuse the existing HTTPS reservation?",
      why: "Sample question. Reuse keeps the current preview address; New one reserves a second address for this release.",
      answer: "Reuse",
      blocks: [4],
    },
    {
      question: "Which navigation layouts should the release notes show?",
      why: "Sample question with pictures. Each layout was sketched at the size it ships at, so the phone layouts are taller than the desktop ones. Pick every layout worth a screenshot in the notes.",
      answer: "Side navigation and Bottom tabs",
      blocks: [],
      recommended: ["side", "bottom"],
      input: {
        kind: "multi",
        min: 1,
        options: [
          {
            id: "side",
            label: "Side navigation",
            description: "Full labels beside the page; the desktop default.",
            media: sketch("side", "Side navigation, desktop"),
          },
          {
            id: "top",
            label: "Top bar",
            description: "One row of sections above the page.",
            media: sketch("top", "Top bar, desktop"),
          },
          {
            id: "bottom",
            label: "Bottom tabs",
            description: "Thumb reach on phones.",
            media: [
              ...sketch("bottom", "Bottom tabs, phone"),
              ...sketch("compact", "Top bar, phone"),
            ],
          },
          {
            id: "rail",
            label: "Icon rail",
            description: "Icons only, for narrow windows.",
            media: sketch("rail", "Icon rail, tablet"),
          },
          { id: "none", label: "None is enough to show", description: "Leave pictures out." },
        ],
      },
    },
    {
      question: "Which layout becomes the default?",
      why: "Sample question with pictures. One answer; the others stay available in Settings.",
      answer: "Side navigation",
      blocks: [],
      recommended: ["side"],
      input: {
        kind: "choice",
        options: [
          { id: "side", label: "Side navigation", media: sketch("side", "Side navigation") },
          { id: "top", label: "Top bar", media: sketch("top", "Top bar") },
          { id: "plain", label: "No navigation", media: sketch("plain", "Content only") },
        ],
      },
    },
    {
      question: "When should the migration run?",
      why: "Sample question. The migration takes about ten minutes and pauses previews while it runs.",
      answer: "Tonight",
      blocks: [],
      recommended: ["tonight"],
      input: {
        kind: "choice",
        options: [
          { id: "tonight", label: "Tonight", description: "Runs after the last preview closes." },
          { id: "weekend", label: "This weekend", description: "Waits for the quiet window." },
          { id: "change", label: "Change", description: "Say when instead.", needsNote: true },
        ],
      },
    },
  ],
  2: [
    {
      question: "Pin archived threads to the bottom?",
      why: "Sample question. Yes keeps archived workspaces out of the way; No keeps them in activity order.",
      answer: "Yes",
      blocks: [],
    },
    {
      question: "Mark sensor readings older than an hour as stale?",
      why: "Sample question. A stale reading stays on the chart, drawn lighter.",
      answer: "Yes",
      blocks: [],
      recommended: ["yes"],
      input: { kind: "confirm" },
    },
    {
      question: "What should the stale-data notice say?",
      why: [
        "Sample question with a longer explanation, to show how a paragraph reads in a wide view.",
        "",
        "- The notice appears above the chart when the newest reading is more than an hour old.",
        "- It names the sensor and the time of its last reading.",
        "- It must not suggest the sensor is broken: most gaps are a lost connection.",
        "",
        "Edit the recommended wording or accept it as written.",
      ].join("\n"),
      answer:
        "No new readings from this sensor since {time}. The chart shows the last values it sent.",
      blocks: [],
      input: { kind: "text", multiline: true },
    },
  ],
};

function demoQuestions(agentIndex: number) {
  return (DEMO_QUESTIONS[agentIndex] ?? []).map((entry, questionIndex) => ({
    id: `00000000-0000-4000-9000-${String(agentIndex * 100 + questionIndex).padStart(12, "0")}`,
    question: entry.question,
    why: entry.why,
    recommendedDefault: entry.answer,
    input: entry.input,
    recommendedOptionIds: entry.recommended,
    blocks: entry.blocks.length
      ? entry.blocks.map((task) => `demo-task-${agentIndex}-${task}`)
      : undefined,
    askedAt: DEMO_TIMESTAMP,
    askedBy: `demo-agent-${agentIndex}`,
    status: "open" as const,
  }));
}

export function createDemoScenario() {
  const projects = PROJECTS.map((project) =>
    WorkspaceProjectDescriptorPayloadSchema.parse({
      projectId: `demo-project-${project.id}`,
      projectKey: `demo-project-${project.id}`,
      projectDisplayName: project.name,
      projectRootPath: `/demo/${project.id}`,
      projectKind: "git",
    }),
  );
  const workspaces = projects.flatMap((project, projectIndex) =>
    [0, 1].map((index) => {
      const story = DEMO_STORIES[projectIndex * 2 + index];
      const title = story.workspace;
      const cwd = `${project.projectRootPath}/${index === 0 ? "design" : "release"}`;
      const branch =
        index === 0
          ? `feature/${["accessible-navigation", "stale-telemetry", "offline-drafts"][projectIndex]}`
          : "release/next";
      const placement = ProjectPlacementPayloadSchema.parse({
        projectKey: project.projectKey,
        projectName: project.projectDisplayName,
        workspaceName: title,
        checkout: {
          cwd,
          isGit: true,
          currentBranch: branch,
          remoteUrl: null,
          isPaseoOwnedWorktree: false,
        },
      });
      return WorkspaceDescriptorPayloadSchema.parse({
        id: `demo-workspace-${projectIndex}-${index}`,
        projectId: project.projectId,
        projectDisplayName: project.projectDisplayName,
        projectRootPath: project.projectRootPath,
        workspaceDirectory: cwd,
        projectKind: "git",
        workspaceKind: "local_checkout",
        name: title,
        title,
        status: story.tasks.every((task) => task[1] === "completed") ? "done" : "attention",
        activityAt: DEMO_TIMESTAMP,
        diffStat: index === 0 ? { additions: 1, deletions: 1 } : { additions: 0, deletions: 0 },
        project: placement,
        gitRuntime: {
          currentBranch: branch,
          isDirty: index === 0,
          aheadBehind: { ahead: 2, behind: 0 },
        },
      });
    }),
  );
  const primaryAgents = workspaces.map((workspace, index) =>
    AgentSnapshotPayloadSchema.parse({
      id: `demo-agent-${index}`,
      provider: "demo",
      cwd: workspace.workspaceDirectory,
      workspaceId: workspace.id,
      model: "simulated",
      createdAt: DEMO_TIMESTAMP,
      updatedAt: DEMO_TIMESTAMP,
      lastUserMessageAt: DEMO_TIMESTAMP,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: DEMO_STORIES[index].title,
      requiresAttention: DEMO_STORIES[index].tasks.some((task) => task[1] === "review"),
      attentionReason: index % 2 === 0 ? "finished" : null,
      tasks: DEMO_STORIES[index].tasks.map(([text, status], taskIndex) => ({
        id: `demo-task-${index}-${taskIndex + 1}`,
        text,
        status,
        completed: status === "completed",
        source: "vorteo",
        description:
          status === "blocked"
            ? "A prerequisite remains open in this simulated project."
            : undefined,
        ...demoTaskProgress(status, index),
      })),
      questions: demoQuestions(index),
      journal: [
        {
          id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          sequence: 1,
          timestamp: DEMO_TIMESTAMP,
          text: DEMO_STORIES[index].journal,
        },
      ],
    }),
  );
  // Two simulated workers under the first thread, so the workspace shows subagent tiles.
  const subagents = ["Audit keyboard focus order", "Check phone touch targets"].map(
    (title, index) =>
      AgentSnapshotPayloadSchema.parse({
        ...primaryAgents[0],
        id: `demo-subagent-${index}`,
        title,
        status: index === 0 ? "running" : "idle",
        labels: { "paseo.parent-agent-id": primaryAgents[0].id },
        tasks: [],
      }),
  );
  const agents = [...primaryAgents, ...subagents];
  const timelines = new Map([
    ...primaryAgents.map((agent, index) => {
      const story = DEMO_STORIES[index];
      const messages = [
        { type: "user_message", text: story.request },
        {
          type: "assistant_message",
          text: `${story.summary}\n\n### Changes ready for review\n\n${story.points.map((point) => `- ${point}`).join("\n")}\n\n\`\`\`\n${story.code}\n\`\`\`\n\nThese projects, tasks and conversations are simulated. Open **Files** and **Changes** to inspect the sample workspace.`,
        },
        { type: "user_message", text: "Show me what remains." },
        {
          type: "assistant_message",
          text: `${story.next} You can explore themes, resize panels and inspect sample data without connecting an account.`,
        },
      ];
      const entries = messages.map((item, ordinal) =>
        AgentTimelineEntryPayloadSchema.parse({
          provider: "demo",
          item,
          timestamp: DEMO_TIMESTAMP,
          seqStart: ordinal + 1,
          seqEnd: ordinal + 1,
          sourceSeqRanges: [{ startSeq: ordinal + 1, endSeq: ordinal + 1 }],
          collapsed: [],
        }),
      );
      return [agent.id, entries] as const;
    }),
    ...subagents.map((agent) => {
      const entries = [
        AgentTimelineEntryPayloadSchema.parse({
          provider: "demo",
          item: { type: "user_message", text: agent.title },
          timestamp: DEMO_TIMESTAMP,
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
          collapsed: [],
        }),
      ];
      return [agent.id, entries] as const;
    }),
  ]);
  // Quieter projects with one finished workspace each, so the settings project list passes its
  // summary limit without empty placeholders in the sidebar.
  const quietProjects = QUIET_PROJECTS.map((project) =>
    WorkspaceProjectDescriptorPayloadSchema.parse({
      projectId: `demo-project-${project.id}`,
      projectKey: `demo-project-${project.id}`,
      projectDisplayName: project.name,
      projectRootPath: `/demo/${project.id}`,
      projectKind: "git",
    }),
  );
  const quietWorkspaces = quietProjects.map((project, index) => {
    const title = QUIET_PROJECTS[index].workspace;
    const cwd = `${project.projectRootPath}/main`;
    return WorkspaceDescriptorPayloadSchema.parse({
      id: `demo-workspace-quiet-${index}`,
      projectId: project.projectId,
      projectDisplayName: project.projectDisplayName,
      projectRootPath: project.projectRootPath,
      workspaceDirectory: cwd,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: title,
      title,
      status: "done",
      activityAt: DEMO_TIMESTAMP,
      diffStat: { additions: 0, deletions: 0 },
      project: ProjectPlacementPayloadSchema.parse({
        projectKey: project.projectKey,
        projectName: project.projectDisplayName,
        workspaceName: title,
        checkout: {
          cwd,
          isGit: true,
          currentBranch: "main",
          remoteUrl: null,
          isPaseoOwnedWorktree: false,
        },
      }),
      gitRuntime: { currentBranch: "main", isDirty: false, aheadBehind: { ahead: 0, behind: 0 } },
    });
  });
  return {
    projects: [...projects, ...quietProjects],
    workspaces: [...workspaces, ...quietWorkspaces],
    agents,
    timelines,
  };
}

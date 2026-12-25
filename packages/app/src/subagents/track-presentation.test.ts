import { beforeAll, describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { getStatusBucketLabel } from "@/hooks/sidebar-status-view-model";
import type { PaseoSubagentRow, ProviderSubagentRow, SubagentRow } from "./select";
import {
  buildSubagentHeaderSummary,
  buildSubagentPillPresentation,
  buildSubagentRowDetails,
  buildSubagentRowPresentationData,
  foldsFinishedSubagents,
  groupSubagentRows,
  pageSubagentRows,
  resolveRowLabel,
  retainSubagentEnteredAt,
  showsSubagentsGroup,
  subagentRowState,
} from "./track-presentation";
import { fitTriageStrip, selectVisibleTriagePills } from "@/agent-stream/card-triage-strip";
import { managedWorkerBucket, subagentRowGroup } from "./row-group";
// From the controller's module, where Clear finished has always taken its rule from.
import { isClearableSubagent } from "./archive-finished";

function row(
  overrides: Partial<PaseoSubagentRow> & Pick<PaseoSubagentRow, "id">,
): PaseoSubagentRow {
  return {
    kind: "paseo",
    address: overrides.address ?? { serverId: "server-1", agentId: overrides.id },
    id: overrides.id,
    provider: overrides.provider ?? "codex",
    title: overrides.title ?? `Agent ${overrides.id}`,
    description: null,
    subtitle: overrides.subtitle ?? null,
    usage: overrides.usage ?? null,
    status: overrides.status ?? "idle",
    turn:
      overrides.turn ??
      (overrides.status === "running"
        ? { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null }
        : { phase: "idle", cancellationRequestId: null }),
    requiresAttention: overrides.requiresAttention ?? false,
    pendingPermissionCount: overrides.pendingPermissionCount,
    openQuestionCount: overrides.openQuestionCount,
    recordedWait: overrides.recordedWait,
    taskState: overrides.taskState,
    waitReason: overrides.waitReason,
    unfinishedBelow: overrides.unfinishedBelow,
    hasRunningBelow: overrides.hasRunningBelow,
    lastError: overrides.lastError ?? null,
    createdAt: overrides.createdAt ?? new Date("2026-04-20T00:00:00.000Z"),
    lastActivityAt: overrides.lastActivityAt ?? null,
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
  };
}

describe("buildSubagentPillPresentation", () => {
  // The real instance, so a label that names a key nobody added renders as that key and fails.
  beforeAll(async () => {
    if (!i18n.isInitialized) {
      await i18n.init();
    }
    await i18n.changeLanguage("en");
  });

  const pill = (rows: SubagentRow[]) => buildSubagentPillPresentation(i18n.t, rows);

  it("counts the children that are working, not the fan-out", () => {
    expect(pill([row({ id: "a" }), row({ id: "b", status: "running" })])).toEqual({
      segments: [{ bucket: "running", text: "1 working" }],
      accessibilityLabel: "1 working",
    });
  });

  it("counts every child in the state it reports", () => {
    expect(
      pill([
        row({ id: "a", status: "running" }),
        row({ id: "b", status: "running" }),
        row({ id: "c" }),
      ]),
    ).toEqual({
      segments: [{ bucket: "running", text: "2 working" }],
      accessibilityLabel: "2 working",
    });
  });

  it("keeps a working child visible behind a failed one instead of collapsing to the worst", () => {
    expect(
      pill([
        row({ id: "a", status: "running" }),
        row({ id: "b", status: "error", requiresAttention: true }),
        row({ id: "c", status: "error" }),
      ]),
    ).toEqual({
      segments: [
        { bucket: "failed", text: "2 failed" },
        { bucket: "running", text: "1 working" },
      ],
      accessibilityLabel: "2 failed, 1 working",
    });
  });

  it("reports a child stopped on a permission prompt as needing input, not as working", () => {
    const waiting = row({ id: "b", status: "running", pendingPermissionCount: 1 });
    const { segments } = pill([row({ id: "a", status: "running" }), waiting]);
    expect(segments.map((segment) => segment.bucket)).toEqual(["needs_input", "running"]);
    expect(buildSubagentRowPresentationData(waiting).statusBucket).toBe("needs_input");
    expect(subagentRowState(waiting)).toBe("needs_input");
    expect(buildSubagentRowDetails(i18n.t, waiting)).toEqual([
      getStatusBucketLabel("needs_input", i18n.t),
    ]);
  });

  it("names what it opens once every child is done", () => {
    expect(pill([row({ id: "a" }), row({ id: "b" })])).toEqual({
      segments: [{ bucket: null, text: "2 threads" }],
      accessibilityLabel: "2 threads",
    });
  });

  it("keeps the singular for a lone child", () => {
    expect(pill([row({ id: "a" })])).toEqual({
      segments: [{ bucket: null, text: "1 thread" }],
      accessibilityLabel: "1 thread",
    });
  });

  it("has nothing to mark without rows", () => {
    expect(pill([])).toEqual({
      segments: [{ bucket: null, text: "0 threads" }],
      accessibilityLabel: "0 threads",
    });
  });
});

describe("Clear finished counts the finished group", () => {
  const native = (id: string, status: ProviderSubagentRow["status"]): ProviderSubagentRow => ({
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "claude",
    title: "general-purpose",
    description: id,
    subtitle: null,
    status,
    requiresAttention: status === "failed",
    createdAt: new Date("2026-04-20T00:00:00.000Z"),
  });

  it("clears exactly the rows the fold counts, released workers included and failures left", () => {
    const rows: SubagentRow[] = [
      row({ id: "idle" }),
      // The daemon releases an idle worker's session after 30 minutes. It is still finished.
      row({ id: "released", status: "closed" }),
      row({ id: "released-after-failure", status: "closed", lastError: "Turn failed" }),
      row({ id: "error", status: "error" }),
      row({ id: "running", status: "running" }),
      row({ id: "initializing", status: "initializing" }),
      row({ id: "asking", status: "closed", pendingPermissionCount: 1 }),
      native("native-running", "running"),
      native("native-failed", "failed"),
      native("native-completed", "completed"),
    ];
    const groups = groupSubagentRows(rows);
    const ids = (items: SubagentRow[]) => items.map((item) => item.id);

    expect(ids(groups.finished)).toEqual(["idle", "released", "native-completed"]);
    // The badge, the fold, the button and the confirmation all read this one group.
    expect(ids(rows.filter(isClearableSubagent))).toEqual(ids(groups.finished));
  });
});

describe("showsSubagentsGroup", () => {
  it("keeps the managed card for the last Clear's result after its workers left", () => {
    const empty = { rowCount: 0, clearing: false };
    expect(showsSubagentsGroup({ kind: "paseo", ...empty, hasResult: true })).toBe(true);
    expect(showsSubagentsGroup({ kind: "paseo", ...empty, hasResult: false })).toBe(false);
    expect(showsSubagentsGroup({ kind: "provider", ...empty, hasResult: true })).toBe(false);
  });
});

describe("groupSubagentRows", () => {
  const ids = (rows: SubagentRow[]) => rows.map((item) => item.id);
  const provider = (id: string, status: ProviderSubagentRow["status"]): ProviderSubagentRow => ({
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "claude",
    title: "general-purpose",
    description: id,
    subtitle: null,
    status,
    requiresAttention: status === "failed",
    createdAt: new Date("2026-04-20T00:00:00.000Z"),
  });

  it("opens the finished group when 24 live workers fill the page", () => {
    const live = Array.from({ length: 24 }, (_, index) =>
      row({ id: `live-${index}`, status: "running" }),
    );
    const done = ["d1", "d2", "d3", "d4"].map((id) => row({ id }));
    const groups = groupSubagentRows([...done, ...live]);

    const closed = pageSubagentRows(groups, 24, false);
    expect(closed.live).toEqual(live);
    expect(closed.showFold).toBe(true);
    expect(closed.finished).toEqual([]);
    expect(closed.remaining).toBe(0);

    const open = pageSubagentRows(groups, 24, true);
    expect(open.live).toEqual(live);
    expect(open.finished).toEqual(done);
    expect(open.remaining).toBe(0);
  });

  it("orders rows by what the reader would do, and folds finished ones only behind live work", () => {
    const done = ["d1", "d2", "d3"].map((id) => row({ id }));
    const groups = groupSubagentRows([
      ...done,
      row({ id: "working", status: "running" }),
      row({ id: "starting", status: "initializing" }),
      // Stopped on a permission prompt: its turn is still open, but it is waiting on the reader.
      row({ id: "asking", status: "running", pendingPermissionCount: 1 }),
      row({ id: "failed", status: "error" }),
      row({
        id: "open",
        status: "idle",
        turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
      }),
      provider("native-failed", "failed"),
      provider("native-canceled", "canceled"),
    ]);

    expect(ids(groups.needsYou)).toEqual(["asking", "failed", "native-failed"]);
    // Running rows ("working", "open") rank ahead of initializing rows ("starting") under card order.
    expect(ids(groups.working)).toEqual(["working", "open", "starting"]);
    // The heading's count and the fold's label both read this list, so a failed row, which has
    // stopped but still asks for the reader, is never called finished. A canceled one is.
    expect(ids(groups.finished)).toEqual(["d1", "d2", "d3", "native-canceled"]);
    expect(
      [...groups.needsYou, ...groups.working, ...groups.finished].filter(isClearableSubagent),
    ).toEqual(groups.finished);
    expect(foldsFinishedSubagents(groups)).toBe(true);
    // A few finished rows take no more room than the fold, and a finished fan-out has nothing
    // left to fold behind.
    expect(foldsFinishedSubagents({ ...groups, finished: done })).toBe(false);
    expect(foldsFinishedSubagents(groupSubagentRows([...done, ...done]))).toBe(false);
  });

  it("puts a request before a failure, then the newest first by when each row entered its state", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 3, 20, 9, minute));
    const open = (minute: number) => ({
      phase: "open" as const,
      turnId: null,
      startedAt: at(minute),
      cancellationRequestId: null,
    });
    const groups = groupSubagentRows([
      row({ id: "failed-earlier", status: "error", lastActivityAt: at(1) }),
      row({
        id: "asking",
        status: "running",
        pendingPermissionCount: 1,
        turn: open(0),
        lastActivityAt: at(2),
      }),
      row({ id: "failed-later", status: "error", lastActivityAt: at(9) }),
      // A working row is ordered by when its turn began, which holds still while it works.
      row({ id: "working-earlier", status: "running", turn: open(3), lastActivityAt: at(12) }),
      row({ id: "working-later", status: "running", turn: open(8), lastActivityAt: at(10) }),
      // A working provider row reports progress often, so it is placed by when it began.
      { ...provider("native-working", "running"), createdAt: at(6), updatedAt: at(11) },
      row({ id: "done-earlier", lastActivityAt: at(4) }),
      row({ id: "done-later", lastActivityAt: at(7) }),
      { ...provider("native-done", "completed"), updatedAt: at(5) },
    ]);

    expect(ids(groups.needsYou)).toEqual(["asking", "failed-earlier", "failed-later"]);
    expect(ids(groups.working)).toEqual(["working-later", "native-working", "working-earlier"]);
    // The fold names the first finished row, so it is the one that finished last.
    expect(ids(groups.finished)).toEqual(["done-later", "native-done", "done-earlier"]);
  });

  it("keeps a row in place when it changes without changing state", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 3, 20, 9, minute));
    const first = [
      row({ id: "a", lastActivityAt: at(1) }),
      row({ id: "b", lastActivityAt: at(2) }),
    ];
    const seen = retainSubagentEnteredAt(new Map(), first);
    // A rename moves the worker's last activity, but it is still finished.
    const renamed = [row({ id: "a", title: "Renamed", lastActivityAt: at(5) }), first[1]];
    const kept = retainSubagentEnteredAt(seen, renamed);
    expect(ids(groupSubagentRows(renamed, kept).finished)).toEqual(["b", "a"]);
    // Working again is a new state, and finishing after it takes the new time.
    const working = [row({ id: "a", status: "running", lastActivityAt: at(6) }), first[1]];
    const finishedAgain = [row({ id: "a", lastActivityAt: at(7) }), first[1]];
    const latest = retainSubagentEnteredAt(retainSubagentEnteredAt(kept, working), finishedAgain);
    expect(ids(groupSubagentRows(finishedAgain, latest).finished)).toEqual(["a", "b"]);
    // Starting and finished both read as done, but finishing moves the row to another section.
    const starting = [
      ...finishedAgain,
      row({ id: "c", status: "initializing", lastActivityAt: at(3) }),
    ];
    const finishedC = [...finishedAgain, row({ id: "c", lastActivityAt: at(8) })];
    const afterStart = retainSubagentEnteredAt(
      retainSubagentEnteredAt(latest, starting),
      finishedC,
    );
    expect(ids(groupSubagentRows(finishedC, afterStart).finished)).toEqual(["c", "a", "b"]);
    // A worker that its parent ran again unseen (its thread was hidden) is placed by its new run:
    // its token counts moved, though no message was typed to it.
    const ranAgain = [
      row({ id: "b", lastActivityAt: at(20), usage: { inputTokens: 1200, outputTokens: 300 } }),
      ...finishedC.filter((item) => item.id !== "b"),
    ];
    const afterRun = retainSubagentEnteredAt(afterStart, ranAgain);
    expect(ids(groupSubagentRows(ranAgain, afterRun).finished)).toEqual(["b", "c", "a"]);
  });
});

describe("resolveRowLabel", () => {
  it("returns null when title is not a string", () => {
    expect(resolveRowLabel(null as unknown as SubagentRow["title"])).toBe(null);
  });

  it("returns null for whitespace-only titles", () => {
    expect(resolveRowLabel("   ")).toBe(null);
  });

  it("returns null for the placeholder 'new agent' regardless of case", () => {
    expect(resolveRowLabel("new agent")).toBe(null);
    expect(resolveRowLabel("New Agent")).toBe(null);
    expect(resolveRowLabel("  NEW AGENT  ")).toBe(null);
  });

  it("returns the trimmed title for real names", () => {
    expect(resolveRowLabel("  Build the thing  ")).toBe("Build the thing");
  });
});

describe("buildSubagentRowPresentationData", () => {
  it("namespaces the key with a subagent prefix", () => {
    expect(buildSubagentRowPresentationData(row({ id: "child-a" })).key).toBe(
      "paseo_subagent_child-a",
    );
  });

  it("marks the row ready when the title resolves to a real label", () => {
    const presentation = buildSubagentRowPresentationData(row({ id: "a", title: "Build it" }));
    expect(presentation.titleState).toBe("ready");
    expect(presentation.label).toBe("Build it");
  });

  it("marks the row loading and blanks the label for the placeholder title", () => {
    const presentation = buildSubagentRowPresentationData(row({ id: "a", title: "new agent" }));
    expect(presentation.titleState).toBe("loading");
    expect(presentation.label).toBe("");
  });

  it("maps a running row to the running status bucket so callers render the synced loader", () => {
    expect(buildSubagentRowPresentationData(row({ id: "a", status: "running" })).statusBucket).toBe(
      "running",
    );
  });

  it("maps an idle row to the done status bucket so callers render the static provider icon", () => {
    expect(buildSubagentRowPresentationData(row({ id: "a", status: "idle" })).statusBucket).toBe(
      "done",
    );
  });

  it("ignores requiresAttention on the source row when computing the bucket", () => {
    expect(
      buildSubagentRowPresentationData(row({ id: "a", status: "idle", requiresAttention: true }))
        .statusBucket,
    ).toBe("done");
  });
});

describe("buildSubagentRowPresentationData for provider rows", () => {
  function providerRow(overrides: Partial<ProviderSubagentRow> = {}): ProviderSubagentRow {
    return {
      kind: "provider",
      id: overrides.id ?? "toolu_1",
      parentAgentId: "parent",
      provider: "claude",
      title: "title" in overrides ? (overrides.title ?? null) : "general-purpose",
      description: overrides.description ?? null,
      subtitle: overrides.subtitle ?? null,
      status: overrides.status ?? "running",
      requiresAttention: false,
      createdAt: overrides.createdAt ?? new Date("2026-07-26T00:00:00.000Z"),
    };
  }

  it.each([
    ["Review prompt preservation", "review_prompt_preservation"],
    ["Review / Prompt preservation", "review/prompt_preservation"],
  ])("uses readable title %s once instead of native task path %s", (title, description) => {
    const presentation = buildSubagentRowPresentationData(
      providerRow({
        provider: "codex",
        title,
        description,
      }),
    );
    expect(presentation.label).toBe(title);
    expect(presentation.subtitle).toBe("");
  });

  it("names the row after the task and demotes the subagent type", () => {
    const presentation = buildSubagentRowPresentationData(
      providerRow({ title: "general-purpose", description: "Reply with banana" }),
    );
    expect(presentation.label).toBe("Reply with banana");
    expect(presentation.subtitle).toBe("general-purpose");
  });

  it("tells two siblings of the same type apart", () => {
    const left = buildSubagentRowPresentationData(
      providerRow({ id: "a", description: "Summarize the docs" }),
    );
    const right = buildSubagentRowPresentationData(
      providerRow({ id: "b", description: "Reply with banana" }),
    );
    expect(left.label).not.toBe(right.label);
  });

  it("keeps type-as-label and an empty subtitle when a provider reports no task", () => {
    const presentation = buildSubagentRowPresentationData(
      providerRow({ title: "Provider child", description: null }),
    );
    expect(presentation.label).toBe("Provider child");
    expect(presentation.subtitle).toBe("");
  });

  it("stays in the loading state when neither field is known", () => {
    const presentation = buildSubagentRowPresentationData(
      providerRow({ title: null, description: null }),
    );
    expect(presentation.titleState).toBe("loading");
  });

  it("leaves managed subagent rows with no subtitle", () => {
    expect(buildSubagentRowPresentationData(row({ id: "a", title: "Managed" })).subtitle).toBe("");
  });
});

describe("provider-owned row subtitles", () => {
  function providerRow(overrides: Partial<ProviderSubagentRow> = {}): ProviderSubagentRow {
    return {
      kind: "provider",
      id: "toolu_1",
      parentAgentId: "parent",
      provider: "claude",
      title: "general-purpose",
      description: "Reply with banana",
      subtitle: null,
      status: "running",
      requiresAttention: false,
      createdAt: new Date("2026-07-26T00:00:00.000Z"),
      ...overrides,
    };
  }

  it("displays provider context without interpreting it", () => {
    expect(
      buildSubagentRowPresentationData(
        providerRow({ subtitle: "general-purpose · Opus 5 · High · 16.5k tokens" }),
      ).subtitle,
    ).toBe("general-purpose · Opus 5 · High · 16.5k tokens");
  });

  it("falls back to the type when an older provider sends no subtitle", () => {
    expect(buildSubagentRowPresentationData(providerRow()).subtitle).toBe("general-purpose");
  });

  it("does not duplicate the type when it is already the primary label", () => {
    expect(
      buildSubagentRowPresentationData(
        providerRow({ description: null, subtitle: null, title: "general-purpose" }),
      ).subtitle,
    ).toBe("");
  });
});

describe("buildSubagentRowDetails", () => {
  beforeAll(async () => {
    if (!i18n.isInitialized) {
      await i18n.init();
    }
    await i18n.changeLanguage("en");
  });

  it("moves state, profile, model and usage from the row into its tooltip lines", () => {
    expect(
      buildSubagentRowDetails(
        i18n.t,
        row({
          id: "a",
          status: "running",
          subtitle: "OPUS · claude-opus-5-5 · high",
          usage: {
            inputTokens: 120_400,
            cachedInputTokens: 80_000,
            outputTokens: 3_200,
            contextWindowUsedTokens: 45_000,
            contextWindowMaxTokens: 200_000,
            totalCostUsd: 1.234,
          },
        }),
      ),
    ).toEqual([
      "Working",
      "OPUS · claude-opus-5-5 · high",
      "Tokens 120k in · 80k cached · 3k out",
      "Context 45k / 200k",
      "$1.23",
    ]);
  });

  it("keeps a provider worker's type when its task names the row", () => {
    const provider: ProviderSubagentRow = {
      kind: "provider",
      id: "p",
      parentAgentId: "parent",
      provider: "claude",
      title: "general-purpose",
      description: "Audit install sub-agents",
      subtitle: "claude-sonnet-5-5",
      status: "completed",
      requiresAttention: false,
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
    };
    expect(buildSubagentRowDetails(i18n.t, provider)).toEqual([
      "Completed",
      "general-purpose",
      "claude-sonnet-5-5",
    ]);
  });

  it("uses the shared label and key state for the mark shown on a managed worker", () => {
    const starting = row({ id: "s", status: "initializing" });
    const startingBucket = buildSubagentRowPresentationData(starting).statusBucket;
    const idle = getStatusBucketLabel("done", i18n.t);
    const working = getStatusBucketLabel("running", i18n.t);

    expect(startingBucket).toBe("done");
    expect(subagentRowState(starting)).toBe(startingBucket);
    expect(buildSubagentRowDetails(i18n.t, starting)).toEqual([idle]);
    expect(buildSubagentRowDetails(i18n.t, row({ id: "r", status: "running" }))).toEqual([working]);
    expect(buildSubagentRowDetails(i18n.t, row({ id: "i" }))).toEqual([idle]);
  });

  it("reports an idle worker without usage as idle only", () => {
    expect(buildSubagentRowDetails(i18n.t, row({ id: "b" }))).toEqual(["Idle"]);
  });

  it("maps waiting and unfinished-child workers to the waiting hourglass with hold-reason tooltips", () => {
    const blocked = row({ id: "w1", recordedWait: true, waitReason: "blocked task" });
    const withChild = row({ id: "w2", unfinishedBelow: true, waitReason: "active sub-agents" });

    expect(managedWorkerBucket(blocked)).toBe("waiting");
    expect(managedWorkerBucket(withChild)).toBe("waiting");
    expect(buildSubagentRowPresentationData(blocked).statusBucket).toBe("waiting");
    expect(subagentRowState(withChild)).toBe("waiting");
    expect(buildSubagentRowDetails(i18n.t, blocked)).toEqual(["Waiting · blocked task"]);
    expect(buildSubagentRowDetails(i18n.t, withChild)).toEqual(["Waiting · active sub-agents"]);
  });

  it("reads open tasks as the sidebar does: Unfinished, or Waiting once a task needs an answer", () => {
    const notStarted = row({ id: "t1", taskState: "unfinished" });
    const asksForTask = row({ id: "t2", taskState: "waiting", openQuestionCount: 1 });
    const alsoBlocked = row({ ...asksForTask, id: "t3", recordedWait: true });
    const asksPermission = row({ ...asksForTask, id: "t4", pendingPermissionCount: 1 });
    const stillWorking = row({
      id: "t5",
      taskState: "waiting",
      openQuestionCount: 1,
      status: "running",
    });
    const asksOnly = row({ id: "t6", openQuestionCount: 1 });

    expect(
      [notStarted, asksForTask, alsoBlocked, asksPermission, stillWorking, asksOnly].map(
        managedWorkerBucket,
      ),
    ).toEqual(["unfinished", "waiting", "waiting", "needs_input", "running", "needs_input"]);
    expect(buildSubagentRowDetails(i18n.t, notStarted)).toEqual(["Unfinished · open tasks"]);
    expect(buildSubagentRowDetails(i18n.t, asksForTask)).toEqual(["Waiting · needs your answer"]);
    // It still waits for the owner, so it keeps its place at the top of the card.
    expect(subagentRowGroup(asksForTask)).toBe("needsYou");
    expect(isClearableSubagent(notStarted)).toBe(false);
    const summary = buildSubagentHeaderSummary(i18n.t, [notStarted, row({ id: "ended" })], "paseo");
    expect(summary.accessibilityLabel).toBe("1 unfinished, 1 finished");
  });
});

describe("buildSubagentHeaderSummary & bulk archive eligibility", () => {
  beforeAll(async () => {
    if (!i18n.isInitialized) await i18n.init();
    await i18n.changeLanguage("en");
  });

  it("summarizes a 70-worker fleet (41 failed, 1 running, 28 waiting) identically expanded and compact", () => {
    const fleet: SubagentRow[] = [
      row({ id: "run-1", status: "running" }),
      ...Array.from({ length: 41 }, (_, i) => row({ id: `fail-${i}`, status: "error" })),
      ...Array.from({ length: 28 }, (_, i) => row({ id: `wait-${i}`, recordedWait: true })),
    ];

    const summary = buildSubagentHeaderSummary(i18n.t, fleet, "paseo");
    expect(summary.pills.map((p) => [p.tone, p.label])).toEqual([
      ["failed", "41"],
      ["running", "1"],
      ["waiting", "28"],
    ]);
    expect(summary.suffix).toBeNull();
    // Minimized tile clamps to top 2 urgent buckets: never hides 41 failures behind a lone spinner.
    expect(selectVisibleTriagePills(summary.pills, true).map((p) => [p.tone, p.label])).toEqual([
      ["failed", "41"],
      ["running", "1"],
    ]);
    // The header shows every pill and the done count when open, and only the top two in a tile.
    const withDone = { ...summary, suffix: "· 2 done" };
    const open = fitTriageStrip(withDone, { compact: false });
    expect([open.pills.length, open.showSuffix]).toEqual([3, true]);
    const tile = fitTriageStrip(withDone, { compact: true });
    expect([tile.pills.map((p) => p.tone), tile.showSuffix]).toEqual([
      ["failed", "running"],
      false,
    ]);
  });

  it("shows a quiet done count when all workers are cleanly finished, and a suffix when mixed", () => {
    const allDone = [row({ id: "d1" }), row({ id: "d2" })];
    const doneSummary = buildSubagentHeaderSummary(i18n.t, allDone, "paseo");
    expect(doneSummary.pills.map((p) => [p.tone, p.label, p.narrowLabel])).toEqual([
      ["quiet", "2 done", "2"],
    ]);
    expect(doneSummary.suffix).toBeNull();

    const mixed = [row({ id: "f1", status: "error" }), row({ id: "d1" }), row({ id: "d2" })];
    const mixedSummary = buildSubagentHeaderSummary(i18n.t, mixed, "paseo");
    expect(mixedSummary.pills.map((p) => [p.tone, p.label])).toEqual([["failed", "1"]]);
    expect(mixedSummary.suffix).toBe("· 2 done");
  });
});

import { beforeAll, describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { getStatusBucketLabel } from "@/hooks/sidebar-status-view-model";
import type { PaseoSubagentRow, ProviderSubagentRow, SubagentRow } from "./select";
import {
  buildSubagentPillPresentation,
  buildSubagentRowDetails,
  buildSubagentRowPresentationData,
  countFinishedSubagents,
  foldsFinishedSubagents,
  groupSubagentRows,
  pageSubagentRows,
  resolveRowLabel,
  subagentRowState,
} from "./track-presentation";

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
    createdAt: overrides.createdAt ?? new Date("2026-04-20T00:00:00.000Z"),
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
      segments: [{ bucket: null, text: "2 subagents" }],
      accessibilityLabel: "2 subagents",
    });
  });

  it("keeps the singular for a lone child", () => {
    expect(pill([row({ id: "a" })])).toEqual({
      segments: [{ bucket: null, text: "1 subagent" }],
      accessibilityLabel: "1 subagent",
    });
  });

  it("has nothing to mark without rows", () => {
    expect(pill([])).toEqual({
      segments: [{ bucket: null, text: "0 subagents" }],
      accessibilityLabel: "0 subagents",
    });
  });
});

describe("countFinishedSubagents", () => {
  it("counts eligible managed and terminal provider-owned children", () => {
    const providerRows: SubagentRow[] = [
      {
        kind: "provider",
        id: "native-running",
        parentAgentId: "parent",
        provider: "claude",
        title: "running",
        description: null,
        subtitle: null,
        status: "running",
        requiresAttention: false,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
      },
      {
        kind: "provider",
        id: "native-failed",
        parentAgentId: "parent",
        provider: "claude",
        title: "failed",
        description: null,
        subtitle: null,
        status: "failed",
        requiresAttention: true,
        createdAt: new Date("2026-04-20T00:00:01.000Z"),
      },
    ];

    expect(
      countFinishedSubagents([
        row({ id: "managed-running", status: "running" }),
        row({ id: "managed-idle", status: "idle" }),
        ...providerRows,
      ]),
    ).toBe(2);
  });

  it("excludes running and initializing managed children", () => {
    expect(
      countFinishedSubagents([
        row({ id: "running", status: "running" }),
        row({ id: "initializing", status: "initializing" }),
        row({ id: "finished", status: "idle" }),
      ]),
    ).toBe(1);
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
      provider("native-failed", "failed"),
      provider("native-canceled", "canceled"),
    ]);

    expect(ids(groups.needsYou)).toEqual(["asking", "failed", "native-failed"]);
    expect(ids(groups.working)).toEqual(["working", "starting"]);
    // The heading's count and the fold's label both read this list, so a failed row, which has
    // stopped but still asks for the reader, is never called finished. A canceled one is.
    expect(ids(groups.finished)).toEqual(["d1", "d2", "d3", "native-canceled"]);
    expect(foldsFinishedSubagents(groups)).toBe(true);
    // A few finished rows take no more room than the fold, and a finished fan-out has nothing
    // left to fold behind.
    expect(foldsFinishedSubagents({ ...groups, finished: done })).toBe(false);
    expect(foldsFinishedSubagents(groupSubagentRows([...done, ...done]))).toBe(false);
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
});

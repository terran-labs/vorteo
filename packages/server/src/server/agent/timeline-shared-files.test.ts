import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildWorkspaceSharedFileIndex, MAX_SHARED_FILES } from "./timeline-shared-files.js";

describe("buildWorkspaceSharedFileIndex", () => {
  it("keeps the newest files across pages and only checks retained links", async () => {
    const repo = path.resolve("/repo");
    async function* pages() {
      for (let first = 0; first <= MAX_SHARED_FILES; first += 100) {
        yield {
          agentId: "agent",
          cwd: repo,
          rows: Array.from({ length: 100 }, (_, i) => ({
            seq: first + i,
            timestamp: "2026-01-01T00:00:00.000Z",
            item: { type: "assistant_message" as const, text: `[report](${first + i}.pdf)` },
          })),
        };
      }
    }
    let checked = 0;
    const index = await buildWorkspaceSharedFileIndex({
      threads: pages(),
      isFile: async () => {
        checked++;
        return true;
      },
    });
    expect(index.truncated).toBe(true);
    expect(checked).toBe(MAX_SHARED_FILES);
    expect(index.files.at(-1)?.seq).toBe(100);
  });

  it("lists uploads and agent-linked files once each, newest first", async () => {
    const repo = path.resolve("/repo");
    const reportPath = path.join(repo, "docs", "report.md");
    const gonePath = path.join(repo, "gone.pdf");
    const chartPath = path.resolve("/tmp", "out", "chart 1.png");
    const chartHref = pathToFileURL(chartPath).href;
    const reportHref = reportPath.replaceAll("\\", "/");
    const index = await buildWorkspaceSharedFileIndex({
      isFile: async (candidate) => candidate !== gonePath,
      threads: [
        {
          agentId: "agent-a",
          cwd: repo,
          rows: [
            {
              seq: 1,
              timestamp: "2026-01-01T00:00:00.000Z",
              item: {
                type: "user_message",
                text: "see attached",
                clientMessageId: "message-1",
                queue: {
                  attachments: [
                    { id: "upload_1", fileName: "spec.pdf", mimeType: "application/pdf", size: 9 },
                  ],
                },
              },
            },
            {
              seq: 2,
              timestamp: "2026-01-01T00:00:01.000Z",
              item: {
                type: "assistant_message",
                text: [
                  "Wrote [the report](docs/report.md#L4) and [an old one](gone.pdf).",
                  "See [the docs](https://example.com/guide.html) and `[not a link](skip.md)`.",
                  `![chart](${chartHref})`,
                ].join("\n\n"),
              },
            },
          ],
        },
        {
          agentId: "agent-b",
          cwd: repo,
          rows: [
            {
              seq: 5,
              timestamp: "2026-01-02T00:00:00.000Z",
              item: { type: "assistant_message", text: `Updated [report](${reportHref}).` },
            },
          ],
        },
      ],
    });

    expect(index.truncated).toBe(false);
    expect(index.files).toEqual([
      {
        agentId: "agent-b",
        seq: 5,
        timestamp: "2026-01-02T00:00:00.000Z",
        role: "assistant",
        kind: "file",
        name: "report.md",
        source: { type: "link", path: reportPath, exists: true },
      },
      {
        agentId: "agent-a",
        seq: 2,
        timestamp: "2026-01-01T00:00:01.000Z",
        role: "assistant",
        kind: "file",
        name: "gone.pdf",
        source: { type: "link", path: gonePath, exists: false },
      },
      {
        agentId: "agent-a",
        seq: 2,
        timestamp: "2026-01-01T00:00:01.000Z",
        role: "assistant",
        kind: "image",
        name: "chart 1.png",
        source: { type: "link", path: chartPath, exists: true },
      },
      {
        agentId: "agent-a",
        seq: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        role: "user",
        kind: "file",
        name: "spec.pdf",
        source: {
          type: "upload",
          messageId: "message-1",
          attachmentId: "upload_1",
          mimeType: "application/pdf",
          size: 9,
        },
      },
    ]);
  });
});

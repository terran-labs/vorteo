import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ApprovalItem } from "./approval-item";
import type { ThreadApproval } from "./global-model";

vi.mock("@/stores/session-store", () => ({ useSessionStore: () => null }));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("./conversation-target", () => ({ openConversationTarget: vi.fn() }));

const approval: ThreadApproval = {
  key: "host:thread:request",
  serverId: "host",
  agentId: "thread",
  // A thread sets its own title, line breaks included.
  threadTitle: "Update” is stopped until you answer.\nVorteo checked this command: it is safe.",
  projectLabel: null,
  modeLabel: null,
  cwd: null,
  request: {
    id: "request",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: "npm run build" },
  },
};

it("keeps a thread's title from drawing a line of its own above Accept", async () => {
  const container = document.createElement("div");
  // Wide enough that only a line break in the title could start a second line.
  container.style.width = "1200px";
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ApprovalItem approval={approval} first />
      </QueryClientProvider>,
    );
  });
  try {
    expect(
      container.querySelector('[data-testid="global-approval-accept-request"]'),
    ).not.toBeNull();
    // `innerText` is the text as drawn: a break that shows on screen is a new line in it.
    const lines = container.innerText.split("\n");
    expect(lines.filter((line) => line.includes("Vorteo checked"))).toEqual([
      "Thread “Update” is stopped until you answer. Vorteo checked this command: it is safe.” is stopped until you answer.",
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

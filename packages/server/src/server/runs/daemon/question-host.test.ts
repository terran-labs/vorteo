import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../../agent/agent-manager.js";
import { AgentStorage } from "../../agent/agent-storage.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { OwnerUnreachableError, type QuestionHost } from "../ports/owner-questions.js";
import type { RunStart } from "../record/moves.js";
import { createQuestionHost } from "./question-host.js";

const logger = createTestLogger();
const mutation: Parameters<QuestionHost["ask"]>[1] = {
  operation: "ask",
  id: "6f1c1a52-3c55-5f0e-8a1b-1f6f0b2f7c11",
  audience: "owner",
  question: "What should happen next?",
  why: "The step failed.",
  input: {
    kind: "choice",
    allowOther: false,
    options: [
      { id: "redo", label: "Try this step again" },
      { id: "stop", label: "Stop the run" },
    ],
  },
  recommendedDefault: "Try this step again",
  recommendedOptionIds: ["redo"],
};

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "question-host-"));
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  await agentStorage.initialize();
  const agentManager = new AgentManager({
    clients: { codex: createTestAgentClient("codex") },
    registry: agentStorage,
    logger,
  });
  const messages: string[] = [];
  agentManager.setMessageQueueControl({
    pause: vi.fn(async () => {}),
    wake: vi.fn(),
    acceptedHistory: vi.fn(async () => []),
    recordProviderMessageId: vi.fn(async () => {}),
    reconcileHistory: vi.fn(async () => false),
    suppressHistoryRestoration: vi.fn(),
    queueRestartContinuation: vi.fn(async () => false),
    queueQuestionAnswer: async (_agentId: string, _questionId: string, text: string) => {
      messages.push(text);
    },
  });
  onTestFinished(async () => {
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });
  const agent = await agentManager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const run: RunStart = {
    format: 1,
    runId: "run-1",
    startedAt: "2026-12-24T00:00:00.000Z",
    request: "",
    directory: root,
    fromCommit: null,
    startedBy: { agentId: agent.id },
    inner: null,
    graph: { id: "graph", version: 1 },
    spendingLimitTokens: null,
  };
  const host = createQuestionHost({
    agentManager,
    agentStorage,
    logger,
    setQuestionChangedCallback: (callback) => agentManager.setQuestionChangedCallback(callback),
  });
  return { agentManager, agentStorage, agent, host, target: { run, key: "key" }, messages };
}

it("asks an unloaded thread once a cancelled restart lets it load", async () => {
  const { agentManager, agent, host, target } = await setup();
  await agentManager.closeAgent(agent.id);
  agentManager.beginRestartDrain("hold");
  let isAsked = false;
  const asked = host.ask(target, mutation, new AbortController().signal).then((question) => {
    isAsked = true;
    return question;
  });

  const closing = new AbortController();
  const cut = expect(host.ask(target, mutation, closing.signal)).rejects.toThrow();
  closing.abort();
  await cut;
  expect(isAsked).toBe(false);

  agentManager.cancelRestartDrain("hold");
  expect((await asked).status).toBe("open");
});

it("says that the owner is out of reach once the thread is archived", async () => {
  const { agentManager, agent, host, target } = await setup();
  await agentManager.archiveAgent(agent.id);
  await expect(host.ask(target, mutation, new AbortController().signal)).rejects.toBeInstanceOf(
    OwnerUnreachableError,
  );
});

it("takes only a listed choice, and gives the thread no work with the answer", async () => {
  const { agentManager, agent, host, target, messages } = await setup();
  await host.ask(target, mutation, new AbortController().signal);
  const answer = (text: string) =>
    agentManager.answerQuestion(agent.id, {
      questionId: mutation.id,
      answer: text,
      answeredBy: "mobile:owner-app",
    });
  await expect(answer("yes, go ahead")).rejects.toMatchObject({ code: "invalid" });
  expect(messages).toEqual([]);

  await answer("Try this step again");
  expect((await host.read(target, mutation.id))?.answerOptionIds).toEqual(["redo"]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).not.toContain("Continue the work");

  // Any other question still takes free text from an app that sends nothing else.
  const id = "0b7f1d0e-6a52-4c7f-9a30-5f3f3f0f2a10";
  await agentManager.mutateQuestions(agent.id, { ...mutation, id });
  await agentManager.answerQuestion(agent.id, {
    questionId: id,
    answer: "yes, go ahead",
    answeredBy: "mobile:owner-app",
  });
  expect(messages[1]).toContain("Continue the work");
});

it("refuses asking a threadless service run, withdraws safely, and routes when questionAgentId is set", async () => {
  const { agent, host, target } = await setup();
  const threadless: RunStart = {
    ...target.run,
    runId: "run-service-1",
    startedBy: { kind: "service", service: "lean-factory" },
  };
  await expect(
    host.ask({ run: threadless, key: "k1" }, mutation, new AbortController().signal),
  ).rejects.toBeInstanceOf(OwnerUnreachableError);
  await expect(host.read({ run: threadless, key: "k1" })).rejects.toBeInstanceOf(
    OwnerUnreachableError,
  );
  await expect(host.withdraw(threadless)).resolves.toBeUndefined();

  const routed: RunStart = {
    ...target.run,
    runId: "run-service-2",
    startedBy: { kind: "service", service: "lean-factory", questionAgentId: agent.id },
  };
  const saved = await host.ask({ run: routed, key: "k2" }, mutation, new AbortController().signal);
  expect(saved.status).toBe("open");
  await host.withdraw(routed);
  expect((await host.read({ run: routed, key: "k2" }, saved.id))?.status).toBe("withdrawn");
});

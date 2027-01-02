import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AgentManager } from "../agent/agent-manager.js";
import { AgentStorage } from "../agent/agent-storage.js";
import type {
  AgentClient,
  AgentSession,
  AgentSessionConfig,
  AgentTimelineItem,
} from "../agent/agent-sdk-types.js";
import { PreviewsService } from "./service.js";
import { PreviewError, PreviewStore, validateModel3dFile } from "./store.js";

const logger = pino({ level: "silent" });

function createStubClient(): AgentClient {
  const session: AgentSession = {
    provider: "codex",
    id: "stub-session",
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    run: async () => ({ sessionId: "stub-session", finalText: "", usage: undefined }),
    stream: async function* () {
      // no events
    },
    subscribe: () => () => undefined,
    interrupt: async () => undefined,
    close: async () => undefined,
    getPendingPermissions: () => [],
    respondToPermission: async () => undefined,
    getCurrentMode: async () => null,
    getAvailableModes: async () => [],
    setMode: async () => undefined,
    describePersistence: () => ({ provider: "codex", sessionId: "stub-session" }),
    getRuntimeInfo: () => ({ provider: "codex", sessionId: "stub-session" }),
    getTimelineHistory: async (): Promise<AgentTimelineItem[]> => [],
  };
  return {
    provider: "codex",
    capabilities: session.capabilities,
    isAvailable: async () => true,
    createSession: async (_config: AgentSessionConfig) => session,
    resumeSession: async () => session,
    listModels: async () => [],
  };
}

let root: string;
let store: PreviewStore;
let previews: PreviewsService;
let manager: AgentManager;
let agentId: string;

async function listQuestionMediaDirs(): Promise<string[]> {
  try {
    return (await readdir(path.join(root, "previews", "question-media"))).sort();
  } catch {
    return [];
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "question-media-test-"));
  store = new PreviewStore(path.join(root, "previews"));
  previews = new PreviewsService({
    store,
    describeAgent: () => ({ title: "Test thread", workspaceId: "wks_test" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  manager = new AgentManager({
    clients: { codex: createStubClient() },
    registry: storage,
    logger,
  });
  manager.previews = previews;
  const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: "wks_test",
  });
  agentId = agent.id;
});

afterEach(async () => {
  await manager.closeAgent(agentId);
  await manager.flush();
  await rm(root, { recursive: true, force: true });
});

test("retrying an ask with the same id reuses media for identical bytes and rejects different bytes without orphans", async () => {
  const imgA = path.join(root, "a.png");
  const imgB = path.join(root, "b.png");
  await writeFile(imgA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]));
  await writeFile(imgB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09, 0x08, 0x07, 0x06]));

  const questionId = randomUUID();
  const baseMutation = {
    operation: "ask" as const,
    id: questionId,
    question: "Pick a look",
    why: "Needs visual sign-off.",
    recommendedDefault: "Option A",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice" as const,
      options: [
        { id: "a", label: "Option A", media: [{ path: imgA, caption: "Day view" }] },
        { id: "b", label: "Option B" },
      ],
    },
  };

  const first = await manager.mutateQuestions(agentId, baseMutation);
  const firstMediaId =
    first[0]?.input?.kind === "choice" ? first[0].input.options[0]?.media?.[0]?.id : undefined;
  expect(firstMediaId).toBeTruthy();
  expect(await listQuestionMediaDirs()).toEqual([firstMediaId]);

  // Byte-identical retry succeeds idempotently and leaves no extra media directory on disk.
  const retry = await manager.mutateQuestions(agentId, baseMutation);
  const retryMediaId =
    retry[0]?.input?.kind === "choice" ? retry[0].input.options[0]?.media?.[0]?.id : undefined;
  expect(retryMediaId).toBe(firstMediaId);
  expect(await listQuestionMediaDirs()).toEqual([firstMediaId]);

  // Repeating the same question ID with different image bytes (even with the exact same caption)
  // must fail with conflict and clean up the temporary copied image.
  await expect(
    manager.mutateQuestions(agentId, {
      ...baseMutation,
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "Option A", media: [{ path: imgB, caption: "Day view" }] },
          { id: "b", label: "Option B" },
        ],
      },
    }),
  ).rejects.toThrow(/already used for a different question/i);
  expect(await listQuestionMediaDirs()).toEqual([firstMediaId]);
});

test("rejected ask and update mutations clean up newly copied question media on disk", async () => {
  const imgA = path.join(root, "a.png");
  const imgB = path.join(root, "b.png");
  const imgC = path.join(root, "c.png");
  await writeFile(imgA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x11, 0x12]));
  await writeFile(imgB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x21, 0x22]));
  await writeFile(imgC, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x31, 0x32]));

  // Rejected ask (references a nonexistent checklist task in blocks) leaves zero media on disk.
  await expect(
    manager.mutateQuestions(agentId, {
      operation: "ask",
      id: randomUUID(),
      question: "Pick one",
      why: "Blocked on missing task.",
      recommendedDefault: "A",
      blocks: ["nonexistent-task"],
      recommendedOptionIds: ["a"],
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "A", media: [{ path: imgA }] },
          { id: "b", label: "B" },
        ],
      },
    }),
  ).rejects.toThrow(/does not exist/i);
  expect(await listQuestionMediaDirs()).toEqual([]);

  // Ask a valid question, then reject an update with new media (missing block task) and confirm
  // the newly copied image is removed while the original remains intact.
  const questionId = randomUUID();
  const asked = await manager.mutateQuestions(agentId, {
    operation: "ask",
    id: questionId,
    question: "Pick one",
    why: "Needs visual sign-off.",
    recommendedDefault: "A",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "A", media: [{ path: imgA }] },
        { id: "b", label: "B" },
      ],
    },
  });
  const originalId =
    asked[0]?.input?.kind === "choice" ? asked[0].input.options[0]?.media?.[0]?.id : undefined;
  expect(await listQuestionMediaDirs()).toEqual([originalId]);

  await expect(
    manager.mutateQuestions(agentId, {
      operation: "update",
      id: questionId,
      blocks: ["missing-task"],
      recommendedOptionIds: ["a"],
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "A", media: [{ path: imgB }] },
          { id: "b", label: "B" },
        ],
      },
    }),
  ).rejects.toThrow(/does not exist/i);
  expect(await listQuestionMediaDirs()).toEqual([originalId]);

  // A valid update replacing the image cleans up the retired original media directory.
  const updated = await manager.mutateQuestions(agentId, {
    operation: "update",
    id: questionId,
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "A", media: [{ path: imgC }] },
        { id: "b", label: "B" },
      ],
    },
  });
  const replacedId =
    updated[0]?.input?.kind === "choice" ? updated[0].input.options[0]?.media?.[0]?.id : undefined;
  expect(replacedId).toBeTruthy();
  expect(replacedId).not.toBe(originalId);
  expect(await listQuestionMediaDirs()).toEqual([replacedId]);
});

function firstOptionMediaId(
  questions: Awaited<ReturnType<AgentManager["mutateQuestions"]>>,
  questionId: string,
): string | undefined {
  const question = questions.find((item) => item.id === questionId);
  return question?.input?.kind === "choice" ? question.input.options[0]?.media?.[0]?.id : undefined;
}

test("reusing a media id in another question clones an independent asset so updating Q1 preserves Q2", async () => {
  const imgA = path.join(root, "shared-a.png");
  const imgReplacement = path.join(root, "replacement.png");
  const bytesA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x41, 0x42, 0x43, 0x44]);
  await writeFile(imgA, bytesA);
  await writeFile(imgReplacement, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x51, 0x52, 0x53, 0x54]));

  const q1Id = randomUUID();
  const q1 = await manager.mutateQuestions(agentId, {
    operation: "ask",
    id: q1Id,
    question: "First question",
    why: "Needs visual choice.",
    recommendedDefault: "A",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "A", media: [{ path: imgA, caption: "Shared" }] },
        { id: "b", label: "B" },
      ],
    },
  });
  const q1MediaId = firstOptionMediaId(q1, q1Id);
  expect(q1MediaId).toBeTruthy();

  // Ask Q2 referencing Q1's frozen media ID. Q2 must receive its own independent copy.
  const q2Id = randomUUID();
  const q2Ask = {
    operation: "ask" as const,
    id: q2Id,
    question: "Second question",
    why: "Follow-up comparison.",
    recommendedDefault: "A",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice" as const,
      options: [
        { id: "a", label: "A", media: [{ id: q1MediaId!, caption: "Shared" }] },
        { id: "b", label: "B" },
      ],
    },
  };
  const afterQ2 = await manager.mutateQuestions(agentId, q2Ask);
  const q2MediaId = firstOptionMediaId(afterQ2, q2Id);
  expect(q2MediaId).toBeTruthy();
  expect(q2MediaId).not.toBe(q1MediaId);

  // Retrying Q2 with the same Q1 media ID remains idempotent and reuses Q2's independent ID.
  const afterQ2Retry = await manager.mutateQuestions(agentId, q2Ask);
  expect(firstOptionMediaId(afterQ2Retry, q2Id)).toBe(q2MediaId);

  // Update Q1 to remove/replace its image; Q1's old asset is retired while Q2's asset stays intact.
  const afterQ1Update = await manager.mutateQuestions(agentId, {
    operation: "update",
    id: q1Id,
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "A", media: [{ path: imgReplacement }] },
        { id: "b", label: "B" },
      ],
    },
  });
  const q1NewMediaId = firstOptionMediaId(afterQ1Update, q1Id);
  expect(await previews.resolveQuestionMedia(q1MediaId!)).toBeNull();
  const resolvedQ2 = await previews.resolveQuestionMedia(q2MediaId!);
  expect(resolvedQ2).not.toBeNull();
  expect(await listQuestionMediaDirs()).toEqual([q1NewMediaId!, q2MediaId!].sort());
});

test("a sibling media failure rolls back all newly frozen media with zero orphans on disk", async () => {
  const imgValid = path.join(root, "valid.png");
  const imgMissing = path.join(root, "does-not-exist.png");
  await writeFile(imgValid, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x61, 0x62]));

  // Valid first, missing second.
  await expect(
    manager.mutateQuestions(agentId, {
      operation: "ask",
      id: randomUUID(),
      question: "Two images, second missing",
      why: "Test rollback.",
      recommendedDefault: "A",
      recommendedOptionIds: ["a"],
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "A", media: [{ path: imgValid }, { path: imgMissing }] },
          { id: "b", label: "B" },
        ],
      },
    }),
  ).rejects.toThrow();
  expect(await listQuestionMediaDirs()).toEqual([]);

  // Missing first, valid second across options.
  await expect(
    manager.mutateQuestions(agentId, {
      operation: "ask",
      id: randomUUID(),
      question: "Two options, first missing",
      why: "Test rollback.",
      recommendedDefault: "A",
      recommendedOptionIds: ["a"],
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "A", media: [{ path: imgMissing }] },
          { id: "b", label: "B", media: [{ path: imgValid }] },
        ],
      },
    }),
  ).rejects.toThrow();
  expect(await listQuestionMediaDirs()).toEqual([]);
});

test("dismissQuestion withdraws an open question without answering and removes its frozen media only", async () => {
  const imgQ1 = path.join(root, "q1.png");
  const imgQ2 = path.join(root, "q2.png");
  await writeFile(imgQ1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x71, 0x01]));
  await writeFile(imgQ2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x71, 0x02]));

  const q1Id = randomUUID();
  const q2Id = randomUUID();
  const afterQ1 = await manager.mutateQuestions(agentId, {
    operation: "ask",
    id: q1Id,
    question: "Delete me?",
    why: "Testing owner delete.",
    recommendedDefault: "Yes",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "Yes", media: [{ path: imgQ1 }] },
        { id: "b", label: "No" },
      ],
    },
  });
  const afterQ2 = await manager.mutateQuestions(agentId, {
    operation: "ask",
    id: q2Id,
    question: "Keep me?",
    why: "Sibling question.",
    recommendedDefault: "Yes",
    recommendedOptionIds: ["a"],
    input: {
      kind: "choice",
      options: [
        { id: "a", label: "Yes", media: [{ path: imgQ2 }] },
        { id: "b", label: "No" },
      ],
    },
  });
  const q1MediaId = firstOptionMediaId(afterQ1, q1Id);
  const q2MediaId = firstOptionMediaId(afterQ2, q2Id);
  expect(q1MediaId).toBeTruthy();
  expect(q2MediaId).toBeTruthy();

  const visibleAfterDismiss = await manager.dismissQuestion(agentId, q1Id);
  expect(visibleAfterDismiss.map((item) => item.id)).toEqual([q2Id]);
  expect(await previews.resolveQuestionMedia(q1MediaId!)).toBeNull();
  expect(await previews.resolveQuestionMedia(q2MediaId!)).not.toBeNull();
  expect(await listQuestionMediaDirs()).toEqual([q2MediaId!]);

  // Persisted record marks q1 withdrawn without an answer, and retrying dismiss is idempotent.
  const persisted = await manager.readQuestions(agentId);
  const withdrawn = persisted.find((item) => item.id === q1Id);
  expect(withdrawn?.status).toBe("withdrawn");
  expect(withdrawn?.answer).toBeUndefined();
  const retryVisible = await manager.dismissQuestion(agentId, q1Id);
  expect(retryVisible.map((item) => item.id)).toEqual([q2Id]);
});

test("freezes valid .glb and .gltf 3D models for question options and artifacts, rejecting spoofed payloads", async () => {
  const validGlb = path.join(root, "vehicle.glb");
  const validGltf = path.join(root, "vehicle.gltf");
  const spoofedGlb = path.join(root, "spoofed.glb");

  // Minimal valid GLB v2 header: magic "glTF", version 2, total length 12.
  const glbHeader = Buffer.alloc(12);
  glbHeader.write("glTF", 0, "ascii");
  glbHeader.writeUInt32LE(2, 4);
  glbHeader.writeUInt32LE(12, 8);
  await writeFile(validGlb, glbHeader);
  await writeFile(validGltf, JSON.stringify({ asset: { version: "2.0" }, scenes: [] }));
  await writeFile(spoofedGlb, Buffer.from("<html>not a glb</html>", "utf8"));

  const qId = randomUUID();
  const afterAsk = await manager.mutateQuestions(agentId, {
    operation: "ask",
    id: qId,
    question: "Compare 3D vehicle models",
    why: "Inspect geometry from any angle.",
    recommendedDefault: "GLB Variant",
    recommendedOptionIds: ["glb"],
    input: {
      kind: "choice",
      options: [
        { id: "glb", label: "GLB Variant", media: [{ path: validGlb, caption: "Binary GLB" }] },
        { id: "gltf", label: "glTF Variant", media: [{ path: validGltf, caption: "JSON glTF" }] },
      ],
    },
  });

  const saved = afterAsk.find((item) => item.id === qId);
  expect(saved?.input?.kind).toBe("choice");
  const opts = saved?.input?.kind === "choice" ? saved.input.options : [];
  const glbMedia = opts.find((o) => o.id === "glb")?.media?.[0];
  const gltfMedia = opts.find((o) => o.id === "gltf")?.media?.[0];
  expect(glbMedia?.mimeType).toBe("model/gltf-binary");
  expect(gltfMedia?.mimeType).toBe("model/gltf+json");

  const resolvedGlb = await previews.resolveQuestionMedia(glbMedia!.id!);
  expect(resolvedGlb?.mimeType).toBe("model/gltf-binary");
  expect(resolvedGlb?.inlineSafe).toBe(true);

  const resolvedGltf = await previews.resolveQuestionMedia(gltfMedia!.id!);
  expect(resolvedGltf?.mimeType).toBe("model/gltf+json");
  expect(resolvedGltf?.inlineSafe).toBe(true);

  await expect(
    manager.mutateQuestions(agentId, {
      operation: "ask",
      id: randomUUID(),
      question: "Spoofed GLB",
      why: "Must reject non-glTF binary.",
      recommendedDefault: "A",
      recommendedOptionIds: ["a"],
      input: {
        kind: "choice",
        options: [
          { id: "a", label: "A", media: [{ path: spoofedGlb }] },
          { id: "b", label: "B" },
        ],
      },
    }),
  ).rejects.toThrow(/valid binary glTF/i);

  const published = await previews.publish(
    {
      title: "Cyber Behemoth 3D",
      kind: "model",
      lineage: "cyber-behemoth-3d",
      path: validGlb,
    },
    agentId,
  );
  expect(published.kind).toBe("model");
  expect(published.entry).toBe("vehicle.glb");

  await expect(
    previews.publish(
      {
        title: "Spoofed Artifact",
        kind: "model",
        lineage: "spoofed-3d",
        path: spoofedGlb,
      },
      agentId,
    ),
  ).rejects.toThrow(/valid binary glTF/i);
});

test("validateModel3dFile reads only the 12-byte GLB header and rejects oversized glTF and question media from stat before reading", async () => {
  // 2.2 GiB sparse GLB (exceeds Node's 2 GiB readFile limit) with valid 12-byte glTF 2.0 header.
  // Fails immediately with ERR_FS_FILE_TOO_LARGE if implementation ever calls readFile on .glb.
  const hugeGlb = path.join(root, "huge.glb");
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(60 * 1024 * 1024, 8);
  await writeFile(hugeGlb, header);
  await truncate(hugeGlb, 2_200_000_000);

  // Validates from the 12-byte header alone without reading the file into memory.
  expect(await validateModel3dFile(hugeGlb, ".glb")).toBe("model/gltf-binary");

  // 60 MB sparse GLB for question-media stat-before-copy limit check.
  const largeGlb = path.join(root, "large.glb");
  await writeFile(largeGlb, header);
  await truncate(largeGlb, 60 * 1024 * 1024);

  // 51 MB sparse .gltf containing invalid JSON must fail with too_large from stat BEFORE parsing.
  const largeGltf = path.join(root, "large.gltf");
  await writeFile(largeGltf, "not valid json");
  await truncate(largeGltf, 51 * 1024 * 1024);
  await expect(validateModel3dFile(largeGltf, ".gltf")).rejects.toMatchObject({
    name: "PreviewError",
    code: "too_large",
  });

  // Also check custom threshold refuses invalid JSON with too_large before reading/parsing.
  const smallInvalidGltf = path.join(root, "invalid-big.gltf");
  await writeFile(smallInvalidGltf, "not-json".repeat(200));
  await expect(validateModel3dFile(smallInvalidGltf, ".gltf", 512)).rejects.toMatchObject({
    name: "PreviewError",
    code: "too_large",
  });

  // Question media freezes check stat.size before copying or reading for .glb, .gltf, and images.
  await expect(store.freezeQuestionMedia(largeGlb)).rejects.toBeInstanceOf(PreviewError);
  await expect(store.freezeQuestionMedia(largeGlb)).rejects.toMatchObject({ code: "too_large" });
  await expect(store.freezeQuestionMedia(largeGltf)).rejects.toMatchObject({ code: "too_large" });

  const largePng = path.join(root, "large.png");
  await writeFile(largePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await truncate(largePng, 26 * 1024 * 1024);
  await expect(store.freezeQuestionMedia(largePng)).rejects.toMatchObject({ code: "too_large" });

  // No orphan directories left behind after stat-rejected uploads.
  expect(await listQuestionMediaDirs()).toEqual([]);
});

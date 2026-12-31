import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type {
  AgentClient,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { QueueAttachmentStore } from "../../message-queue/attachments.js";
import { MessageQueueService } from "../../message-queue/service.js";
import { MessageQueueStore } from "../../message-queue/store.js";
import { PreviewsService } from "../../previews/service.js";
import { detectRasterImageMime, PreviewStore } from "../../previews/store.js";
import {
  freezeUploadedAnswerMedia,
  QUESTION_ANSWER_INLINE_MAX_IMAGE_BYTES,
  QUESTION_ANSWER_INLINE_MAX_IMAGES,
  QUESTION_ANSWER_INLINE_MAX_TOTAL_IMAGE_BYTES,
  resolveAnswerAttachmentKinds,
} from "./answer-media.js";
import { answerMessage, answerQuestion } from "./model.js";
import { createQuestionTools } from "./tools.js";

const logger = pino({ level: "silent" });

// Minimal valid raster fixtures (magic headers).
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);
const AVIF_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypavif", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from("mif1avif", "ascii"),
]);
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
const TXT_BYTES = Buffer.from("North wall framing notes\nLine 2\n", "utf8");

let root: string;
let previewsStore: PreviewStore;
let previews: PreviewsService;
let flushManagerHarness: (() => Promise<void>) | undefined;

async function writeUpload(uploadId: string, fileName: string, bytes: Buffer) {
  const dir = path.join(root, "uploads", uploadId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, fileName), bytes);
  return { id: uploadId, fileName, size: bytes.length };
}

async function listQuestionMediaDirs(): Promise<string[]> {
  try {
    return (await readdir(path.join(root, "previews", "question-media"))).sort();
  } catch {
    return [];
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "question-answer-media-"));
  previewsStore = new PreviewStore(path.join(root, "previews"));
  previews = new PreviewsService({
    store: previewsStore,
    describeAgent: () => ({ title: "Test thread", workspaceId: "wks_test" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
});

afterEach(async () => {
  try {
    await flushManagerHarness?.();
  } finally {
    flushManagerHarness = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

describe("raster image MIME detection and freezing", () => {
  it("recognizes PNG, JPEG, GIF, WebP, and AVIF magic headers and rejects SVG", () => {
    expect(detectRasterImageMime(PNG_BYTES)).toBe("image/png");
    expect(detectRasterImageMime(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectRasterImageMime(GIF_BYTES)).toBe("image/gif");
    expect(detectRasterImageMime(WEBP_BYTES)).toBe("image/webp");
    expect(detectRasterImageMime(AVIF_BYTES)).toBe("image/avif");
    expect(detectRasterImageMime(SVG_BYTES)).toBeNull();
  });

  it("rejects SVG uploads and SVG bytes spoofed as image/png", async () => {
    await expect(
      previewsStore.freezeQuestionAnswerImage(SVG_BYTES, "image/svg+xml", "vector.svg"),
    ).rejects.toThrow(/PNG, JPEG, GIF, WebP, and AVIF/);
    await expect(
      previewsStore.freezeQuestionAnswerImage(SVG_BYTES, "image/png", "spoofed.png"),
    ).rejects.toThrow(/do not match/);
    expect(await listQuestionMediaDirs()).toEqual([]);
  });

  it("assigns safe canonical extensions matching verified MIME even for extensionless names", async () => {
    const saved = await previewsStore.freezeQuestionAnswerImage(
      PNG_BYTES,
      "image/png",
      "clipboard",
    );
    const resolved = await previewsStore.resolveQuestionMedia(saved.id);
    expect(resolved?.mimeType).toBe("image/png");
    expect(resolved?.file.endsWith(".png")).toBe(true);
  });

  it("freezes arbitrary non-image files with inlineSafe false and downgrades spoofed raster MIME", async () => {
    const pdf = await previewsStore.freezeQuestionAnswerFile(
      PDF_BYTES,
      "application/pdf",
      "north-wall-plan.pdf",
    );
    const resolvedPdf = await previewsStore.resolveQuestionMedia(pdf.id);
    expect(pdf.mimeType).toBe("application/pdf");
    expect(resolvedPdf?.inlineSafe).toBe(false);
    expect(resolvedPdf?.file.endsWith("north-wall-plan.pdf")).toBe(true);

    const spoofed = await previewsStore.freezeQuestionAnswerFile(
      SVG_BYTES,
      "image/png",
      "spoofed.png",
    );
    const resolvedSpoofed = await previewsStore.resolveQuestionMedia(spoofed.id);
    expect(spoofed.mimeType).toBe("application/octet-stream");
    expect(resolvedSpoofed?.inlineSafe).toBe(false);

    const validPng = await previewsStore.freezeQuestionAnswerFile(
      PNG_BYTES,
      "image/png",
      "shot.png",
    );
    const resolvedPng = await previewsStore.resolveQuestionMedia(validPng.id);
    expect(validPng.mimeType).toBe("image/png");
    expect(resolvedPng?.inlineSafe).toBe(true);
  });
});

describe("freezeUploadedAnswerMedia security boundaries", () => {
  it("rejects path traversal, symlinks escaping uploads/, duplicate IDs, and size mismatches", async () => {
    const outside = path.join(root, "secret.png");
    await writeFile(outside, PNG_BYTES);
    await mkdir(path.join(root, "uploads", "upload_link"), { recursive: true });
    await symlink(outside, path.join(root, "uploads", "upload_link", "escape.png"));

    await expect(
      freezeUploadedAnswerMedia(
        [
          {
            id: "upload_link",
            fileName: "escape.png",
            mimeType: "image/png",
            size: PNG_BYTES.length,
          },
        ],
        root,
        previews,
      ),
    ).rejects.toThrow(/escapes the upload directory|link/);

    // A link to another photo inside the same upload folder is refused as well.
    const inside = await writeUpload("upload_inside", "real.png", PNG_BYTES);
    await symlink(
      path.join(root, "uploads", "upload_inside", "real.png"),
      path.join(root, "uploads", "upload_inside", "link.png"),
    );
    await expect(
      freezeUploadedAnswerMedia(
        [{ ...inside, fileName: "link.png", mimeType: "image/png" }],
        root,
        previews,
      ),
    ).rejects.toThrow(/link/);

    const valid = await writeUpload("upload_valid1", "shot.png", PNG_BYTES);
    await expect(
      freezeUploadedAnswerMedia(
        [
          {
            id: "upload_valid1",
            fileName: "../secret.png",
            mimeType: "image/png",
            size: PNG_BYTES.length,
          },
        ],
        root,
        previews,
      ),
    ).rejects.toThrow(/Invalid uploaded file reference/);

    await expect(
      freezeUploadedAnswerMedia(
        [
          { ...valid, mimeType: "image/png" },
          { ...valid, mimeType: "image/png" },
        ],
        root,
        previews,
      ),
    ).rejects.toThrow(/Duplicate file attachment IDs/);

    await expect(
      freezeUploadedAnswerMedia(
        [{ ...valid, mimeType: "image/png", size: valid.size + 1 }],
        root,
        previews,
      ),
    ).rejects.toThrow(/size does not match/);

    for (const badId of ["upload_..", "upload_a.b", `upload_${"a".repeat(200)}`]) {
      await expect(
        freezeUploadedAnswerMedia(
          [{ id: badId, fileName: "shot.png", mimeType: "image/png", size: PNG_BYTES.length }],
          root,
          previews,
        ),
      ).rejects.toThrow(/Invalid uploaded file reference/);
    }

    await expect(
      freezeUploadedAnswerMedia([{ ...valid, mimeType: "image/png", size: -1 }], root, previews),
    ).rejects.toThrow(/must not be empty/);
  });

  it("rolls back all newly frozen media directories if a later attachment fails", async () => {
    const first = await writeUpload("upload_ok", "first.png", PNG_BYTES);
    const bad = await writeUpload("upload_bad", "second.pdf", PDF_BYTES);

    await expect(
      freezeUploadedAnswerMedia(
        [
          { ...first, mimeType: "image/png" },
          { ...bad, mimeType: "application/pdf", size: bad.size + 5 },
        ],
        root,
        previews,
      ),
    ).rejects.toThrow(/size does not match/);

    expect(await listQuestionMediaDirs()).toEqual([]);
  });

  it("accepts more than 12 mixed files (images, PDFs, text) without count caps", async () => {
    const specs = [
      { ext: "pdf", prefix: "plan", bytes: PDF_BYTES, mimeType: "application/pdf" },
      { ext: "txt", prefix: "note", bytes: TXT_BYTES, mimeType: "text/plain" },
      { ext: "png", prefix: "shot", bytes: PNG_BYTES, mimeType: "image/png" },
    ] as const;
    const uploads = [];
    for (let index = 0; index < 15; index += 1) {
      const spec = specs[index % 3]!;
      const fileName = `${spec.prefix}-${index}.${spec.ext}`;
      const up = await writeUpload(`upload_bulk_${index}`, fileName, spec.bytes);
      uploads.push({ ...up, mimeType: spec.mimeType });
    }

    const { media } = await freezeUploadedAnswerMedia(uploads, root, previews);
    expect(media).toHaveLength(15);
    expect(media[0]?.mimeType).toBe("application/pdf");
    expect(media[1]?.mimeType).toBe("text/plain");
    expect(media[2]?.mimeType).toBe("image/png");
    expect(await listQuestionMediaDirs()).toHaveLength(15);
  });
});

describe("question model, MCP get_questions, queue delivery, and active-turn steering", () => {
  it("treats attached photos as satisfying needsNote and enriches get_questions with local host paths", async () => {
    const qId = randomUUID();
    const frozen = await previewsStore.freezeQuestionAnswerImage(PNG_BYTES, "image/png", "ref.png");
    const resolved = await previewsStore.resolveQuestionMedia(frozen.id);
    const baseQuestion = {
      id: qId,
      question: "Which layout?",
      why: "Pick one.",
      recommendedDefault: "Left",
      recommendedOptionIds: ["left"],
      askedAt: "2026-12-15T06:00:00.000Z",
      askedBy: "agent-1",
      status: "open" as const,
      input: {
        kind: "choice" as const,
        options: [
          { id: "left", label: "Left" },
          { id: "change", label: "Change", needsNote: true },
        ],
      },
    };
    const { answered } = answerQuestion([baseQuestion], {
      questionId: qId,
      answer: "Change",
      answeredBy: "browser:c1",
      optionIds: ["change"],
      source: "option",
      now: "2026-12-15T06:01:00.000Z",
      answerMedia: [
        {
          id: frozen.id,
          attachmentId: "upload_ref",
          fileName: "ref.png",
          mimeType: "image/png",
          size: PNG_BYTES.length,
        },
      ],
    });

    const msg = answerMessage(answered, new Map([[frozen.id, resolved!.file]]));
    expect(msg).not.toContain("No words came with Change");
    expect(msg).toContain(`- ref.png (image/png) — ${resolved!.file}`);

    // Agents see answer content only once it is delivered (this repository's answer order).
    const delivered = { ...answered, answerDeliveredAt: "2026-12-15T06:02:00.000Z" };
    const getTool = createQuestionTools(
      {
        readQuestions: async () => [delivered],
        mutateQuestions: async () => [delivered],
        resolveQuestionMediaPath: async (id) =>
          (await previews.resolveQuestionMedia(id))?.file ?? null,
      },
      "agent-1",
    ).find((tool) => tool.name === "get_questions")!;
    const out = (await getTool.handler({})) as {
      structuredContent: { questions: Array<{ answerMedia?: Array<{ path?: string }> }> };
    };
    expect(out.structuredContent.questions[0]?.answerMedia?.[0]?.path).toBe(resolved!.file);
    // Original persisted AgentQuestion must remain path-free for wire snapshots.
    expect("path" in answered.answerMedia![0]!).toBe(false);
  });

  async function createManagerHarness(
    config: Pick<AgentSessionConfig, "modeId" | "importHold"> = {},
  ) {
    const listeners = new Set<(event: AgentStreamEvent) => void>();
    const startedPrompts: AgentPromptInput[] = [];
    const steeredPrompts: AgentPromptInput[] = [];
    let activeSteer = false;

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
      run: async () => ({ sessionId: "stub-session", finalText: "", timeline: [] }),
      startTurn: async (prompt) => {
        startedPrompts.push(prompt);
        const turnId = "turn-" + startedPrompts.length;
        for (const listener of listeners) {
          listener({ type: "turn_completed", provider: "codex", turnId });
        }
        return { turnId };
      },
      streamHistory: async function* () {},
      steerActiveTurn: async (prompt) => {
        if (!activeSteer) return { status: "unavailable" };
        steeredPrompts.push(prompt);
        return { status: "accepted" };
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      interrupt: async () => undefined,
      close: async () => undefined,
      getPendingPermissions: () => [],
      respondToPermission: async () => undefined,
      getCurrentMode: async () => config.modeId ?? null,
      getAvailableModes: async () => [],
      setMode: async () => undefined,
      describePersistence: () => ({ provider: "codex", sessionId: "stub-session" }),
      getRuntimeInfo: async () => ({ provider: "codex", sessionId: "stub-session" }),
    };
    const client: AgentClient = {
      provider: "codex",
      capabilities: session.capabilities,
      isAvailable: async () => true,
      createSession: async (_config: AgentSessionConfig) => session,
      resumeSession: async () => session,
      listModels: async () => [],
    };

    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
    });
    flushManagerHarness = async () => {
      manager.prepareForShutdown();
      await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
      await manager.flushForShutdown();
      await storage.flush();
    };
    manager.previews = previews;
    const queueStore = new MessageQueueStore(path.join(root, "queue"));
    const queueAttachments = new QueueAttachmentStore(root);
    const queueService = new MessageQueueService(queueStore, queueAttachments);
    manager.setMessageQueueControl(queueService);

    const agent = await manager.createAgent(
      { provider: "codex", cwd: root, ...config },
      undefined,
      {
        workspaceId: "wks_test",
      },
    );
    const setActiveSteer = (enabled: boolean) => {
      activeSteer = enabled;
      const internalAgent = (
        manager as unknown as { agents: Map<string, { activeTurnId?: string }> }
      ).agents.get(agent.id)!;
      internalAgent.activeTurnId = enabled ? "turn-live-1" : undefined;
    };
    return {
      manager,
      storage,
      queueService,
      queueAttachments,
      agent,
      steeredPrompts,
      startedPrompts,
      setActiveSteer,
    };
  }

  it("delivers images via crash-resilient frozen capture, the queue in order, and idempotent retry", async () => {
    const { manager, queueService, queueAttachments, agent, steeredPrompts, setActiveSteer } =
      await createManagerHarness();

    // 1. Idle queue delivery + idempotent retry + crash resilience after uploads/ removal
    const q1 = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: q1,
      question: "Share your screenshot",
      why: "Need a reference.",
      recommendedDefault: "None",
    });
    const up1 = await writeUpload("upload_shot1", "desktop.png", PNG_BYTES);
    const saved = await manager.answerQuestion(agent.id, {
      questionId: q1,
      answer: "[1 image attached]",
      answeredBy: "browser:cid-1",
      source: "edited",
      attachments: [{ ...up1, mimeType: "image/png" }],
      uploadsHome: root,
    });
    const mediaId1 = saved[0]!.answerMedia?.[0]?.id;
    expect(mediaId1).toBeTruthy();
    expect(await listQuestionMediaDirs()).toHaveLength(1);

    // Delete transient uploads/ directory: frozen capture and queue prompt still succeed.
    await rm(path.join(root, "uploads"), { recursive: true, force: true });
    const snapshot = await queueService.read(agent.id);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]!.attachments).toHaveLength(1);
    const prompt = await queueAttachments.prompt(snapshot.items[0]!);
    expect(Array.isArray(prompt)).toBe(true);
    expect(prompt).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image",
          mimeType: "image/png",
          data: PNG_BYTES.toString("base64"),
        }),
      ]),
    );

    // Idempotent retry with same answer + attachmentId does not duplicate frozen directories.
    await manager.answerQuestion(agent.id, {
      questionId: q1,
      answer: "[1 image attached]",
      answeredBy: "browser:cid-1",
      source: "edited",
      attachments: [{ ...up1, mimeType: "image/png" }],
      uploadsHome: root,
    });
    expect(await listQuestionMediaDirs()).toHaveLength(1);

    // A retry after a lost reply uploads the same photo again under a new id: same answer.
    const reupload = await writeUpload("upload_shot1b", "desktop.png", PNG_BYTES);
    await manager.answerQuestion(agent.id, {
      questionId: q1,
      answer: "[1 image attached]",
      answeredBy: "browser:cid-1",
      source: "edited",
      attachments: [{ ...reupload, mimeType: "image/png" }],
      uploadsHome: root,
    });
    expect(await listQuestionMediaDirs()).toHaveLength(1);

    // Conflicting retry with different attachmentId is rejected.
    await expect(
      manager.answerQuestion(agent.id, {
        questionId: q1,
        answer: "[1 image attached]",
        answeredBy: "browser:cid-1",
        source: "edited",
        attachments: [
          {
            id: "upload_other",
            fileName: "other.png",
            mimeType: "image/png",
            size: PNG_BYTES.length,
          },
        ],
        uploadsHome: root,
      }),
    ).rejects.toThrow(/already answered/);

    // 2. An answer given during a running turn waits its turn in the queue; it is never steered.
    const q2 = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: q2,
      question: "Share mobile mockup",
      why: "Need mobile reference.",
      recommendedDefault: "None",
    });
    const up2 = await writeUpload("upload_shot2", "mobile.jpg", JPEG_BYTES);
    setActiveSteer(true);
    const queuedResult = await manager.answerQuestion(agent.id, {
      questionId: q2,
      answer: "See attached",
      answeredBy: "mobile:cid-2",
      source: "edited",
      attachments: [{ ...up2, mimeType: "image/jpeg" }],
      uploadsHome: root,
    });
    expect(queuedResult.find((q) => q.id === q2)?.answerDeliveredAt).toBeFalsy();
    expect(steeredPrompts).toHaveLength(0);
    const queued = (await queueService.read(agent.id)).items.at(-1)!;
    expect(await queueAttachments.prompt(queued)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image",
          mimeType: "image/jpeg",
          data: JPEG_BYTES.toString("base64"),
        }),
      ]),
    );

    vi.restoreAllMocks();
  });

  it("delivers a queued owner photo answer to a held imported thread", async () => {
    const { manager, queueService, queueAttachments, agent, startedPrompts } =
      await createManagerHarness({
        modeId: "default",
        importHold: { since: "2026-12-10T00:00:00.000Z", modeId: "default" },
      });
    const questionId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: questionId,
      question: "How should the navigation look?",
      why: "The preview needs a reference.",
      recommendedDefault: "Use the compact layout",
    });
    const photo = await writeUpload("upload_owner_answer", "navigation.png", PNG_BYTES);
    await manager.runAsOwnerApp(agent.id, () =>
      manager.answerQuestion(agent.id, {
        questionId,
        answer: "Use the attached layout.",
        answeredBy: "browser:owner",
        source: "edited",
        attachments: [{ ...photo, mimeType: "image/png" }],
        uploadsHome: root,
      }),
    );

    const [queued] = (await queueService.read(agent.id)).items;
    if (!queued) throw new Error("The photo answer was not queued.");
    const prompt = await queueAttachments.prompt(queued);
    // The queue delivers outside the owner's request, using the acceptance recorded on commit.
    await manager.runAgent(agent.id, prompt, { queuedMessage: queued });
    expect(startedPrompts).toEqual([
      expect.arrayContaining([
        { type: "image", mimeType: "image/png", data: PNG_BYTES.toString("base64") },
      ]),
    ]);
  });

  it("cleans up orphaned media dirs on concurrent identical answerQuestion calls", async () => {
    const { manager, agent } = await createManagerHarness();
    const qConcurrent = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qConcurrent,
      question: "Concurrent screenshot test",
      why: "Ensure no leaked frozen dir on race.",
      recommendedDefault: "None",
    });
    const upRace = await writeUpload("upload_shot3", "race.png", PNG_BYTES);
    const [resA, resB] = await Promise.all([
      manager.answerQuestion(agent.id, {
        questionId: qConcurrent,
        answer: "[1 image attached]",
        answeredBy: "browser:tab-a",
        source: "edited",
        attachments: [{ ...upRace, mimeType: "image/png" }],
        uploadsHome: root,
      }),
      manager.answerQuestion(agent.id, {
        questionId: qConcurrent,
        answer: "[1 image attached]",
        answeredBy: "browser:tab-b",
        source: "edited",
        attachments: [{ ...upRace, mimeType: "image/png" }],
        uploadsHome: root,
      }),
    ]);
    const retainedMediaId = resA.find((q) => q.id === qConcurrent)?.answerMedia?.[0]?.id;
    expect(retainedMediaId).toBeTruthy();
    expect(resB.find((q) => q.id === qConcurrent)?.answerMedia?.[0]?.id).toBe(retainedMediaId);
    expect(await listQuestionMediaDirs()).toEqual([retainedMediaId]);
    vi.restoreAllMocks();
  });

  it("prunes unreferenced answerMedia beyond retention while preserving still-referenced media IDs", async () => {
    const { manager, storage, agent } = await createManagerHarness();
    const qRetained = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qRetained,
      question: "Retained undelivered question",
      why: "Holds reference to shared media.",
      recommendedDefault: "Yes",
    });
    const upRetained = await writeUpload("upload_keep", "keep.png", PNG_BYTES);
    const retainedSeed = await manager.answerQuestion(agent.id, {
      questionId: qRetained,
      answer: "Yes",
      answeredBy: "browser:cid-k",
      source: "edited",
      attachments: [{ ...upRetained, mimeType: "image/png" }],
      uploadsHome: root,
    });
    const retainedMediaId = retainedSeed[0]!.answerMedia![0]!.id;

    const qPrunedTarget = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qPrunedTarget,
      question: "Will be pruned after 20 newer closed questions",
      why: "Check pruning cleanup.",
      recommendedDefault: "Yes",
    });
    const upPrune = await writeUpload("upload_prune", "prune.png", PNG_BYTES);
    const prunedSeed = await manager.answerQuestion(agent.id, {
      questionId: qPrunedTarget,
      answer: "Yes",
      answeredBy: "browser:cid-p",
      source: "edited",
      attachments: [{ ...upPrune, mimeType: "image/png" }],
      uploadsHome: root,
    });
    const prunedMediaId = prunedSeed.find((q) => q.id === qPrunedTarget)!.answerMedia![0]!.id;
    // Queue acceptance marks an answer delivered; only delivered answers can be trimmed.
    await storage.markAnswerDelivered(agent.id, qPrunedTarget);

    const qSharedPruned = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qSharedPruned,
      question: "Pruned question sharing a media id",
      why: "Ensure shared media survives pruning.",
      recommendedDefault: "Yes",
    });
    const upShared = await writeUpload("upload_shared", "shared.png", PNG_BYTES);
    const sharedSeed = await manager.answerQuestion(agent.id, {
      questionId: qSharedPruned,
      answer: "Yes",
      answeredBy: "browser:cid-s",
      source: "edited",
      attachments: [{ ...upShared, mimeType: "image/png" }],
      uploadsHome: root,
    });
    const sharedMedia = sharedSeed.find((q) => q.id === qSharedPruned)!.answerMedia![0]!;
    await storage.markAnswerDelivered(agent.id, qSharedPruned);
    const recordWithShare = (await storage.get(agent.id))!;
    const retainedRef = recordWithShare.questions!.find((q) => q.id === qRetained)!;
    retainedRef.answerMedia = [...(retainedRef.answerMedia ?? []), sharedMedia];
    await storage.upsert(recordWithShare);

    for (let idx = 0; idx < 21; idx += 1) {
      const qFill = randomUUID();
      await manager.mutateQuestions(agent.id, {
        operation: "ask",
        id: qFill,
        question: `Filler ${idx}`,
        why: "Advance closed retention window.",
        recommendedDefault: "Ok",
      });
      await manager.mutateQuestions(agent.id, {
        operation: "withdraw",
        id: qFill,
      });
    }
    const remainingDirs = await listQuestionMediaDirs();
    expect(remainingDirs).not.toContain(prunedMediaId);
    expect(remainingDirs).toContain(sharedMedia.id);
    expect(remainingDirs).toContain(retainedMediaId);
    vi.restoreAllMocks();
  });

  it("delivers mixed arbitrary files and long unlimited answers as uploaded_file and image blocks", async () => {
    const { manager, queueService, queueAttachments, agent } = await createManagerHarness();
    const qId = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qId,
      question: "Send your full spec and files",
      why: "Need the full plan and notes.",
      recommendedDefault: "None",
    });

    const longAnswer = "Redwood framing review. ".repeat(300); // > 7,000 chars
    const upPng = await writeUpload("upload_mix_png", "site-photo.png", PNG_BYTES);
    const upPdf = await writeUpload("upload_mix_pdf", "north-wall-plan.pdf", PDF_BYTES);
    await manager.answerQuestion(agent.id, {
      questionId: qId,
      answer: longAnswer,
      note: longAnswer,
      answeredBy: "browser:owner",
      source: "edited",
      attachments: [
        { ...upPng, mimeType: "image/png" },
        { ...upPdf, mimeType: "application/pdf" },
      ],
      uploadsHome: root,
    });

    const snapshot = await queueService.read(agent.id);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]!.text).toContain(longAnswer);
    expect(snapshot.items[0]!.text).toContain("Attached files:");
    expect(snapshot.items[0]!.attachments.map((item) => item.kind)).toEqual(["image", "file"]);

    const prompt = await queueAttachments.prompt(snapshot.items[0]!);
    expect(prompt).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "image", mimeType: "image/png" }),
        expect.objectContaining({
          type: "uploaded_file",
          fileName: "north-wall-plan.pdf",
          mimeType: "application/pdf",
        }),
      ]),
    );
  });

  it("bounds inline vision images deterministically at 12 images, 25 MB per image, and 50 MB total", async () => {
    const twentyMb = 20 * 1024 * 1024;
    const overSingle = QUESTION_ANSWER_INLINE_MAX_IMAGE_BYTES + 1;

    // 1. Unit checks for exact boundaries and determinism.
    expect(
      resolveAnswerAttachmentKinds(
        Array.from({ length: 13 }, () => ({ mimeType: "image/png", size: 1024 })),
      ),
    ).toEqual([...Array<string>(QUESTION_ANSWER_INLINE_MAX_IMAGES).fill("image"), "file"]);

    expect(
      resolveAnswerAttachmentKinds([
        { mimeType: "image/png", size: QUESTION_ANSWER_INLINE_MAX_IMAGE_BYTES },
        { mimeType: "image/png", size: overSingle },
        { mimeType: "image/png", size: 1024 },
      ]),
    ).toEqual(["image", "file", "image"]);

    expect(
      resolveAnswerAttachmentKinds([
        { mimeType: "application/pdf", size: QUESTION_ANSWER_INLINE_MAX_TOTAL_IMAGE_BYTES },
        { mimeType: "image/png", size: twentyMb },
        { mimeType: "image/png", size: twentyMb },
        { mimeType: "image/png", size: twentyMb },
      ]),
    ).toEqual(["file", "image", "image", "file"]);

    // 2. End-to-end AgentManager delivery: 13 small PNGs -> 12 image blocks + 1 uploaded_file block.
    const { manager, queueService, queueAttachments, agent } = await createManagerHarness();
    const qThirteen = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qThirteen,
      question: "Send 13 screenshots",
      why: "Check inline image count cap.",
      recommendedDefault: "None",
    });
    const thirteenUploads = [];
    for (let index = 0; index < 13; index += 1) {
      const up = await writeUpload(`upload_cap_${index}`, `shot-${index}.png`, PNG_BYTES);
      thirteenUploads.push({ ...up, mimeType: "image/png" });
    }
    await manager.answerQuestion(agent.id, {
      questionId: qThirteen,
      answer: "Attached 13 screenshots",
      answeredBy: "browser:owner",
      source: "edited",
      attachments: thirteenUploads,
      uploadsHome: root,
    });
    const thirteenQueued = (await queueService.read(agent.id)).items.at(-1)!;
    expect(thirteenQueued.attachments.map((item) => item.kind)).toEqual([
      ...Array<string>(12).fill("image"),
      "file",
    ]);
    const thirteenPrompt = await queueAttachments.prompt(thirteenQueued);
    expect(thirteenPrompt.filter((block) => block.type === "image")).toHaveLength(12);
    expect(thirteenPrompt.filter((block) => block.type === "uploaded_file")).toHaveLength(1);

    // 3. End-to-end AgentManager delivery: per-image > 25 MB falls back to kind "file".
    const qOverSingle = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qOverSingle,
      question: "Send high-res image",
      why: "Check per-image inline cap.",
      recommendedDefault: "None",
    });
    const bigPng = Buffer.alloc(overSingle);
    PNG_BYTES.copy(bigPng, 0);
    const upBig = await writeUpload("upload_over_25mb", "huge.png", bigPng);
    const upSmall = await writeUpload("upload_small_after_big", "small.png", PNG_BYTES);
    await manager.answerQuestion(agent.id, {
      questionId: qOverSingle,
      answer: "Attached huge and small",
      answeredBy: "browser:owner",
      source: "edited",
      attachments: [
        { ...upBig, mimeType: "image/png" },
        { ...upSmall, mimeType: "image/png" },
      ],
      uploadsHome: root,
    });
    const overSingleQueued = (await queueService.read(agent.id)).items.at(-1)!;
    expect(overSingleQueued.attachments.map((item) => item.kind)).toEqual(["file", "image"]);

    // 4. End-to-end AgentManager delivery: 3 x 20 MB PNGs exceed 50 MB total -> third becomes "file".
    const qOverTotal = randomUUID();
    await manager.mutateQuestions(agent.id, {
      operation: "ask",
      id: qOverTotal,
      question: "Send three 20 MB renders",
      why: "Check cumulative 50 MB inline cap.",
      recommendedDefault: "None",
    });
    const twentyMbPng = Buffer.alloc(twentyMb);
    PNG_BYTES.copy(twentyMbPng, 0);
    const upT1 = await writeUpload("upload_tot_1", "render-1.png", twentyMbPng);
    const upT2 = await writeUpload("upload_tot_2", "render-2.png", twentyMbPng);
    const upT3 = await writeUpload("upload_tot_3", "render-3.png", twentyMbPng);
    await manager.answerQuestion(agent.id, {
      questionId: qOverTotal,
      answer: "Attached three renders",
      answeredBy: "browser:owner",
      source: "edited",
      attachments: [
        { ...upT1, mimeType: "image/png" },
        { ...upT2, mimeType: "image/png" },
        { ...upT3, mimeType: "image/png" },
      ],
      uploadsHome: root,
    });
    const overTotalQueued = (await queueService.read(agent.id)).items.at(-1)!;
    expect(overTotalQueued.attachments.map((item) => item.kind)).toEqual([
      "image",
      "image",
      "file",
    ]);
  });

  it("rejects image attachments on lead-launch confirmation questions", async () => {
    const { manager, storage, agent } = await createManagerHarness();
    const launchQ = randomUUID();
    vi.spyOn(storage, "readLeadLaunch").mockResolvedValueOnce({
      id: launchQ,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as Awaited<ReturnType<typeof storage.readLeadLaunch>>);
    const upLaunch = await writeUpload("upload_launch", "no.png", PNG_BYTES);
    await expect(
      manager.answerQuestion(agent.id, {
        questionId: launchQ,
        answer: "Approve",
        answeredBy: "browser:cid-l",
        source: "option",
        attachments: [{ ...upLaunch, mimeType: "image/png" }],
        uploadsHome: root,
      }),
    ).rejects.toThrow(/do not accept image attachments/);

    vi.restoreAllMocks();
  });
});

import { link, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { PreviewVersion } from "@getpaseo/protocol/previews";
import { AgentStorage } from "../agent/agent-storage.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createPreviewsRouter, SNAPSHOT_CSP } from "./routes.js";
import { PreviewsService } from "./service.js";
import { createPreviewTools } from "./tools.js";
import { isAllowedThumbnailRequest } from "./thumbnail-worker.js";
import {
  KEEP_UNRATED_PER_LINEAGE,
  PreviewStore,
  resolveSnapshotPath,
  selectPrunable,
} from "./store.js";

let root: string;
let store: PreviewStore;
let delivered: { agentId: string; messageId: string; text: string }[];
let baseUrl: string;
let close: () => Promise<void>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "previews-test-"));
  store = new PreviewStore(path.join(root, "store"));
  delivered = [];
  const service = new PreviewsService({
    store,
    deliver: async (agentId, messageId, text) => {
      delivered.push({ agentId, messageId, text });
    },
    describeAgent: () => ({ title: "Deck author", workspaceId: "wks_test" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const app = express();
  app.use(
    "/api/previews",
    createPreviewsRouter(service, {
      previewOrigins: async () => ["https://previews.example.ts.net:32780", "javascript:alert(1)"],
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

async function publishDeck(): Promise<PreviewVersion> {
  const source = path.join(root, "deck");
  await mkdir(path.join(source, "assets"), { recursive: true });
  await writeFile(path.join(source, "index.html"), "<html><head></head><body>Slide</body></html>");
  await writeFile(path.join(source, "assets", "app.js"), "console.log(1)");
  await writeFile(path.join(source, ".env.local"), "SECRET=1");
  // A link out of the published directory must not be followed into the snapshot.
  await writeFile(path.join(root, "outside.txt"), "private");
  await symlink(path.join(root, "outside.txt"), path.join(source, "leak.txt"));
  return store.publish(
    { title: "Deck", kind: "deck", lineage: "deck", path: source },
    { agentId: "agent-1" },
  );
}

async function pair(): Promise<string> {
  const response = await fetch(`${baseUrl}/api/previews/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ ticket: store.mintTicket() }),
  });
  return ((await response.json()) as { reviewKey: string }).reviewKey;
}

function annotate(headers: Record<string, string>, versionId: string): Promise<Response> {
  return fetch(`${baseUrl}/api/previews/review/annotations`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ target: { versionId }, comment: "Make the title larger", rating: 4 }),
  });
}

describe("owner feedback cannot be forged by a previewed page", () => {
  test("only a paired browser posting from the daemon origin reaches the thread", async () => {
    const version = await publishDeck();
    const key = await pair();
    const pageOrigin = "http://127.0.0.1:1";

    // A script in the previewed page: cross-origin, and it cannot read the key.
    expect((await annotate({ origin: pageOrigin }, version.id)).status).toBe(403);
    // Even a leaked key is refused from another origin.
    expect(
      (await annotate({ origin: pageOrigin, "x-vorteo-review-key": key }, version.id)).status,
    ).toBe(403);
    // Same origin without a key, with a wrong key, and with no Origin header at all.
    expect((await annotate({ origin: baseUrl }, version.id)).status).toBe(401);
    expect(
      (await annotate({ origin: baseUrl, "x-vorteo-review-key": "wrong" }, version.id)).status,
    ).toBe(401);
    expect((await annotate({ "x-vorteo-review-key": key }, version.id)).status).toBe(403);
    // Same host and port but another scheme is a different origin.
    expect(
      (
        await annotate(
          { origin: baseUrl.replace("http:", "ftp:"), "x-vorteo-review-key": key },
          version.id,
        )
      ).status,
    ).toBe(403);
    expect(delivered).toHaveLength(0);
    expect((await store.getVersion(version.id))?.annotations).toHaveLength(0);

    const accepted = await annotate({ origin: baseUrl, "x-vorteo-review-key": key }, version.id);
    expect(accepted.status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.agentId).toBe("agent-1");
    expect(delivered[0]?.text).toContain("Preview feedback from the owner.");
    expect(delivered[0]?.text).toContain(version.id);
    expect((await store.getVersion(version.id))?.rating).toBe(4);
  });

  test("a pairing ticket works once, and only from the daemon origin", async () => {
    const ticket = store.mintTicket();
    const redeem = (origin: string) =>
      fetch(`${baseUrl}/api/previews/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ ticket }),
      });
    expect((await redeem("http://127.0.0.1:1")).status).toBe(403);
    expect((await redeem(baseUrl)).status).toBe(200);
    expect((await redeem(baseUrl)).status).toBe(403);
    expect(await store.redeemTicket(store.mintTicket(0), 10 * 60_000)).toBeNull();
    expect(await store.reviewOrigin()).toBe(baseUrl);
  });
});

describe("snapshots", () => {
  test("are frozen without links or environment files and served sandboxed", async () => {
    const version = await publishDeck();
    const entry = await fetch(`${baseUrl}/api/previews/snap/${version.id}/`);
    expect(entry.status).toBe(200);
    expect(entry.headers.get("content-security-policy")).toBe(SNAPSHOT_CSP);
    expect(await entry.text()).toContain("data-vorteo-review");
    for (const leaked of ["leak.txt", ".env.local", "..%2f..%2findex.json", "%2e%2e/index.json"]) {
      const response = await fetch(`${baseUrl}/api/previews/snap/${version.id}/${leaked}`);
      expect(response.status, leaked).toBeGreaterThanOrEqual(400);
    }
  });

  test("path resolution never leaves the snapshot", () => {
    const filesRoot = "/store/versions/abc/files";
    expect(resolveSnapshotPath(filesRoot, "assets/app.js")).toBe(`${filesRoot}/assets/app.js`);
    for (const escape of ["../x", "a/../../x", "%2e%2e/x", "a\\..\\x", "a%00b", "%zz"])
      expect(resolveSnapshotPath(filesRoot, escape), escape).toBeNull();
  });
});

test("a snapshot leaves out links, hard links and common credential files", async () => {
  const source = path.join(root, "site");
  await mkdir(path.join(source, "linked-dir-target"), { recursive: true });
  await writeFile(path.join(source, "index.html"), "<html><head></head><body>ok</body></html>");
  await writeFile(path.join(root, "secret.txt"), "private");
  // A hard link to a file outside the tree is a regular file by type; the link count gives it away.
  await link(path.join(root, "secret.txt"), path.join(source, "hard.txt"));
  await expect(
    store.publish({ title: "Site", kind: "web", lineage: "site", path: source }, { agentId: "a" }),
  ).rejects.toThrow(/not a plain file/);
  await rm(path.join(source, "hard.txt"));
  // A published root that is itself a link is refused, not followed to its target.
  await symlink(source, path.join(root, "site-link"));
  await expect(
    store.publish(
      { title: "Site", kind: "web", lineage: "site", path: path.join(root, "site-link") },
      { agentId: "a" },
    ),
  ).rejects.toThrow(/link or not/);
  // A directory that is really a link elsewhere is skipped, never walked.
  await symlink(root, path.join(source, "up"));
  for (const name of [".npmrc", "id_ed25519", "server.pem"])
    await writeFile(path.join(source, name), "credential");
  const version = await store.publish(
    { title: "Site", kind: "web", lineage: "site", path: source },
    { agentId: "a" },
  );
  for (const name of ["up/secret.txt", ".npmrc", "id_ed25519", "server.pem"]) {
    const response = await fetch(`${baseUrl}/api/previews/snap/${version.id}/${name}`);
    expect(response.status, name).toBe(404);
  }
});

test("live feedback reaches only the version the owner reviewed", async () => {
  const publish = (agentId: string) =>
    store.publish(
      { title: "Site", kind: "url", lineage: `live-${agentId}`, url: "https://host:32777/" },
      { agentId },
    );
  const reviewed = await publish("agent-first");
  // Another agent publishes the same address before the owner confirms.
  await publish("agent-second");
  const key = await pair();
  const send = (target: Record<string, string>) =>
    fetch(`${baseUrl}/api/previews/review/annotations`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl, "x-vorteo-review-key": key },
      body: JSON.stringify({ target, comment: "For the first version" }),
    });
  // An origin alone no longer selects a version, and a version must match its origin.
  expect((await send({ origin: "https://host:32777" })).status).toBe(400);
  expect((await send({ origin: "https://other:1", versionId: reviewed.id })).status).toBe(400);
  expect(delivered).toHaveLength(0);
  expect((await send({ origin: "https://host:32777", versionId: reviewed.id })).status).toBe(200);
  expect(delivered.map((message) => message.agentId)).toEqual(["agent-first"]);
});

test("the comment frame may be embedded by a reserved preview origin on another hostname", async () => {
  const frame = await fetch(`${baseUrl}/api/previews/frame`);
  const policy = frame.headers.get("content-security-policy") ?? "";
  const ancestors = policy.slice(policy.indexOf("frame-ancestors"));
  expect(ancestors).toContain("https://previews.example.ts.net:32780");
  // Anything that is not a plain https origin never reaches the header.
  expect(ancestors).not.toContain("javascript");
  // No hostname-wide allowance: an unreserved port on the daemon's own host cannot embed it.
  expect(ancestors).not.toContain(":*");
  const pairing = await fetch(`${baseUrl}/api/previews/pair`);
  expect(pairing.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(await pairing.text()).toContain(
    'data-preview-origins="https://previews.example.ts.net:32780"',
  );
});

test("thumbnails may load only their own snapshot", () => {
  const prefix = "http://127.0.0.1:6771/api/previews/snap/abcDEF0123456789abcd/";
  expect(isAllowedThumbnailRequest(`${prefix}index.html?bare=1`, prefix)).toBe(true);
  expect(isAllowedThumbnailRequest("data:image/png;base64,AA==", prefix)).toBe(true);
  for (const blocked of [
    "http://127.0.0.1:6771/api/status",
    "http://127.0.0.1:6771/api/previews/snap/otherVersion0123456789/index.html",
    `${prefix}../otherVersion0123456789/index.html`,
    `${prefix}%2e%2e/%2e%2e/review-origin`,
    "http://127.0.0.1:9999/api/previews/snap/abcDEF0123456789abcd/",
    "http://user@127.0.0.1:6771/api/previews/snap/abcDEF0123456789abcd/",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1/",
    "https://example.com/",
    "file:///etc/passwd",
    "ws://127.0.0.1:6771/ws",
  ])
    expect(isAllowedThumbnailRequest(blocked, prefix), blocked).toBe(false);
});

test("a live link is never rendered to a thumbnail", async () => {
  let rendered = 0;
  const service = new PreviewsService({
    store,
    describeAgent: () => null,
    onChanged: () => undefined,
    renderThumbnail: async () => {
      rendered += 1;
    },
    loopbackBaseUrl: () => "http://127.0.0.1:1",
    warn: () => undefined,
  });
  await service.publish(
    { title: "Live", kind: "url", lineage: "live", url: "http://127.0.0.1:8080/private" },
    "agent-1",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(rendered).toBe(0);
});

test("previews stay inside the workspace they were published in", async () => {
  const workspaces: Record<string, string | undefined> = {
    "agent-a1": "wks_a",
    "agent-a2": "wks_a",
    "agent-b": "wks_b",
    "agent-loose": undefined,
  };
  const service = new PreviewsService({
    store,
    describeAgent: (agentId) => ({ workspaceId: workspaces[agentId] }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const publish = (agentId: string) =>
    service.publish({ title: "Site", kind: "url", lineage: "site", url: "https://h:1/" }, agentId);
  const a1 = await publish("agent-a1");
  const a2 = await publish("agent-a2");
  const b = await publish("agent-b");
  const loose = await publish("agent-loose");
  // The same lineage key is a separate entry, numbered separately, in each workspace.
  expect([a1.number, a2.number, b.number, loose.number]).toEqual([1, 2, 1, 1]);
  const ids = async (agentId: string) =>
    (await service.galleryFor(agentId)).versions.map((version) => version.id);
  expect(await ids("agent-a2")).toEqual([a1.id, a2.id]);
  expect(await ids("agent-b")).toEqual([b.id]);
  // A thread without a workspace sees its own previews and nothing else.
  expect(await ids("agent-loose")).toEqual([loose.id]);
  expect(await ids("agent-unknown")).toEqual([]);
  // Neither the owner's actions from one workspace's card nor an agent's feedback tool
  // reach another workspace's preview.
  await expect(
    service.act({ kind: "rate", versionId: b.id, rating: 5 }, "agent-a1"),
  ).rejects.toThrow(/not in this workspace/);
  expect((await store.getVersion(b.id))?.rating).toBeNull();
  const rated = await service.act({ kind: "rate", versionId: a1.id, rating: 4 }, "agent-a2");
  expect(rated.gallery.versions.map((version) => version.id)).toEqual([a1.id, a2.id]);
  const feedback = (await service.feedback({}, "agent-b")) as { versions: { versionId: string }[] };
  expect(feedback.versions.map((version) => version.versionId)).toEqual([b.id]);
});

test("an unloaded thread keeps its saved artifact scope when storage reopens", async () => {
  const storagePath = path.join(root, "threads");
  const previousStorage = new AgentStorage(storagePath, createTestLogger());
  const description = new Map([
    ["a1", { title: "Author", workspaceId: "wks_a" }],
    ["a2", { title: "Reviewer", workspaceId: "wks_a" }],
    ["b1", { title: "Other author", workspaceId: "wks_b" }],
  ]);
  const time = "2026-12-01T00:00:00.000Z";
  for (const [id, thread] of description) {
    await previousStorage.upsert({
      id,
      ...thread,
      cwd: root,
      provider: "codex",
      createdAt: time,
      updatedAt: time,
      labels: {},
      lastStatus: "closed",
    });
  }

  const options = {
    store,
    describeAgent: (id: string) => description.get(id) ?? null,
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  };
  const previous = new PreviewsService(options);
  const html = path.join(root, "deck.html");
  await writeFile(html, "<h1>Welcome</h1>");
  const deck = { title: "Deck", kind: "deck", lineage: "deck", path: html } as const;
  const a = await previous.publish(deck, "a1");
  const b = await previous.publish(deck, "b1");

  const storage = new AgentStorage(storagePath, createTestLogger());
  await storage.initialize();
  const service = new PreviewsService({
    ...options,
    store: new PreviewStore(path.join(root, "store")),
    describeAgent: () => null,
    describeStoredAgent: (id) => storage.getLoadedRecord(id),
  });
  const ids = async (id: string) => (await service.galleryFor(id)).versions.map((v) => v.id);

  expect(await ids("a2")).toEqual([a.id]);
  expect(await ids("b1")).toEqual([b.id]);
  const next = await service.publish(deck, "a2");
  expect(next).toMatchObject({ workspaceId: "wks_a", number: 2, agentTitle: "Reviewer" });
  expect(await ids("a1")).toEqual([a.id, next.id]);
  expect(await ids("b1")).toEqual([b.id]);

  await expect(service.act({ kind: "remove", versionId: b.id }, "a2")).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(service.removeArtifact({ versionId: b.id }, "a2")).rejects.toMatchObject({
    code: "not_found",
  });
  await service.act({ kind: "remove", versionId: next.id }, "a2");
  expect(await ids("a1")).toEqual([a.id]);
  expect(await ids("b1")).toEqual([b.id]);
  await service.publish(deck, "a2");
  expect(await service.clearArtifacts({ scope: "thread" }, "a2")).toEqual({ removed: 1 });
  expect(await ids("a1")).toEqual([a.id]);
  expect(await ids("b1")).toEqual([b.id]);
  await service.act({ kind: "clear", scope: "workspace" }, "a2");
  expect(await ids("a1")).toEqual([]);
  expect(await ids("b1")).toEqual([b.id]);

  await service.publish(deck, "a1");
  expect(await service.removeArtifact({ lineage: "deck" }, "a2")).toEqual({ removed: 1 });
  expect(await ids("b1")).toEqual([b.id]);
  await service.publish(deck, "a1");
  expect(await service.clearArtifacts({ scope: "workspace" }, "a2")).toEqual({ removed: 1 });
  expect(await ids("b1")).toEqual([b.id]);
});

test("a moved thread's artifacts go with it and come back when it moves back", async () => {
  const source = path.join(root, "page");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "index.html"), "<html><body>Page</body></html>");
  async function publish(lineage: string, agentId: string, workspaceId: string) {
    await store.publish(
      { title: lineage, kind: "web", lineage, path: source },
      { agentId, workspaceId },
    );
  }
  async function placement() {
    const { versions } = await store.gallery();
    return versions.map((v) => `${v.agentId} ${v.lineage} ${v.workspaceId}`).sort();
  }
  await publish("report", "mover", "wks_a");
  await publish("shared-name", "mover", "wks_a");
  await publish("notes", "stayer", "wks_a");
  await publish("shared-name", "resident", "wks_b");
  const before = await store.gallery();

  const outcome = await store.moveAuthor("mover", "wks_b");

  expect(outcome).toEqual({ moved: 1, stayed: 1 });
  expect(await placement()).toEqual([
    "mover report wks_b",
    "mover shared-name wks_a",
    "resident shared-name wks_b",
    "stayer notes wks_a",
  ]);

  await store.moveAuthor("mover", "wks_a");

  const after = await store.gallery();
  expect({ versions: after.versions, variantSets: after.variantSets }).toEqual({
    versions: before.versions,
    variantSets: before.variantSets,
  });

  // A retry must also keep lineages separate when the same author published in both places.
  await publish("report", "mover", "wks_b");
  expect(await store.moveAuthor("mover", "wks_b")).toEqual({ moved: 0, stayed: 2 });
  expect(await store.moveAuthor("mover", "wks_c")).toEqual({ moved: 2, stayed: 1 });
  const reports = (await store.gallery()).versions.filter(
    (version) => version.lineage === "report",
  );
  expect(reports.map(({ workspaceId }) => workspaceId)).toContain("wks_c");
  expect(new Set(reports.map(({ workspaceId }) => workspaceId)).size).toBe(2);
});

test("retention removes only old versions the owner never touched", () => {
  const version = (number: number, extra: Partial<PreviewVersion> = {}): PreviewVersion => ({
    id: `version-${String(number).padStart(12, "0")}`,
    lineage: "deck",
    number,
    title: "Deck",
    kind: "deck",
    createdAt: new Date(number * 1000).toISOString(),
    agentId: "agent-1",
    sizeBytes: 1,
    hasThumbnail: false,
    rating: null,
    approved: false,
    annotations: [],
    ...extra,
  });
  const versions = Array.from({ length: KEEP_UNRATED_PER_LINEAGE + 4 }, (_, index) =>
    version(index + 1),
  );
  versions[0] = version(1, { rating: 2 });
  versions[1] = version(2, { approved: true });
  versions[2] = version(3, { variantSetId: "deck:fonts" });
  const variantSets = [
    {
      id: "deck:fonts",
      title: "Fonts",
      versionIds: [versions[2]!.id],
      winnerVersionId: null,
      reason: null,
      pickedAt: null,
    },
  ];
  // Twelve versions; three protected, the newest always kept, seven more unrated kept.
  expect(selectPrunable({ versions, variantSets })).toEqual([versions[3]!.id]);
});

test("question media freezes privately outside the artifacts gallery and serves over HTTP", async () => {
  const img = path.join(root, "choice-a.png");
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await writeFile(img, pngHeader);
  const frozen = await store.freezeQuestionMedia(img);
  expect(frozen.id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  expect(frozen.mimeType).toBe("image/png");
  // Question media never appears in the Artifacts gallery.
  expect((await store.gallery()).versions).toHaveLength(0);
  // Served cleanly via the question-media route.
  const response = await fetch(`${baseUrl}/api/previews/question-media/${frozen.id}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(pngHeader);
  const clip = path.join(root, "sample.mp3");
  await writeFile(clip, Buffer.from("abcdef"));
  const media = await store.freezeQuestionMedia(clip);
  const url = baseUrl + "/api/previews/question-media/" + media.id;
  const metadata = await fetch(url, { method: "HEAD" });
  expect(metadata.headers.get("X-Vorteo-Filename")).toBe("sample.mp3");
  const range = await fetch(url, { headers: { Range: "bytes=2-4" } });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe("cde");
  await writeFile(clip, "changed");
  expect((await fetch(url)).status).toBe(410);
  const missing = await fetch(baseUrl + "/api/previews/question-media/not-a-valid-media-token");
  expect(missing.status).toBe(404);
});

test("artifact removal, bulk clearing, and global live preview listing work cleanly", async () => {
  const service = new PreviewsService({
    store,
    describeAgent: (agentId) => ({
      workspaceId: agentId.startsWith("a") ? "wks_a" : "wks_b",
    }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const html = path.join(root, "deck.html");
  await writeFile(html, "<h1>Deck</h1>");
  await service.publish(
    { title: "Deck", description: "Quarterly slides", kind: "deck", lineage: "deck", path: html },
    "a1",
  );
  await service.publish(
    { title: "Deck", description: "Updated slides", kind: "deck", lineage: "deck", path: html },
    "a1",
  );
  const liveA = await service.publish(
    {
      title: "App Preview",
      description: "Main storefront live server",
      kind: "url",
      lineage: "live-app",
      url: "https://preview-a.example.ts.net:8443",
    },
    "a1",
  );
  await service.publish(
    {
      title: "Docs Preview",
      description: "Docs live server",
      kind: "url",
      lineage: "live-docs",
      url: "https://preview-b.example.ts.net:8444",
    },
    "b1",
  );

  // Global live URLs list only kind=url across workspaces, never frozen snapshots.
  const globalLive = await service.globalLiveUrls();
  expect(globalLive.versions.map((v) => v.title).sort()).toEqual(["App Preview", "Docs Preview"]);
  expect(liveA.description).toBe("Main storefront live server");

  // Bulk clear removes frozen artifacts in scope while preserving live URLs by default.
  const cleared = await service.act({ kind: "clear", scope: "thread" }, "a1");
  expect(cleared.gallery.versions.map((v) => v.id)).toEqual([liveA.id]);

  // Removing by url removes the destroyed live preview row cleanly.
  const removed = await service.removeArtifact(
    { url: "https://preview-a.example.ts.net:8443/some/path" },
    "a1",
  );
  expect(removed.removed).toBe(1);
  expect((await service.galleryFor("a1")).versions).toHaveLength(0);
});

test("publishing hands the agent a link it can write in its reply", async () => {
  const service = new PreviewsService({
    store,
    describeAgent: () => ({ workspaceId: "wks_a" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const publish = createPreviewTools(service, "agent-1").find(
    (tool) => tool.name === "publish_artifact",
  )!;
  const html = path.join(root, "mock.html");
  await writeFile(html, "<h1>Mock</h1>");
  const result = await publish.handler(
    {
      title: "Settings mock [v2]",
      kind: "web",
      lineage: "settings",
      path: html,
    },
    {},
  );
  const value = result.structuredContent as Record<string, string>;
  // The link names the version, not an address, so the app resolves it wherever it runs.
  expect(value.link).toBe(`vorteo-artifact:${value.versionId}`);
  expect(value.markdown).toBe(`[Settings mock \\[v2\\]](${value.link})`);
  expect(value.next).toContain(value.markdown);
  expect(value.link).not.toContain("127.0.0.1");
});

test("kind url with thumbnailPath freezes the thumbnail, serves /thumb, and blocks /snap", async () => {
  const localService = new PreviewsService({
    store,
    describeAgent: () => ({ workspaceId: "wks_a" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const thumbFile = path.join(root, "live-thumb.png");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  await writeFile(thumbFile, pngBytes);
  const notAnImage = path.join(root, "notes.txt");
  await writeFile(notAnImage, "plain text");

  const version = await localService.publish(
    {
      title: "App with Thumb",
      description: "Live dev server",
      kind: "url",
      lineage: "live-thumb",
      url: "https://preview.example.ts.net:44444/",
      thumbnailPath: thumbFile,
    },
    "a1",
  );
  expect(version.hasThumbnail).toBe(true);
  expect(version.sizeBytes).toBe(pngBytes.length);

  const thumbRes = await fetch(`${baseUrl}/api/previews/thumb/${version.id}`);
  expect(thumbRes.status).toBe(200);
  expect(thumbRes.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await thumbRes.arrayBuffer())).toEqual(pngBytes);

  const snapRes = await fetch(`${baseUrl}/api/previews/snap/${version.id}/`);
  expect(snapRes.status).toBe(404);

  await expect(
    localService.publish(
      {
        title: "Bad Thumb",
        kind: "url",
        lineage: "live-bad-thumb",
        url: "https://preview.example.ts.net:44445/",
        thumbnailPath: notAnImage,
      },
      "a1",
    ),
  ).rejects.toThrow();
});

test("global owner delete removes artifacts across workspaces even when authoring threads are unloaded or deleted", async () => {
  const workspaces: Record<string, string | undefined> = {
    a1: "wks_a",
    b1: "wks_b",
  };
  const service = new PreviewsService({
    store,
    describeAgent: (agentId) => (workspaces[agentId] ? { workspaceId: workspaces[agentId] } : null),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const aV1 = await service.publish(
    {
      title: "Preview A v1",
      kind: "url",
      lineage: "shared-slug",
      url: "https://h:32768/",
    },
    "a1",
  );
  const aV2 = await service.publish(
    {
      title: "Preview A v2",
      kind: "url",
      lineage: "shared-slug",
      url: "https://h:32768/",
    },
    "a1",
  );
  const bV1 = await service.publish(
    {
      title: "Preview B v1",
      kind: "url",
      lineage: "shared-slug",
      url: "https://h:32769/",
    },
    "b1",
  );

  // Simulate both authoring threads being unloaded/purged (e.g. multi-day-old previews).
  delete workspaces.a1;
  delete workspaces.b1;

  // Mismatched versionId and lineage is refused without modifying either lineage.
  const otherInA = await service.publish(
    {
      title: "Sibling A",
      kind: "url",
      lineage: "other-slug",
      url: "https://h:32771/",
    },
    "a1",
  );
  await expect(
    service.actGlobal({ kind: "removeLineage", lineage: "other-slug", versionId: aV2.id }),
  ).rejects.toThrow(/does not match/);
  expect(await store.getVersion(otherInA.id)).not.toBeNull();
  expect(await store.getVersion(aV2.id)).not.toBeNull();

  // Global lineage delete uses versionId to scope strictly to wks_a, leaving wks_b intact.
  const afterGlobal = await service.actGlobal({
    kind: "removeLineage",
    lineage: "shared-slug",
    versionId: aV2.id,
  });
  expect(afterGlobal.gallery.versions.map((v) => v.id)).toEqual([bV1.id, otherInA.id]);
  expect(await store.getVersion(aV1.id)).toBeNull();
  expect(await store.getVersion(aV2.id)).toBeNull();

  // Global lineage delete without versionId is refused so sibling workspaces cannot collide.
  await expect(
    service.actGlobal({ kind: "removeLineage", lineage: "shared-slug" }),
  ).rejects.toThrow(/versionId/);

  // Without explicit owner fallback authorization, unloaded-author cross-scope delete is refused.
  await expect(
    service.act({ kind: "removeLineage", lineage: "shared-slug" }, "b1"),
  ).rejects.toThrow(/not in this workspace/);
  expect(await store.getVersion(bV1.id)).not.toBeNull();

  // With authenticated owner fallback authorization, legacy clients can delete unloaded-author artifacts.
  await service.act({ kind: "removeLineage", lineage: "shared-slug" }, "b1", {
    allowUnloadedAuthorFallback: true,
  });
  expect(await store.getVersion(bV1.id)).toBeNull();
  expect(await store.getVersion(otherInA.id)).not.toBeNull();
  await service.actGlobal({ kind: "remove", versionId: otherInA.id });
  expect((await service.globalLiveUrls()).versions).toHaveLength(0);

  // removeWorkspaceLiveUrls cleans only url artifacts in the archived workspace.
  workspaces.a1 = "wks_a";
  const html = path.join(root, "keep.html");
  await writeFile(html, "<p>keep</p>");
  await service.publish(
    { title: "Live A", kind: "url", lineage: "live", url: "https://h:32770/" },
    "a1",
  );
  const snapA = await service.publish(
    { title: "Snap A", kind: "web", lineage: "snap", path: html },
    "a1",
  );
  expect(await service.removeWorkspaceLiveUrls("wks_a")).toBe(1);
  expect((await service.galleryFor("a1")).versions.map((v) => v.id)).toEqual([snapA.id]);
});

test("question-media serves non-raster and spoofed files as sandboxed downloads while raster images stay inline", async () => {
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const svgBytes = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

  const savedPng = await store.freezeQuestionAnswerFile(pngBytes, "image/png", "photo.png");
  const savedSvg = await store.freezeQuestionAnswerFile(svgBytes, "image/png", "spoofed.png");
  const savedPdf = await store.freezeQuestionAnswerFile(pdfBytes, "application/pdf", "spec.pdf");

  const pngRes = await fetch(`${baseUrl}/api/previews/question-media/${savedPng.id}`);
  expect(pngRes.status).toBe(200);
  expect(pngRes.headers.get("content-type")).toBe("image/png");
  expect(pngRes.headers.get("content-disposition")).toBeNull();
  expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");

  const svgRes = await fetch(`${baseUrl}/api/previews/question-media/${savedSvg.id}`);
  expect(svgRes.status).toBe(200);
  expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
  expect(svgRes.headers.get("content-disposition")).toBe('attachment; filename="spoofed.png"');
  expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");

  const pdfRes = await fetch(`${baseUrl}/api/previews/question-media/${savedPdf.id}`);
  expect(pdfRes.status).toBe(200);
  expect(pdfRes.headers.get("content-type")).toBe("application/octet-stream");
  expect(pdfRes.headers.get("content-disposition")).toBe('attachment; filename="spec.pdf"');
  expect(pdfRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(pdfRes.headers.get("x-content-type-options")).toBe("nosniff");
});

test("archive and restore actions mark archivedAt non-destructively without deleting snapshots", async () => {
  const service = new PreviewsService({
    store,
    describeAgent: () => ({ workspaceId: "wks_archive" }),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const html = path.join(root, "deck.html");
  await writeFile(html, "<h1>Deck</h1>", "utf8");
  const version = await service.publish(
    { title: "Pitch Deck", kind: "deck", lineage: "pitch-deck", path: html },
    "agent-1",
  );

  const archived = await service.act(
    { kind: "archive", scope: "lineage", lineage: "pitch-deck", archived: true },
    "agent-1",
  );
  const archivedVersion = archived.gallery.versions.find((v) => v.id === version.id);
  expect(archivedVersion?.archivedAt).toBeTruthy();

  const restored = await service.act(
    { kind: "archive", scope: "lineage", lineage: "pitch-deck", archived: false },
    "agent-1",
  );
  const restoredVersion = restored.gallery.versions.find((v) => v.id === version.id);
  expect(restoredVersion?.archivedAt).toBeUndefined();
});

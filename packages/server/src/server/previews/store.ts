import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PreviewGallerySchema,
  PreviewVariantSetSchema,
  PreviewVersionSchema,
  type PreviewAnnotation,
  type PreviewGallery,
  type PreviewKind,
  type PreviewSelection,
  type PreviewVariantSet,
  type PreviewVersion,
  type PublishPreviewInput,
} from "@getpaseo/protocol/previews";
import { mediaIdentity } from "../file-download/media.js";
import {
  clipMime,
  isAllowedQuestionAnswerImageMime,
  isModel3dMime,
  model3dMime,
  QuestionMediaIdSchema,
} from "@getpaseo/protocol/agent-questions";
import { z } from "zod";

/** A snapshot larger than this is refused rather than silently truncated. */
export const MAX_SNAPSHOT_BYTES = 300 * 1024 * 1024;
export const MAX_SNAPSHOT_FILES = 10_000;
/** How long one snapshot copy may run before it is stopped. */
const COPY_DEADLINE_MS = 60_000;
/** Unprotected versions kept per artifact before the oldest are pruned. */
export const KEEP_UNRATED_PER_LINEAGE = 8;
const MAX_REVIEW_KEYS = 20;
const QUESTION_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const QUESTION_MODEL_MAX_BYTES = 50 * 1024 * 1024;
const MAX_GLTF_JSON_BYTES = 50 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg"]);
const MODEL_3D_EXTENSIONS = new Set([".glb", ".gltf"]);
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};
const GLB_MAGIC = Buffer.from("glTF", "ascii");

const IndexSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  versions: z.array(PreviewVersionSchema),
  variantSets: z.array(PreviewVariantSetSchema),
  /** SHA-256 of each paired browser's review key. The keys themselves are never stored. */
  reviewKeys: z.array(z.object({ hash: z.string(), createdAt: z.string() })).default([]),
  /** The daemon's address as the owner's browser reaches it, learned at pairing. */
  reviewOrigin: z.string().optional(),
});
type Index = z.infer<typeof IndexSchema>;

export class PreviewError extends Error {
  constructor(
    public readonly code: "invalid" | "not_found" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "PreviewError";
  }
}

/** How many of a moved thread's artifact versions went with it, and how many stayed. */
export interface PreviewsMoved {
  moved: number;
  stayed: number;
}

export interface PreviewAuthor {
  agentId: string;
  agentTitle?: string;
  workspaceId?: string;
}

function emptyIndex(): Index {
  return { version: 1, revision: 0, versions: [], variantSets: [], reviewKeys: [] };
}

function newVersionId(): string {
  return randomBytes(18).toString("base64url");
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Resolve a URL path inside a snapshot directory. Returns null for anything that could
 * leave it. Snapshots never contain symlinks, so a lexical check is sufficient; the
 * caller still opens the file without following links.
 */
export function resolveSnapshotPath(filesRoot: string, requestPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const segments = decoded.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const resolved = path.resolve(filesRoot, ...segments);
  if (resolved !== filesRoot && !resolved.startsWith(filesRoot + path.sep)) return null;
  return resolved;
}

/**
 * Where a version belongs. Previews are specific to the workspace they were published in;
 * a thread without a workspace keeps its previews to itself. Lineage keys, version numbers
 * and variant sets are all counted inside one scope, so two workspaces that both publish
 * "deck" never share an entry.
 */
export function previewScope(version: Pick<PreviewVersion, "workspaceId" | "agentId">): string {
  return version.workspaceId ? `workspace:${version.workspaceId}` : `agent:${version.agentId}`;
}

/** A version the retention sweep must never delete. */
function isProtected(version: PreviewVersion, index: Index): boolean {
  if (version.rating !== null || version.approved || version.annotations.length > 0) return true;
  // Options in a variant set stay comparable until the owner has picked, and the winner stays.
  const set = index.variantSets.find((candidate) => candidate.id === version.variantSetId);
  if (set && (set.winnerVersionId === null || set.winnerVersionId === version.id)) return true;
  return false;
}

/** Version ids the retention rule removes: old unprotected versions beyond the kept count. */
export function selectPrunable(index: Pick<Index, "versions" | "variantSets">): string[] {
  const full = { ...emptyIndex(), ...index };
  const byLineage = new Map<string, PreviewVersion[]>();
  for (const version of full.versions) {
    const key = `${previewScope(version)}\n${version.lineage}`;
    const list = byLineage.get(key) ?? [];
    list.push(version);
    byLineage.set(key, list);
  }
  const prunable: string[] = [];
  for (const versions of byLineage.values()) {
    const newestFirst = [...versions].sort((a, b) => b.number - a.number);
    // The newest version is what the gallery shows, so it always stays.
    const candidates = newestFirst.slice(1).filter((version) => !isProtected(version, full));
    prunable.push(...candidates.slice(KEEP_UNRATED_PER_LINEAGE - 1).map((version) => version.id));
  }
  return prunable;
}

const ANSWER_IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

function isAvifSignature(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") return false;
  const boxSize = Math.min(bytes.readUInt32BE(0) || bytes.length, bytes.length, 64);
  const major = bytes.subarray(8, 12).toString("ascii");
  if (major === "avif" || major === "avis") return true;
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    const brand = bytes.subarray(offset, offset + 4).toString("ascii");
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

/** Sniffs magic bytes for raster image types allowed in owner question answers (never SVG). */
export function detectRasterImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return "image/jpeg";
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return isAvifSignature(bytes) ? "image/avif" : null;
}

/** Validates .glb binary header (magic "glTF" + version 2) or .gltf JSON with an asset version. */
export function detectModel3dMime(
  bytes: Buffer,
  extension: string,
): "model/gltf-binary" | "model/gltf+json" | null {
  const ext = extension.toLowerCase();
  if (ext === ".glb") {
    if (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).equals(GLB_MAGIC) &&
      bytes.readUInt32LE(4) === 2
    ) {
      return "model/gltf-binary";
    }
    return null;
  }
  if (ext === ".gltf") {
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as { asset?: { version?: unknown } };
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.asset &&
        typeof parsed.asset === "object" &&
        typeof parsed.asset.version === "string" &&
        parsed.asset.version.trim().length > 0
      ) {
        return "model/gltf+json";
      }
    } catch {
      return null;
    }
  }
  return null;
}

function safeAnswerFileEntry(fileName: string): string {
  const rawExt = path.extname(fileName);
  const safeExt = /^[.][A-Za-z0-9]{1,16}$/.test(rawExt) ? rawExt.toLowerCase() : "";
  const rawStem = path.basename(fileName, rawExt);
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return `${cleaned || "attachment"}${safeExt}`;
}

function safeAnswerImageEntry(fileName: string, mimeType: string): string {
  const ext = ANSWER_IMAGE_EXT_BY_MIME[mimeType] ?? ".png";
  const rawStem = path.basename(fileName, path.extname(fileName));
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return `${cleaned || "image"}${ext}`;
}

/** A photo frozen into private question media for an owner's answer. */
export interface FrozenAnswerImage {
  id: string;
  mimeType: string;
  sha256: string;
  size: number;
}

export class PreviewStore {
  private index: Index | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  /** One-time pairing tickets. In memory on purpose: a restart simply expires them. */
  private readonly tickets = new Map<string, number>();

  constructor(private readonly root: string) {}

  private indexPath(): string {
    return path.join(this.root, "index.json");
  }

  versionDir(versionId: string): string {
    return path.join(this.root, "versions", versionId);
  }

  filesDir(versionId: string): string {
    return path.join(this.versionDir(versionId), "files");
  }

  thumbnailPath(versionId: string): string {
    return path.join(this.versionDir(versionId), "thumbnail.png");
  }

  questionMediaDir(mediaId: string): string {
    return path.join(this.root, "question-media", mediaId);
  }

  private async freezeQuestionClipMedia(
    source: string,
    mediaDir: string,
    mime: string,
  ): Promise<{ id: string; mimeType: string; sha256: string }> {
    const parent = await statSourceOrInvalid(path.dirname(source));
    const stat = await statSourceOrInvalid(source);
    if (!parent.isDirectory() || !stat.isFile() || stat.nlink !== 1) {
      throw new PreviewError("invalid", "Choose a regular audio or video file.");
    }
    const identity = mediaIdentity(stat);
    const sha256 = createHash("sha256")
      .update(JSON.stringify([source, identity]))
      .digest("hex");
    await fs.writeFile(
      path.join(mediaDir, "meta.json"),
      JSON.stringify({ source, identity, sha256 }),
      { mode: 0o600 },
    );
    return { id: path.basename(mediaDir), mimeType: mime, sha256 };
  }

  private async freezeQuestionModelMedia(
    source: string,
    mediaDir: string,
    destination: string,
  ): Promise<{ id: string; mimeType: string; sha256: string }> {
    const srcStat = await statSourceOrInvalid(source);
    if (!srcStat.isFile()) {
      throw new PreviewError(
        "invalid",
        "Question media path must point to a single .glb or .gltf model file.",
      );
    }
    if (srcStat.size > QUESTION_MODEL_MAX_BYTES) {
      throw new PreviewError("too_large", "Question 3D models must be 50 MB or smaller.");
    }
    const copied = await copySnapshot(source, destination);
    if (!copied.entry) {
      throw new PreviewError(
        "invalid",
        "Question media path must point to a single .glb or .gltf model file.",
      );
    }
    const frozenFile = resolveSnapshotPath(destination, copied.entry);
    if (!frozenFile) {
      throw new PreviewError("invalid", "Could not resolve copied 3D model file.");
    }
    const frozenStat = await fs.stat(frozenFile);
    if (frozenStat.size > QUESTION_MODEL_MAX_BYTES) {
      throw new PreviewError("too_large", "Question 3D models must be 50 MB or smaller.");
    }
    const detected = await validateModel3dFile(frozenFile, path.extname(copied.entry));
    if (!detected) {
      throw new PreviewError(
        "invalid",
        "Attached 3D model must be a valid binary glTF 2.0 (.glb) or .gltf JSON file.",
      );
    }
    const sha256 = await hashFileSha256(frozenFile);
    await fs.writeFile(
      path.join(mediaDir, "meta.json"),
      JSON.stringify({ entry: copied.entry, mimeType: detected, sha256, inlineSafe: true }),
      { mode: 0o600 },
    );
    return { id: path.basename(mediaDir), mimeType: detected, sha256 };
  }

  private async freezeQuestionImageMedia(
    source: string,
    mediaDir: string,
    destination: string,
  ): Promise<{ id: string; mimeType: string; sha256: string }> {
    const srcStat = await statSourceOrInvalid(source);
    if (srcStat.isFile() && srcStat.size > QUESTION_MEDIA_MAX_BYTES) {
      throw new PreviewError("too_large", "Question media images must be 25 MB or smaller.");
    }
    const copied = await copySnapshot(source, destination);
    if (!copied.entry) {
      throw new PreviewError(
        "invalid",
        "Question media path must point to a single image file, not a directory.",
      );
    }
    assertKindMatches("image", copied.entry);
    const frozenFile = resolveSnapshotPath(destination, copied.entry);
    if (!frozenFile) {
      throw new PreviewError("invalid", "Could not resolve copied question media file.");
    }
    const frozenStat = await fs.stat(frozenFile);
    if (frozenStat.size > QUESTION_MEDIA_MAX_BYTES) {
      throw new PreviewError("too_large", "Question media images must be 25 MB or smaller.");
    }
    const sha256 = await hashFileSha256(frozenFile);
    const mimeType =
      IMAGE_MIME_BY_EXT[path.extname(copied.entry).toLowerCase()] ?? "application/octet-stream";
    await fs.writeFile(
      path.join(mediaDir, "meta.json"),
      JSON.stringify({ entry: copied.entry, mimeType, sha256 }),
      { mode: 0o600 },
    );
    return { id: path.basename(mediaDir), mimeType, sha256 };
  }

  /**
   * Freeze one image file privately for a question option. Stored outside the Artifacts
   * gallery index so decision comparisons never clutter the Artifacts card.
   */
  async freezeQuestionMedia(
    sourcePath: string,
  ): Promise<{ id: string; mimeType: string; sha256: string }> {
    if (!sourcePath || !path.isAbsolute(sourcePath))
      throw new PreviewError("invalid", "Question media path must be an absolute image file path.");
    const source = path.resolve(sourcePath);
    const id = newVersionId();
    const mediaDir = this.questionMediaDir(id);
    const destination = path.join(mediaDir, "files");
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    try {
      const mime = clipMime(source);
      if (mime) return await this.freezeQuestionClipMedia(source, mediaDir, mime);
      if (model3dMime(source))
        return await this.freezeQuestionModelMedia(source, mediaDir, destination);
      return await this.freezeQuestionImageMedia(source, mediaDir, destination);
    } catch (error) {
      await fs.rm(mediaDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Freeze verified raster image bytes uploaded by the owner for a question answer.
   * Rejects SVG and spoofed/mismatched MIME headers by checking magic bytes against the
   * raster allowlist before writing into private question-media storage; a failed write
   * removes the partial directory.
   */
  async freezeQuestionAnswerImage(
    bytes: Buffer,
    declaredMimeType: string,
    fileName: string,
  ): Promise<FrozenAnswerImage> {
    if (bytes.length === 0) throw new PreviewError("invalid", "Attached image file is empty.");
    if (bytes.length > QUESTION_MEDIA_MAX_BYTES)
      throw new PreviewError("too_large", "Question answer images must be 25 MB or smaller.");
    const normalizedDeclared = declaredMimeType.trim().toLowerCase();
    if (!isAllowedQuestionAnswerImageMime(normalizedDeclared)) {
      throw new PreviewError(
        "invalid",
        "Only PNG, JPEG, GIF, WebP, and AVIF images can be attached to question answers.",
      );
    }
    const detectedMime = detectRasterImageMime(bytes);
    if (!detectedMime || detectedMime !== normalizedDeclared) {
      throw new PreviewError(
        "invalid",
        "Attached image contents do not match an allowed raster image format.",
      );
    }
    const id = newVersionId();
    const mediaDir = this.questionMediaDir(id);
    const destination = path.join(mediaDir, "files");
    const entry = safeAnswerImageEntry(fileName, detectedMime);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(path.join(destination, entry), bytes, { mode: 0o600 });
      await fs.writeFile(
        path.join(mediaDir, "meta.json"),
        JSON.stringify({ entry, mimeType: detectedMime, sha256, inlineSafe: true }),
        { mode: 0o600 },
      );
      return { id, mimeType: detectedMime, sha256, size: bytes.length };
    } catch (error) {
      await fs.rm(mediaDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Freeze any owner-uploaded file for a question answer without size caps. Verified raster images
   * are marked `inlineSafe: true` and normalized to their sniffed MIME type; all other files (PDF,
   * video, audio, archives, text, SVG, etc.) are stored with `inlineSafe: false` so the HTTP route
   * always serves them as sandboxed downloads (`Content-Disposition: attachment`).
   */
  async freezeQuestionAnswerFile(
    bytes: Buffer,
    declaredMimeType: string,
    fileName: string,
  ): Promise<FrozenAnswerImage> {
    if (bytes.length === 0) throw new PreviewError("invalid", "Attached file is empty.");
    const normalizedDeclared = declaredMimeType.trim().toLowerCase() || "application/octet-stream";
    const detectedRaster = detectRasterImageMime(bytes);
    const inlineSafe = detectedRaster !== null;
    // Never let non-raster bytes (for example SVG/HTML) keep a spoofed raster image MIME type.
    const mimeType =
      detectedRaster ??
      (isAllowedQuestionAnswerImageMime(normalizedDeclared)
        ? "application/octet-stream"
        : normalizedDeclared.slice(0, 200));
    const id = newVersionId();
    const mediaDir = this.questionMediaDir(id);
    const destination = path.join(mediaDir, "files");
    const entry = detectedRaster
      ? safeAnswerImageEntry(fileName, detectedRaster)
      : safeAnswerFileEntry(fileName);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(path.join(destination, entry), bytes, { mode: 0o600 });
      await fs.writeFile(
        path.join(mediaDir, "meta.json"),
        JSON.stringify({ entry, mimeType, sha256, inlineSafe }),
        { mode: 0o600 },
      );
      return { id, mimeType, sha256, size: bytes.length };
    } catch (error) {
      await fs.rm(mediaDir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Locate a frozen question media file by its unguessable token. */
  async resolveQuestionMedia(mediaId: string): Promise<{
    file: string;
    mimeType: string;
    sha256: string;
    identity?: string;
    inlineSafe?: boolean;
  } | null> {
    if (!QuestionMediaIdSchema.safeParse(mediaId).success) return null;
    const mediaDir = this.questionMediaDir(mediaId);
    try {
      const raw = await fs.readFile(path.join(mediaDir, "meta.json"), "utf8");
      const meta = JSON.parse(raw) as {
        entry?: unknown;
        mimeType?: unknown;
        sha256?: unknown;
        source?: unknown;
        identity?: unknown;
        inlineSafe?: unknown;
      };
      if (
        typeof meta.source === "string" &&
        path.isAbsolute(meta.source) &&
        typeof meta.identity === "string" &&
        typeof meta.sha256 === "string"
      ) {
        const mime = clipMime(meta.source);
        if (mime)
          return {
            file: meta.source,
            identity: meta.identity,
            mimeType: mime,
            sha256: meta.sha256,
            inlineSafe: true,
          };
      }
      if (typeof meta.entry !== "string" || !meta.entry) return null;
      const file = resolveSnapshotPath(path.join(mediaDir, "files"), meta.entry);
      if (!file) return null;
      const mimeType =
        typeof meta.mimeType === "string" && meta.mimeType
          ? meta.mimeType
          : (IMAGE_MIME_BY_EXT[path.extname(meta.entry).toLowerCase()] ??
            "application/octet-stream");
      const sha256 =
        typeof meta.sha256 === "string" && meta.sha256
          ? meta.sha256
          : createHash("sha256")
              .update(await fs.readFile(file))
              .digest("hex");
      const inlineSafe =
        typeof meta.inlineSafe === "boolean"
          ? meta.inlineSafe
          : isAllowedQuestionAnswerImageMime(mimeType) || isModel3dMime(mimeType);
      return { file, mimeType, sha256, inlineSafe };
    } catch {
      return null;
    }
  }

  /** Delete one frozen question-media directory (used on rollback or replacement). */
  async removeQuestionMedia(mediaId: string): Promise<void> {
    if (!QuestionMediaIdSchema.safeParse(mediaId).success) return;
    await fs.rm(this.questionMediaDir(mediaId), { recursive: true, force: true });
  }

  /**
   * Clone an existing frozen question media item into a new independent directory so each
   * question owns its own assets and retiring one question's media never breaks another.
   */
  async cloneQuestionMedia(
    mediaId: string,
  ): Promise<{ id: string; mimeType: string; sha256: string } | null> {
    const resolved = await this.resolveQuestionMedia(mediaId);
    if (!resolved) return null;
    if (resolved.identity) {
      const id = newVersionId();
      const directory = this.questionMediaDir(id);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await fs.copyFile(
          path.join(this.questionMediaDir(mediaId), "meta.json"),
          path.join(directory, "meta.json"),
        );
        return { id, mimeType: resolved.mimeType, sha256: resolved.sha256 };
      } catch (error) {
        await fs.rm(directory, { recursive: true, force: true });
        throw error;
      }
    }
    return this.freezeQuestionMedia(resolved.file);
  }

  private async load(): Promise<Index> {
    if (this.index) return this.index;
    try {
      this.index = IndexSchema.parse(JSON.parse(await fs.readFile(this.indexPath(), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.index = emptyIndex();
    }
    return this.index;
  }

  private async save(index: Index): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = `${this.indexPath()}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(index), { mode: 0o600 });
    await fs.rename(temporary, this.indexPath());
  }

  /** Mutations run one at a time; the index is written before the next one starts. */
  private mutate<T>(change: (index: Index) => Promise<T> | T): Promise<T> {
    const run = this.tail.then(async () => {
      const index = await this.load();
      const result = await change(index);
      index.revision += 1;
      try {
        await this.save(index);
      } catch (error) {
        // Discard the uncommitted view so the next mutation reloads the durable index.
        this.index = null;
        throw error;
      }
      return result;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  async gallery(): Promise<PreviewGallery> {
    await this.tail;
    const index = await this.load();
    return PreviewGallerySchema.parse(
      structuredClone({
        revision: index.revision,
        versions: index.versions,
        variantSets: index.variantSets,
      }),
    );
  }

  async getVersion(versionId: string): Promise<PreviewVersion | null> {
    const gallery = await this.gallery();
    // The id is the capability for snapshot and viewer links.
    return gallery.versions.find((version) => sameId(version.id, versionId)) ?? null;
  }

  /** The newest live version whose page is served from this origin. */
  async findLiveVersionByOrigin(origin: string): Promise<PreviewVersion | null> {
    const gallery = await this.gallery();
    const matches = gallery.versions.filter((version) => {
      if (!version.liveUrl) return false;
      try {
        return new URL(version.liveUrl).origin === origin;
      } catch {
        return false;
      }
    });
    return matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  }

  async publish(input: PublishPreviewInput, author: PreviewAuthor): Promise<PreviewVersion> {
    const id = newVersionId();
    const frozen = await this.freeze(id, input);
    try {
      return await this.mutate(async (index) => {
        const scope = previewScope(author);
        const number =
          index.versions
            .filter(
              (version) => version.lineage === input.lineage && previewScope(version) === scope,
            )
            .reduce((highest, version) => Math.max(highest, version.number), 0) + 1;
        // A digest keeps the id short and inside one scope whatever the keys contain.
        const variantSetId = input.variantSet
          ? createHash("sha256")
              .update(`${scope}\n${input.lineage}\n${input.variantSet.key}`)
              .digest("hex")
              .slice(0, 32)
          : undefined;
        const version: PreviewVersion = {
          id,
          lineage: input.lineage,
          number,
          title: input.title,
          ...(input.description?.trim() ? { description: input.description.trim() } : {}),
          kind: input.kind,
          createdAt: new Date().toISOString(),
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          agentId: author.agentId,
          ...(author.agentTitle ? { agentTitle: author.agentTitle.slice(0, 200) } : {}),
          ...(author.workspaceId ? { workspaceId: author.workspaceId } : {}),
          ...frozen,
          ...(variantSetId ? { variantSetId, variantLabel: input.variantSet!.label } : {}),
          rating: null,
          approved: false,
          annotations: [],
        };
        index.versions.push(version);
        if (variantSetId) {
          const existing = index.variantSets.find((set) => set.id === variantSetId);
          if (existing) existing.versionIds.push(id);
          else
            index.variantSets.push({
              id: variantSetId,
              title: input.variantSet!.title ?? input.title,
              versionIds: [id],
              winnerVersionId: null,
              reason: null,
              pickedAt: null,
            });
        }
        await this.prune(index);
        return structuredClone(version);
      });
    } catch (error) {
      await fs.rm(this.versionDir(id), { recursive: true, force: true });
      throw error;
    }
  }

  /** Copy the published files so later edits by the agent cannot change what was rated. */
  private async freeze(
    id: string,
    input: PublishPreviewInput,
  ): Promise<Pick<PreviewVersion, "entry" | "liveUrl" | "sizeBytes" | "hasThumbnail">> {
    if (input.kind === "url") {
      let url: URL;
      try {
        url = new URL(input.url ?? "");
      } catch {
        throw new PreviewError("invalid", "kind url needs a complete https link in url.");
      }
      if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new PreviewError("invalid", "Only http and https preview links can be published.");
      if (!input.thumbnailPath) {
        return { liveUrl: url.toString(), sizeBytes: 0, hasThumbnail: false };
      }
      if (!path.isAbsolute(input.thumbnailPath)) {
        throw new PreviewError("invalid", "thumbnailPath must be an absolute image file path.");
      }
      const source = path.resolve(input.thumbnailPath);
      const destination = this.filesDir(id);
      await fs.mkdir(destination, { recursive: true, mode: 0o700 });
      try {
        const copied = await copySnapshot(source, destination);
        if (!copied.entry) {
          throw new PreviewError(
            "invalid",
            "thumbnailPath must point to a single image file, not a directory.",
          );
        }
        if (copied.bytes > QUESTION_MEDIA_MAX_BYTES) {
          throw new PreviewError("too_large", "Live preview thumbnails must be 25 MB or smaller.");
        }
        assertKindMatches("image", copied.entry);
        return {
          liveUrl: url.toString(),
          entry: copied.entry,
          sizeBytes: copied.bytes,
          hasThumbnail: true,
        };
      } catch (error) {
        await fs.rm(this.versionDir(id), { recursive: true, force: true });
        throw error;
      }
    }
    if (!input.path || !path.isAbsolute(input.path))
      throw new PreviewError("invalid", "path must be an absolute file or directory path.");
    const source = path.resolve(input.path);
    const destination = this.filesDir(id);
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    try {
      // The copy runs in its own process; see snapshot-copy-worker for why.
      const copied = await copySnapshot(source, destination);
      const sizeBytes = copied.bytes;
      let entry = copied.entry;
      if (!entry) {
        entry = (input.entry ?? "index.html").replace(/^\/+/, "");
        const resolved = resolveSnapshotPath(destination, entry);
        const entryStat = resolved ? await fs.lstat(resolved).catch(() => null) : null;
        if (!entryStat?.isFile())
          throw new PreviewError("invalid", `Entry file ${entry} was not found in ${source}.`);
      }
      assertKindMatches(input.kind, entry);
      if (input.kind === "model") {
        await assertModelEntryValid(destination, entry);
      }
      return { entry, sizeBytes, hasThumbnail: false };
    } catch (error) {
      await fs.rm(this.versionDir(id), { recursive: true, force: true });
      throw error;
    }
  }

  /** Delete what the retention rule selects. Runs inside a mutation. */
  private async prune(index: Index): Promise<void> {
    const prunable = new Set(selectPrunable(index));
    if (prunable.size === 0) return;
    index.versions = index.versions.filter((version) => !prunable.has(version.id));
    for (const set of index.variantSets)
      set.versionIds = set.versionIds.filter((versionId) => !prunable.has(versionId));
    index.variantSets = index.variantSets.filter((set) => set.versionIds.length > 0);
    for (const id of prunable) await fs.rm(this.versionDir(id), { recursive: true, force: true });
  }

  private requireVersion(index: Index, versionId: string): PreviewVersion {
    const version = index.versions.find((candidate) => candidate.id === versionId);
    if (!version) throw new PreviewError("not_found", "That preview version no longer exists.");
    return version;
  }

  rate(versionId: string, rating: number | null): Promise<void> {
    return this.mutate((index) => {
      this.requireVersion(index, versionId).rating = rating;
    });
  }

  approve(versionId: string, approved: boolean): Promise<void> {
    return this.mutate((index) => {
      this.requireVersion(index, versionId).approved = approved;
    });
  }

  pick(variantSetId: string, winnerVersionId: string | null, reason?: string): Promise<void> {
    return this.mutate((index) => {
      const set = index.variantSets.find((candidate) => candidate.id === variantSetId);
      if (!set) throw new PreviewError("not_found", "That set of options no longer exists.");
      if (winnerVersionId !== null && !set.versionIds.includes(winnerVersionId))
        throw new PreviewError("invalid", "The winner must be one of the options in the set.");
      set.winnerVersionId = winnerVersionId;
      set.reason = winnerVersionId === null ? null : reason?.trim() || null;
      set.pickedAt = winnerVersionId === null ? null : new Date().toISOString();
    });
  }

  remove(versionId: string): Promise<void> {
    return this.mutate(async (index) => {
      this.requireVersion(index, versionId);
      index.versions = index.versions.filter((version) => version.id !== versionId);
      for (const set of index.variantSets) {
        set.versionIds = set.versionIds.filter((id) => id !== versionId);
        if (set.winnerVersionId === versionId) {
          set.winnerVersionId = null;
          set.reason = null;
          set.pickedAt = null;
        }
      }
      index.variantSets = index.variantSets.filter((set) => set.versionIds.length > 0);
      await fs.rm(this.versionDir(versionId), { recursive: true, force: true });
    });
  }

  /**
   * Re-homes what one thread published when the thread moves to another workspace.
   * Separate histories with the same name keep their workspace and version numbers.
   */
  moveAuthor(agentId: string, workspaceId: string): Promise<PreviewsMoved> {
    return this.mutate(async (index) => {
      const destination = previewScope({ agentId, workspaceId });
      const lineageOrigins = new Map(
        index.versions
          .filter((version) => previewScope(version) === destination)
          .map((version) => [version.lineage, destination]),
      );
      const outcome = { moved: 0, stayed: 0 };
      for (const version of index.versions) {
        const origin = previewScope(version);
        if (version.agentId !== agentId || origin === destination) continue;
        const occupiedBy = lineageOrigins.get(version.lineage);
        if (occupiedBy !== undefined && occupiedBy !== origin) {
          outcome.stayed += 1;
          continue;
        }
        lineageOrigins.set(version.lineage, origin);
        version.workspaceId = workspaceId;
        outcome.moved += 1;
      }
      return outcome;
    });
  }

  removeLineage(scope: string, lineage: string): Promise<number> {
    return this.mutate(async (index) => {
      const removedIds = index.versions
        .filter((version) => previewScope(version) === scope && version.lineage === lineage)
        .map((version) => version.id);
      if (removedIds.length === 0) return 0;
      const removedSet = new Set(removedIds);
      index.versions = index.versions.filter((version) => !removedSet.has(version.id));
      for (const set of index.variantSets) {
        set.versionIds = set.versionIds.filter((id) => !removedSet.has(id));
        if (set.winnerVersionId && removedSet.has(set.winnerVersionId)) {
          set.winnerVersionId = null;
          set.reason = null;
          set.pickedAt = null;
        }
      }
      index.variantSets = index.variantSets.filter((set) => set.versionIds.length > 0);
      for (const id of removedIds)
        await fs.rm(this.versionDir(id), { recursive: true, force: true });
      return removedIds.length;
    });
  }

  removeByUrl(scope: string, url: string): Promise<number> {
    return this.mutate(async (index) => {
      let targetOrigin: string | null = null;
      try {
        targetOrigin = new URL(url).origin;
      } catch {
        targetOrigin = null;
      }
      const removedIds = index.versions
        .filter((version) => {
          if (previewScope(version) !== scope || version.kind !== "url" || !version.liveUrl)
            return false;
          if (version.liveUrl === url) return true;
          if (!targetOrigin) return false;
          try {
            return new URL(version.liveUrl).origin === targetOrigin;
          } catch {
            return false;
          }
        })
        .map((version) => version.id);
      if (removedIds.length === 0) return 0;
      const removedSet = new Set(removedIds);
      index.versions = index.versions.filter((version) => !removedSet.has(version.id));
      for (const id of removedIds)
        await fs.rm(this.versionDir(id), { recursive: true, force: true });
      return removedIds.length;
    });
  }

  clearScope(
    scope: string,
    options: { agentId?: string; olderThanHours?: number; includeLiveUrls?: boolean } = {},
  ): Promise<number> {
    return this.mutate(async (index) => {
      const cutoffMs =
        options.olderThanHours !== undefined
          ? Date.now() - options.olderThanHours * 60 * 60_000
          : null;
      const removedIds = index.versions
        .filter((version) => {
          if (previewScope(version) !== scope) return false;
          if (options.agentId && version.agentId !== options.agentId) return false;
          if (!options.includeLiveUrls && version.kind === "url") return false;
          if (cutoffMs !== null) {
            const created = Date.parse(version.createdAt);
            if (!Number.isFinite(created) || created > cutoffMs) return false;
          }
          return true;
        })
        .map((version) => version.id);
      if (removedIds.length === 0) return 0;
      const removedSet = new Set(removedIds);
      index.versions = index.versions.filter((version) => !removedSet.has(version.id));
      for (const set of index.variantSets) {
        set.versionIds = set.versionIds.filter((id) => !removedSet.has(id));
        if (set.winnerVersionId && removedSet.has(set.winnerVersionId)) {
          set.winnerVersionId = null;
          set.reason = null;
          set.pickedAt = null;
        }
      }
      index.variantSets = index.variantSets.filter((set) => set.versionIds.length > 0);
      for (const id of removedIds)
        await fs.rm(this.versionDir(id), { recursive: true, force: true });
      return removedIds.length;
    });
  }

  /** Remove artifacts belonging to an archived workspace, optionally limited to live preview URLs. */
  removeByWorkspace(
    workspaceId: string,
    options: { liveUrlsOnly?: boolean; filter?: (version: PreviewVersion) => boolean } = {},
  ): Promise<number> {
    return this.mutate(async (index) => {
      const removedIds = index.versions
        .filter((version) => {
          if (version.workspaceId !== workspaceId) return false;
          if (options.liveUrlsOnly && version.kind !== "url") return false;
          if (options.filter && !options.filter(version)) return false;
          return true;
        })
        .map((version) => version.id);
      if (removedIds.length === 0) return 0;
      const removedSet = new Set(removedIds);
      index.versions = index.versions.filter((version) => !removedSet.has(version.id));
      for (const set of index.variantSets) {
        set.versionIds = set.versionIds.filter((id) => !removedSet.has(id));
        if (set.winnerVersionId && removedSet.has(set.winnerVersionId)) {
          set.winnerVersionId = null;
          set.reason = null;
          set.pickedAt = null;
        }
      }
      index.variantSets = index.variantSets.filter((set) => set.versionIds.length > 0);
      for (const id of removedIds)
        await fs.rm(this.versionDir(id), { recursive: true, force: true });
      return removedIds.length;
    });
  }

  /** Non-destructively archive or restore artifact versions within a scope. */
  archiveVersions(
    scope: string,
    options: {
      target: "thread" | "workspace" | "lineage" | "version";
      agentId?: string;
      lineage?: string;
      versionId?: string;
      archived: boolean;
      includeLiveUrls?: boolean;
    },
  ): Promise<number> {
    return this.mutate((index) => {
      const now = new Date().toISOString();
      let updated = 0;
      for (const version of index.versions) {
        if (previewScope(version) !== scope) continue;
        if (!options.includeLiveUrls && version.kind === "url") continue;
        if (options.target === "thread" && options.agentId && version.agentId !== options.agentId) {
          continue;
        }
        if (options.target === "lineage" && version.lineage !== options.lineage) continue;
        if (options.target === "version" && version.id !== options.versionId) continue;
        if (options.archived) {
          if (!version.archivedAt) {
            version.archivedAt = now;
            updated += 1;
          }
        } else if (version.archivedAt) {
          delete version.archivedAt;
          updated += 1;
        }
      }
      return updated;
    });
  }

  markThumbnail(versionId: string): Promise<void> {
    return this.mutate((index) => {
      const version = index.versions.find((candidate) => candidate.id === versionId);
      if (version) version.hasThumbnail = true;
    });
  }

  addAnnotation(
    versionId: string,
    input: { comment: string; rating?: number; selection?: PreviewSelection },
  ): Promise<{ version: PreviewVersion; annotation: PreviewAnnotation }> {
    return this.mutate((index) => {
      const version = this.requireVersion(index, versionId);
      const annotation: PreviewAnnotation = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        comment: input.comment,
        ...(input.rating ? { rating: input.rating } : {}),
        ...(input.selection ? { selection: input.selection } : {}),
        delivery: "stored",
      };
      version.annotations.push(annotation);
      if (input.rating) version.rating = input.rating;
      return structuredClone({ version, annotation });
    });
  }

  markAnnotationQueued(versionId: string, annotationId: string): Promise<void> {
    return this.mutate((index) => {
      const annotation = index.versions
        .find((version) => version.id === versionId)
        ?.annotations.find((candidate) => candidate.id === annotationId);
      if (annotation) annotation.delivery = "queued";
    });
  }

  // ---- Browser pairing ---------------------------------------------------------------

  /** A single-use ticket the authenticated interface hands to the owner's browser. */
  mintTicket(now = Date.now()): string {
    for (const [ticket, expires] of this.tickets) if (expires <= now) this.tickets.delete(ticket);
    const ticket = randomBytes(24).toString("base64url");
    this.tickets.set(ticket, now + 2 * 60_000);
    return ticket;
  }

  /** Exchange a ticket for a review key. The ticket is consumed even when it has expired. */
  async redeemTicket(
    ticket: string,
    now = Date.now(),
    reviewOrigin?: string,
  ): Promise<string | null> {
    const expires = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (expires === undefined || expires <= now) return null;
    const key = randomBytes(32).toString("base64url");
    await this.mutate((index) => {
      index.reviewKeys.push({ hash: hashKey(key), createdAt: new Date(now).toISOString() });
      index.reviewKeys = index.reviewKeys.slice(-MAX_REVIEW_KEYS);
      // Only a redeemed ticket, which the owner's client minted, may set this.
      if (reviewOrigin) index.reviewOrigin = reviewOrigin;
    });
    return key;
  }

  /** Where live previews load the review toolbar from. Null until a browser has paired. */
  async reviewOrigin(): Promise<string | null> {
    await this.tail;
    return (await this.load()).reviewOrigin ?? null;
  }

  async isReviewKeyValid(key: string | undefined): Promise<boolean> {
    if (!key || key.length > 200) return false;
    await this.tail;
    const provided = Buffer.from(hashKey(key), "hex");
    let valid = false;
    for (const entry of (await this.load()).reviewKeys) {
      const expected = Buffer.from(entry.hash, "hex");
      // Compare every entry so timing does not reveal which one matched.
      if (expected.length === provided.length && timingSafeEqual(expected, provided)) valid = true;
    }
    return valid;
  }
}

async function statSourceOrInvalid(filePath: string) {
  try {
    return await fs.lstat(filePath);
  } catch {
    throw new PreviewError("invalid", `Nothing to freeze at ${filePath}.`);
  }
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Validates a 3D model file without loading large binaries into memory:
 * - `.glb`: reads only the 12-byte glTF 2.0 binary header.
 * - `.gltf`: refuses files larger than `maxGltfBytes` from stat before reading and parsing JSON.
 */
export async function validateModel3dFile(
  filePath: string,
  extension: string,
  maxGltfBytes = MAX_GLTF_JSON_BYTES,
): Promise<"model/gltf-binary" | "model/gltf+json" | null> {
  const ext = extension.toLowerCase();
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (ext === ".glb") {
      if (stat.size < 12) return null;
      const header = Buffer.alloc(12);
      const { bytesRead } = await handle.read(header, 0, 12, 0);
      if (bytesRead < 12) return null;
      return detectModel3dMime(header, ".glb");
    }
    if (ext === ".gltf") {
      if (stat.size > maxGltfBytes) {
        throw new PreviewError(
          "too_large",
          `glTF JSON files must be ${Math.round(maxGltfBytes / (1024 * 1024))} MB or smaller.`,
        );
      }
      const bytes = await handle.readFile();
      return detectModel3dMime(bytes, ".gltf");
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function assertModelEntryValid(destination: string, entry: string): Promise<void> {
  const frozenEntry = resolveSnapshotPath(destination, entry);
  if (!frozenEntry) {
    throw new PreviewError("invalid", "Could not resolve published 3D model entry file.");
  }
  const detected = await validateModel3dFile(frozenEntry, path.extname(entry));
  if (!detected) {
    throw new PreviewError(
      "invalid",
      "kind model needs a valid binary glTF 2.0 (.glb) or .gltf JSON file.",
    );
  }
}

function assertKindMatches(kind: PreviewKind, entry: string): void {
  const extension = path.extname(entry).toLowerCase();
  if (kind === "image" && !IMAGE_EXTENSIONS.has(extension))
    throw new PreviewError("invalid", "kind image needs a png, jpg, gif, webp, avif or svg file.");
  if (kind === "pdf" && extension !== ".pdf")
    throw new PreviewError("invalid", "kind pdf needs a .pdf file.");
  if (kind === "model" && !MODEL_3D_EXTENSIONS.has(extension))
    throw new PreviewError("invalid", "kind model needs a .glb or .gltf file.");
  if ((kind === "web" || kind === "deck") && extension !== ".html" && extension !== ".htm")
    throw new PreviewError("invalid", "kind web and deck need an .html entry file.");
}

function parseCopyResult(stdout: string): { bytes: number; entry: string } | null {
  try {
    const result = JSON.parse(stdout) as { bytes?: unknown; entry?: unknown };
    return { bytes: Number(result.bytes) || 0, entry: String(result.entry ?? "") };
  } catch {
    return null;
  }
}

/**
 * Copy a published file or directory into `destination` with the snapshot copy worker,
 * which never follows a link and cannot be redirected by a tree that changes under it.
 * Resolves with the bytes copied and, for a single file, its name.
 */
function copySnapshot(
  source: string,
  destination: string,
): Promise<{ bytes: number; entry: string }> {
  const worker = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "snapshot-copy-worker.mjs",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [worker, source, destination, String(MAX_SNAPSHOT_BYTES), String(MAX_SNAPSHOT_FILES)],
      { stdio: ["ignore", "pipe", "pipe"], env: {} },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8");
    });
    // A publish must end. Ask the worker to stop at the deadline, then force it.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, COPY_DEADLINE_MS);
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    // "close" fires after the process has gone and its output is drained, so the caller
    // can safely remove the partial snapshot.
    child.once("close", (code) => {
      clearTimeout(deadline);
      if (timedOut) {
        reject(
          new PreviewError("too_large", "Copying took too long. Publish a smaller built output."),
        );
        return;
      }
      const result = code === 0 ? parseCopyResult(stdout) : null;
      if (result) {
        resolve(result);
      } else if (code === 0) {
        reject(new PreviewError("invalid", "The snapshot copy did not finish."));
      } else if (code === 3) {
        reject(
          new PreviewError(
            "too_large",
            "The snapshot is larger than the limit of 300 MB or 10,000 files. Publish the built output, not the project.",
          ),
        );
      } else {
        reject(
          new PreviewError(
            "invalid",
            stderr.trim().slice(0, 500) || `Nothing to publish at ${source}.`,
          ),
        );
      }
    });
  });
}

/** Compare ids without leaking how many leading characters matched. */
function sameId(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type { PreviewVariantSet };

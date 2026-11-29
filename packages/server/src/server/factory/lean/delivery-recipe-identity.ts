import { createHash } from "node:crypto";
import { ReleaseRecipeV1Schema, type DeliveryRecipeGrant } from "@getpaseo/server/factory-lean";
import { z } from "zod";
import type { FactoryGitHub } from "../project/claims.js";

const oid = z.string().regex(/^[a-f0-9]{40}$/u);
const object = z.object({ sha: oid });
const entry = object.extend({ path: z.string(), mode: z.string(), type: z.string() });
const tree = object.extend({ truncated: z.literal(false), tree: z.array(entry) });
const rawObject = z.record(z.string(), z.json());
const config = z.object({
  schema: z.literal("vorteo-factory"),
  version: z.literal(1),
  release: rawObject,
  releaseRecipeFiles: z.array(z.string()).max(128).default([]),
});
const repoName = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu;
const pathPart = /^(?!\.{1,2}$)(?!\.git$)[a-z\d_.-]{1,255}(?<!\.)$/iu;

interface Source {
  github: FactoryGitHub;
  repository: string;
}

export class DeliveryRecipeSourceUnavailable extends Error {}

/** Private CAS lineage. Only the current grant is sent on the owner wire. */
export type StoredDeliveryRecipeGrant = DeliveryRecipeGrant & { priorRevisions: string[] };

function reader({ github, repository }: Source) {
  if (!repoName.test(repository)) throw new Error("Invalid delivery repository.");
  return async <T>(route: string, schema: z.ZodType<T>): Promise<T> => {
    const response = await github
      .rest("GET", `repos/${repository}${route}`)
      .catch((cause: unknown) => {
        throw new DeliveryRecipeSourceUnavailable("Could not read the delivery recipe source.", {
          cause,
        });
      });
    if (response.status !== 200)
      throw new DeliveryRecipeSourceUnavailable("Could not verify the delivery recipe source.");
    return schema.parse(response.body);
  };
}

export async function readDeliveryRecipeBranch(source: Source) {
  const get = reader(source);
  const info = await get(
    "",
    z.object({
      id: z.number().int().positive(),
      full_name: z.string(),
      default_branch: z.string().min(1),
    }),
  );
  const repository = info.full_name.toLowerCase();
  if (repository !== source.repository.toLowerCase())
    throw new Error("Delivery repository changed.");
  const branch = info.default_branch;
  const route = branch.split("/").map(encodeURIComponent).join("/");
  const ref = await get(`/git/ref/heads/${route}`, z.object({ ref: z.string(), object }));
  if (ref.ref !== `refs/heads/${branch}`) throw new Error("Delivery branch changed.");
  return { repositoryId: String(info.id), repository, branch, revision: ref.object.sha };
}

function canonical(value: z.infer<ReturnType<typeof z.json>>): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function checkedPaths(paths: string[]) {
  const normalized = new Set(paths.map((path) => path.toLowerCase()));
  if (
    normalized.size !== paths.length ||
    paths.some(
      (path) => path.length > 1024 || !path.split("/").every((part) => pathPart.test(part)),
    )
  ) {
    throw new Error("Release recipe paths must be unique, exact Git file paths.");
  }
  return paths.toSorted();
}

/** Read a pinned recipe, with independent default-branch resolution for owner review. */
export async function readDeliveryRecipeIdentity(source: Source & { commit?: string }) {
  const live = await readDeliveryRecipeBranch(source);
  const revision = oid.parse(source.commit ?? live.revision);
  const get = reader(source);
  const commit = await get(`/git/commits/${revision}`, object.extend({ tree: object }));
  if (commit.sha !== revision) throw new Error("GitHub returned a different delivery commit.");
  const reads = new Map<string, Promise<z.infer<typeof tree>>>();
  function entries(sha: string) {
    const read = reads.get(sha) ?? get(`/git/trees/${sha}`, tree);
    reads.set(sha, read);
    return read;
  }
  async function file(path: string) {
    let root = commit.tree.sha;
    const parts = path.split("/");
    for (const [index, part] of parts.entries()) {
      const data = await entries(root);
      const matches = data.tree.filter((item) => item.path.toLowerCase() === part.toLowerCase());
      const item = matches[0];
      if (data.sha !== root || matches.length > 1)
        throw new Error("Ambiguous release recipe tree.");
      if (!item || item.path !== part) return null;
      if (index === parts.length - 1) {
        if (item.type !== "blob" || (item.mode !== "100644" && item.mode !== "100755"))
          throw new Error("Release recipe inputs must be regular Git files.");
        return { path, mode: item.mode, sha: item.sha };
      }
      if (item.type !== "tree" || item.mode !== "040000")
        throw new Error("Release recipe inputs must stay in Git directories.");
      root = item.sha;
    }
    return null;
  }
  const settings = await file(".github/vorteo-factory.json");
  if (!settings || settings.mode !== "100644") return null;
  const blob = await get(
    `/git/blobs/${settings.sha}`,
    object.extend({
      encoding: z.literal("base64"),
      content: z.string().max(128 * 1024),
    }),
  );
  const bytes = Buffer.from(blob.content, "base64");
  const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (hash !== settings.sha || blob.sha !== settings.sha)
    throw new Error("GitHub returned the wrong delivery configuration bytes.");
  const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const parsed = config.safeParse(decoded);
  if (!parsed.success) return null;
  // Hash the validated JSON itself. Parsing the executable schema can strip nested keys.
  const rawRecipe = { ...(decoded as { release: typeof parsed.data.release }).release };
  delete rawRecipe.baselineCommit;
  const recipe = ReleaseRecipeV1Schema.safeParse({
    trigger: { kind: "every-batch" },
    ...rawRecipe,
  });
  if (!recipe.success) return null;
  const files = [];
  for (const path of checkedPaths(parsed.data.releaseRecipeFiles)) {
    const pinned = await file(path);
    if (!pinned) throw new Error("A declared release recipe input is missing from its Git tree.");
    files.push(pinned);
  }
  const recipeDigest = createHash("sha256")
    .update(canonical({ release: rawRecipe, files }))
    .digest("hex");
  if (source.commit === undefined) {
    const latest = await readDeliveryRecipeBranch(source);
    if (
      latest.revision !== live.revision ||
      latest.branch !== live.branch ||
      latest.repositoryId !== live.repositoryId
    )
      throw new DeliveryRecipeSourceUnavailable(
        "The default branch changed while verifying the recipe.",
      );
  }
  return { ...live, revision, recipeDigest, recipe: recipe.data, rawRecipe, files };
}

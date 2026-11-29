import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DeliveryRecipeGrantSchema, type ReleaseRecipeV1 } from "@getpaseo/server/factory-lean";
import { z } from "zod";
import { readBoundedRegularFile } from "../../bounded-file-read.js";

type AuthorizePath = (path: string) => Promise<boolean>;
const component = z.string().regex(/^[a-z\d][a-z\d_.-]{0,79}$/iu);
const checkoutSchema = z.object({
  name: component,
  links: z
    .array(z.object({ name: z.literal("Syn3h-stable"), target: z.string() }))
    .max(1)
    .default([]),
});

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The identity covers the target and its ancestors, accounting for replacements and redirects. */
export async function deliveryArtifactDirectoryIdentity(path: string): Promise<string | null> {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(path) || resolve(path) !== path || dirname(path) === path)
    return null;
  const proof = createHash("sha256");
  try {
    for (let current = path; ; current = dirname(current)) {
      const info = await lstat(current, { bigint: true });
      if (
        !info.isDirectory() ||
        (await realpath(current)) !== current ||
        (current === path
          ? info.uid !== BigInt(uid) || (info.mode & 0o7777n) !== 0o700n
          : (info.uid !== 0n && info.uid !== BigInt(uid)) || (info.mode & 0o022n) !== 0n)
      )
        return null;
      proof.update(
        JSON.stringify([
          current,
          ...[info.dev, info.ino, info.uid, info.gid, info.mode, info.birthtimeNs].map(String),
        ]),
      );
      if (dirname(current) === current) return proof.digest("hex");
    }
  } catch {
    return null;
  }
}

export async function readDeliveryCheckoutCustody(
  checkout: ReleaseRecipeV1["checkout"],
  authorizePath: AuthorizePath,
) {
  const parsed = checkoutSchema.safeParse(checkout);
  if (
    !parsed.success ||
    ["repo.git", "logs", "syn3h-stable"].includes(parsed.data.name.toLowerCase())
  )
    return null;
  const target = parsed.data.links[0]?.target;
  let identity: string | null = null;
  if (target !== undefined) {
    identity = await deliveryArtifactDirectoryIdentity(target);
    if (
      !identity ||
      !(await authorizePath(target)) ||
      (await deliveryArtifactDirectoryIdentity(target)) !== identity
    )
      return null;
  }
  return { checkout: parsed.data, checkoutDigest: digest([parsed.data, identity]) };
}

// Reject an oversized replacement before it can make the durable record unreadable.
const grantByteLimit = 8192;
const recordSchema = z.strictObject({
  version: z.literal(1),
  projectId: z.string(),
  installationId: z.uuid(),
  grant: DeliveryRecipeGrantSchema,
  priorRevisions: z.array(z.string().regex(/^[a-f0-9]{40}$/u)).max(128),
});
type GrantRecord = z.infer<typeof recordSchema>;

async function existing(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function privateDirectory(path: string, authorizePath: AuthorizePath) {
  const stat = await existing(path);
  if (
    !stat?.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path ||
    !(await authorizePath(path))
  )
    throw new Error("The delivery recipe approval directory is not private.");
}

function stamp(info: Stats | null) {
  return (
    info &&
    `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}:${info.uid}:${info.mode}:${info.nlink}`
  );
}

function directoryIdentity(info: Stats) {
  return `${info.dev}:${info.ino}:${info.uid}:${info.mode}`;
}

async function replaceApproval(
  directory: string,
  file: string,
  record: GrantRecord,
  authorize: () => Promise<boolean>,
) {
  const contents = JSON.stringify(record);
  if (Buffer.byteLength(contents) > grantByteLimit) return null;
  const parent = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  let created = false;
  try {
    const identity = directoryIdentity(await parent.stat());
    if (identity !== directoryIdentity(await lstat(directory))) return null;
    const destination = stamp(await existing(file));
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    let prepared: string | null;
    try {
      await handle.writeFile(contents);
      await handle.sync();
      prepared = stamp(await handle.stat());
    } finally {
      await handle.close();
    }
    if (!(await authorize())) return null;
    const [nextParent, nextDestination, nextTemporary] = await Promise.all([
      lstat(directory),
      existing(file),
      existing(temporary),
    ]);
    if (
      directoryIdentity(nextParent) !== identity ||
      stamp(nextTemporary) !== prepared ||
      stamp(nextDestination) !== destination
    )
      return null;
    await rename(temporary, file);
    created = false;
    await parent.sync();
    return record.grant;
  } finally {
    await parent.close();
    if (created) {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}

export function createDeliveryRecipeGrantStore(home: string, authorizePath: AuthorizePath) {
  const directory = join(home, "factory-recipe-grants");
  const writes = new Map<string, Promise<unknown>>();
  function entry(projectId: string) {
    if (!/^[\w-]{1,128}$/u.test(projectId)) throw new Error("Invalid Factory project identifier.");
    return join(directory, projectId + ".json");
  }

  async function read(projectId: string): Promise<GrantRecord | null> {
    const file = entry(projectId);
    await privateDirectory(home, authorizePath);
    if (!(await existing(directory))) return null;
    await privateDirectory(directory, authorizePath);
    const stat = await existing(file);
    if (!stat) return null;
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      (await realpath(file)) !== file ||
      !(await authorizePath(directory))
    )
      throw new Error("The delivery recipe approval file is not private.");
    const observed = await readBoundedRegularFile(file, grantByteLimit);
    const expectedStamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    if (observed?.stamp !== expectedStamp)
      throw new Error("The delivery recipe approval changed during the read.");
    const stored = recordSchema.parse(JSON.parse(observed.text));
    if (stored.projectId !== projectId) throw new Error("The approval belongs to another project.");
    return stored;
  }

  async function persist(
    projectId: string,
    expected: string | null,
    prepare: () => Promise<GrantRecord | null>,
    authorize: () => Promise<boolean>,
  ) {
    const current = await read(projectId);
    if ((current?.grant.id ?? null) !== expected) return null;
    const proposed = await prepare();
    if (!proposed) return null;
    const record = recordSchema.parse(proposed);
    if (record.projectId !== projectId) throw new Error("The approval belongs to another project.");
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await privateDirectory(directory, authorizePath);
    return replaceApproval(directory, entry(projectId), record, async () => {
      const latest = await read(projectId);
      // The managed Host owns the home. One serialized writer compares the saved ID under custody.
      return (latest?.grant.id ?? null) === expected && (await authorize());
    });
  }

  return {
    read,
    compareAndSet(
      projectId: string,
      expected: string | null,
      prepare: () => Promise<GrantRecord | null>,
      authorize: () => Promise<boolean>,
    ) {
      const previous = writes.get(projectId) ?? Promise.resolve();
      const result = previous
        .catch(() => {})
        .then(() => persist(projectId, expected, prepare, authorize));
      writes.set(projectId, result);
      return result.finally(() => {
        if (writes.get(projectId) === result) writes.delete(projectId);
      });
    },
  };
}

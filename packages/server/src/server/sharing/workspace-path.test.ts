import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPlatform } from "../../test-utils/platform.js";
import {
  openConfinedFileForRead,
  resolveWorkspacePath,
  WorkspacePathError,
} from "./workspace-path.js";

// Symbolic links need a privilege on Windows that test machines do not have.
const cannotLink = isPlatform("win32");

interface Fixture {
  base: string;
  /** The workspace root, canonical. */
  root: string;
  /** A link to `root` from elsewhere. */
  rootLink: string;
  sibling: string;
  outside: string;
}

interface ChangeAfterCheck {
  name: string;
  change(fixture: Fixture, file: string): Promise<void>;
}

interface ConfinementCase {
  name: string;
  needsLinks?: true;
  request(fixture: Fixture): { root: string; requestedPath: string };
  /** The confined path relative to the canonical root, or a refusal. */
  expected: { kind: "existing" | "new"; relativePath: string } | "refused";
}

const cases: ConfinementCase[] = [
  {
    name: "plain relative path",
    request: ({ root }) => ({ root, requestedPath: "src/index.ts" }),
    expected: { kind: "existing", relativePath: "src/index.ts" },
  },
  {
    name: "nested new file",
    request: ({ root }) => ({ root, requestedPath: "src/new/deep/file.ts" }),
    expected: { kind: "new", relativePath: "src/new/deep/file.ts" },
  },
  {
    name: "`..` escape",
    request: ({ root }) => ({ root, requestedPath: "src/../../app-secrets/key.txt" }),
    expected: "refused",
  },
  {
    name: "absolute path outside the root",
    request: ({ root, outside }) => ({ root, requestedPath: path.join(outside, "secret.txt") }),
    expected: "refused",
  },
  {
    name: "sibling directory sharing a name prefix",
    request: ({ root, sibling }) => ({ root, requestedPath: path.join(sibling, "key.txt") }),
    expected: "refused",
  },
  {
    name: "link inside the root pointing outside",
    needsLinks: true,
    request: ({ root }) => ({ root, requestedPath: "secret-link.txt" }),
    expected: "refused",
  },
  {
    name: "link in a parent segment of a new file",
    needsLinks: true,
    request: ({ root }) => ({ root, requestedPath: "escape-link/new.txt" }),
    expected: "refused",
  },
  {
    name: "link pointing back inside",
    needsLinks: true,
    request: ({ root }) => ({ root, requestedPath: "inside-link/index.ts" }),
    expected: { kind: "existing", relativePath: "src/index.ts" },
  },
  {
    name: "root reached through a link",
    needsLinks: true,
    request: ({ rootLink }) => ({
      root: rootLink,
      requestedPath: path.join(rootLink, "src", "index.ts"),
    }),
    expected: { kind: "existing", relativePath: "src/index.ts" },
  },
  {
    name: "NUL byte",
    request: ({ root }) => ({ root, requestedPath: "src/index.ts\0.png" }),
    expected: "refused",
  },
];

describe("workspace path confinement", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "vorteo-workspace-path-")));
    fixture = {
      base,
      root: path.join(base, "work", "app"),
      rootLink: path.join(base, "root-link"),
      sibling: path.join(base, "work", "app-secrets"),
      outside: path.join(base, "outside"),
    };
    await mkdir(path.join(fixture.root, "src"), { recursive: true });
    await mkdir(fixture.sibling);
    await mkdir(fixture.outside);
    await writeFile(path.join(fixture.root, "src", "index.ts"), "inside\n");
    await writeFile(path.join(fixture.sibling, "key.txt"), "sibling\n");
    await writeFile(path.join(fixture.outside, "secret.txt"), "secret\n");
    if (cannotLink) return;
    await symlink(fixture.root, fixture.rootLink);
    await symlink("src", path.join(fixture.root, "inside-link"));
    await symlink(fixture.outside, path.join(fixture.root, "escape-link"));
    await symlink(
      path.join(fixture.outside, "secret.txt"),
      path.join(fixture.root, "secret-link.txt"),
    );
  });

  afterAll(async () => {
    await rm(fixture.base, { recursive: true, force: true });
  });

  for (const testCase of cases) {
    it.skipIf(testCase.needsLinks === true && cannotLink)(testCase.name, async () => {
      const resolving = resolveWorkspacePath(testCase.request(fixture));

      if (testCase.expected === "refused") {
        const error = await resolving.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(WorkspacePathError);
        expect(error).toHaveProperty("reason", "refused");
        return;
      }
      const confined = await resolving;
      expect(confined.kind).toBe(testCase.expected.kind);
      expect(confined.relativePath).toBe(testCase.expected.relativePath);
      expect(confined.path).toBe(path.join(fixture.root, ...confined.relativePath.split("/")));
    });
  }

  // The read variant must not rely on the check: each change below is made after it.
  const changesAfterCheck: ChangeAfterCheck[] = [
    {
      name: "the file is replaced by a link to an outside file",
      async change({ outside }, file) {
        await rm(file);
        await symlink(path.join(outside, "secret.txt"), file);
      },
    },
    {
      name: "its directory is replaced by a link to an outside directory",
      async change({ outside }, file) {
        await rename(path.dirname(file), `${path.dirname(file)}-moved`);
        await symlink(outside, path.dirname(file));
      },
    },
    {
      name: "the file is replaced by a second name for an outside file",
      async change({ outside }, file) {
        await rm(file);
        await link(path.join(outside, "secret.txt"), file);
      },
    },
  ];

  for (const [index, changeAfterCheck] of changesAfterCheck.entries()) {
    it.skipIf(cannotLink)(`refuses a read when ${changeAfterCheck.name}`, async () => {
      const requestedPath = `read-${index}/secret.txt`;
      const file = path.join(fixture.root, requestedPath);
      await mkdir(path.dirname(file));
      await writeFile(file, "inside\n");
      const checked = await resolveWorkspacePath({ root: fixture.root, requestedPath });
      if (checked.kind !== "existing") throw new Error("fixture file is missing");

      const handle = await openConfinedFileForRead(checked);
      expect(await handle.readFile("utf8")).toBe("inside\n");
      await handle.close();

      await changeAfterCheck.change(fixture, file);

      const error = await openConfinedFileForRead(checked).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WorkspacePathError);
      expect(error).toHaveProperty("reason", "refused");
    });
  }
});

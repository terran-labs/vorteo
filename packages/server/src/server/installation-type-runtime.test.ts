import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { detectReleaseInstallationType } from "./installation-type-runtime.js";

test.each([
  { marker: '{"revision":"fixture","lab":{"branch":"main"}}', type: "lab" },
  { marker: '{"revision":"fixture"}', type: "stable" },
  { marker: '{"lab":null}', type: "stable" },
  { marker: "{", type: "stable" },
  { marker: null, type: "stable" },
])("a release marked $marker runs as $type", async ({ marker, type }) => {
  const release = await mkdtemp(path.join(tmpdir(), "release-type-"));
  onTestFinished(() => rm(release, { recursive: true, force: true }));
  const server = path.join(release, "packages", "server", "dist", "server", "server");
  await mkdir(server, { recursive: true });
  const module = path.join(server, "installation-type-runtime.js");
  await writeFile(module, "");
  if (marker !== null) await writeFile(path.join(release, ".installer-release.json"), marker);

  await expect(detectReleaseInstallationType(pathToFileURL(module).href)).resolves.toBe(type);
});

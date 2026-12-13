import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkoutContainment,
  LiveCheckoutSourceMissing,
  liveCheckoutBase,
  readInstalledRevision,
} from "./checkout-base.js";
import pino from "pino";
import type { InstallationConfig } from "../config.js";
import { liveBlocker, liveDevRequirements, type LiveDevFacts } from "./readiness.js";
import { createLiveDev } from "./service.js";
import {
  copyVerifiedLabSource,
  labBuildSourceBlocker,
  labReleaseChangeBlocker,
} from "../lab-self-update-runtime.js";

const REVISION = "6ec897ce7bb1c9af5b07677c8c2be48957863c8b";

/** A Lab that is serving the live interface; each case breaks one thing. */
const SERVING: LiveDevFacts = {
  addressProblem: null,
  type: "lab",
  installedRevision: REVISION,
  releaseProblem: null,
  sourceDirectory: "/fixture/source",
  checkoutExists: true,
  checkoutHasInstalled: "yes",
  preparation: { state: "idle", sourceMissing: false },
  prepared: true,
  server: { state: "ready", detail: null },
};
const NOT_STARTED = { checkoutExists: false, checkoutHasInstalled: null, prepared: false };

describe("live dev readiness", () => {
  const cases: [name: string, change: Partial<LiveDevFacts>, unmet: string | null][] = [
    ["a serving Lab", {}, null],
    [
      "a Lab on a local-only installation",
      { addressProblem: "Live dev mode needs the installation's private .ts.net HTTPS address." },
      "address",
    ],
    [
      "a Lab whose installed build was found nowhere",
      { ...NOT_STARTED, preparation: { state: "failed", sourceMissing: true } },
      "source",
    ],
    [
      "a Lab whose selected release cannot be read",
      {
        ...NOT_STARTED,
        installedRevision: null,
        releaseProblem: "Check the selected Host release.",
      },
      "source",
    ],
    [
      "a Lab still fetching and preparing, which blames nothing yet",
      { ...NOT_STARTED, preparation: { state: "running", sourceMissing: false } },
      "checkout",
    ],
  ];
  it.each(cases)("%s", (_name, change, unmet) => {
    const requirements = liveDevRequirements({ ...SERVING, ...change });
    const first = requirements.find((requirement) => !requirement.met);
    expect(first?.id ?? null).toBe(unmet);
    expect(liveBlocker(requirements)).toBe(first?.detail ?? null);
  });

  it("keeps a Lab live when its checkout lacks the installed build, and says so", () => {
    const requirements = liveDevRequirements({ ...SERVING, checkoutHasInstalled: "no" });
    expect(liveBlocker(requirements)).toBeNull();
    expect(requirements.find((requirement) => requirement.id === "source")?.detail).toBeTruthy();
  });

  it("explains why an unnamed installed release blocks self-updates while Lab is serving", () => {
    const requirements = liveDevRequirements({
      ...SERVING,
      installedRevision: null,
      checkoutHasInstalled: null,
    });
    expect(liveBlocker(requirements)).toBeNull();
    expect(requirements.find(({ id }) => id === "server")?.met).toBe(true);
    expect(requirements.find(({ id }) => id === "source")?.detail ?? "").toMatch(
      /installer.*recorded source commit/i,
    );
  });

  it("gives a Stable installation no blocker, because Stable is a choice", () => {
    expect(liveBlocker(liveDevRequirements({ ...SERVING, type: "stable" }))).toBeNull();
  });
});

// A developer's own Git settings, such as commit signing or hooks, must not reach these repositories.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

describe("live checkout starting point", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  function git(repository: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd: repository, encoding: "utf8", env: GIT_ENV }).trim();
  }

  /** A published repository, and an installation source folder cloned from it. */
  function installation(): { origin: string; source: string; published: string } {
    const root = mkdtempSync(path.join(tmpdir(), "live-base-"));
    folders.push(root);
    const origin = path.join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "--quiet", "--initial-branch=main");
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "release");
    const source = path.join(root, "source");
    git(root, "clone", "--quiet", origin, source);
    return { origin, source, published: git(origin, "rev-parse", "HEAD") };
  }

  it("starts from the installed build, fetching a published commit the source folder lacks", async () => {
    const { origin, source, published } = installation();
    await expect(liveCheckoutBase(source, published)).resolves.toBe(published);
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "newer release");
    const newer = git(origin, "rev-parse", "HEAD");
    await expect(liveCheckoutBase(source, newer)).resolves.toBe(newer);
  });

  it("refuses a build whose commit cannot be found instead of starting from main", async () => {
    const { source } = installation();
    const elsewhere = "6ec897ce7bb1c9af5b07677c8c2be48957863c8b";
    await expect(liveCheckoutBase(source, elsewhere)).rejects.toBeInstanceOf(
      LiveCheckoutSourceMissing,
    );
  });

  it("reads a commit the live checkout does not hold as not contained", async () => {
    const { origin, source, published } = installation();
    await expect(checkoutContainment(source, published, published)).resolves.toBe("yes");
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "built elsewhere");
    await expect(
      checkoutContainment(source, git(origin, "rev-parse", "HEAD"), published),
    ).resolves.toBe("no");
  });

  it("checks the reported checkout revision when HEAD moves after the status read", async () => {
    const { source, published: reportedHead } = installation();
    git(source, "commit", "--quiet", "--allow-empty", "-m", "new installed build");
    const installed = git(source, "rev-parse", "HEAD");

    await expect(checkoutContainment(source, installed, reportedHead)).resolves.toBe("no");
  });

  it("refuses to copy a moved checkout under the Lab build lock", async () => {
    const { source: checkout, published: previous } = installation();
    const root = path.dirname(checkout);
    const hostReleaseLink = path.join(root, "host-release");
    const lock = path.join(root, "lock");
    mkdirSync(hostReleaseLink);
    git(checkout, "commit", "--quiet", "--allow-empty", "-m", "installed build");
    const installed = git(checkout, "rev-parse", "HEAD");
    const marker = path.join(hostReleaseLink, ".installer-release.json");
    writeFileSync(marker, JSON.stringify({ revision: installed }));
    const source = {
      checkout,
      hostReleaseLink,
      coordinatorReleaseLink: hostReleaseLink,
      expectedHead: installed,
      lock,
    };
    let copies = 0;
    async function copy() {
      expect(existsSync(path.join(lock, "owner.json"))).toBe(true);
      copies++;
    }

    await expect(labBuildSourceBlocker(source)).resolves.toBeNull();
    git(checkout, "checkout", "--quiet", "--detach", previous);
    await expect(copyVerifiedLabSource(source, copy)).rejects.toThrow(/changed after its revision/);
    expect(copies).toBe(0);

    git(checkout, "checkout", "--quiet", "main");
    writeFileSync(marker, "{damaged");
    await expect(copyVerifiedLabSource(source, copy)).rejects.toThrow(/could not be verified/);
    expect(copies).toBe(0);
    writeFileSync(marker, JSON.stringify({ revision: installed }));
    await copyVerifiedLabSource(source, copy);
    expect(copies).toBe(1);
  });

  it("refuses a newer installed coordinator even when the Host build is contained", async () => {
    const { origin, source: checkout, published: head } = installation();
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "new coordinator");
    const coordinatorCommit = git(origin, "rev-parse", "HEAD");
    const hostReleaseLink = path.join(path.dirname(checkout), "host-release");
    const coordinatorReleaseLink = path.join(path.dirname(checkout), "coordinator-release");
    mkdirSync(hostReleaseLink);
    mkdirSync(coordinatorReleaseLink);
    writeFileSync(
      path.join(hostReleaseLink, ".installer-release.json"),
      JSON.stringify({ revision: head }),
    );
    writeFileSync(
      path.join(coordinatorReleaseLink, ".installer-release.json"),
      JSON.stringify({ revision: coordinatorCommit }),
    );
    const source = { checkout, hostReleaseLink, coordinatorReleaseLink };
    expect((await labBuildSourceBlocker(source)) ?? "").toMatch(/coordinator build/i);

    git(checkout, "pull", "--quiet", "--ff-only");
    await expect(labBuildSourceBlocker(source)).resolves.toBeNull();
  });

  it("records the dirty files observed immediately before the locked Lab copy", async () => {
    const { source: checkout, published: expectedHead } = installation();
    const root = path.dirname(checkout);
    const hostReleaseLink = path.join(root, "installed");
    const lock = path.join(root, "lock");
    mkdirSync(hostReleaseLink);
    writeFileSync(
      path.join(hostReleaseLink, ".installer-release.json"),
      JSON.stringify({ revision: expectedHead }),
    );
    const source = {
      checkout,
      hostReleaseLink,
      coordinatorReleaseLink: hostReleaseLink,
      expectedHead,
      lock,
    };
    await expect(labBuildSourceBlocker(source)).resolves.toBeNull();
    writeFileSync(path.join(checkout, "new-file.txt"), "Fixture file saved before copying");
    const result = await copyVerifiedLabSource(source, async () => {
      expect(existsSync(path.join(lock, "owner.json"))).toBe(true);
    });

    expect(result).toMatchObject({
      source: { head: expectedHead, dirty: [{ file: "new-file.txt", claimedBy: null }] },
    });
  });

  it("revalidates both installed revisions at the Host cutover and the coordinator handoff", async () => {
    const { source, published } = installation();
    const root = path.dirname(source);
    const hostReleaseLink = path.join(root, "host-release");
    const coordinatorReleaseLink = path.join(root, "coordinator-release");
    const release = path.join(root, "lab-candidate");
    const marker = ".installer-release.json";
    for (const directory of [hostReleaseLink, coordinatorReleaseLink, release])
      mkdirSync(directory);
    writeFileSync(path.join(hostReleaseLink, marker), JSON.stringify({ revision: published }));
    writeFileSync(
      path.join(coordinatorReleaseLink, marker),
      JSON.stringify({ revision: published }),
    );
    writeFileSync(
      path.join(release, marker),
      JSON.stringify({
        revision: published,
        lab: {
          verifiedInstalled: {
            // Use native realpath so Windows expands 8.3 temp paths to match fs.promises.realpath.
            host: { release: realpathSync.native(hostReleaseLink), revision: published },
            coordinator: {
              release: realpathSync.native(coordinatorReleaseLink),
              revision: published,
            },
          },
        },
      }),
    );
    const selection = {
      release,
      hostReleaseLink,
      coordinatorReleaseLink,
      component: "host" as const,
      previous: hostReleaseLink,
    };
    await expect(labReleaseChangeBlocker(selection)).resolves.toBeNull();

    const newer = "a".repeat(40);
    writeFileSync(path.join(coordinatorReleaseLink, marker), JSON.stringify({ revision: newer }));
    await expect(labReleaseChangeBlocker(selection)).resolves.toMatch(
      /installed coordinator build changed/,
    );
    writeFileSync(
      path.join(coordinatorReleaseLink, marker),
      JSON.stringify({ revision: published }),
    );
    writeFileSync(path.join(hostReleaseLink, marker), JSON.stringify({ revision: newer }));
    await expect(labReleaseChangeBlocker(selection)).resolves.toMatch(
      /installed Host build changed/,
    );

    const coordinatorSelection = {
      ...selection,
      component: "coordinator" as const,
      previous: coordinatorReleaseLink,
    };
    expect((await labReleaseChangeBlocker(coordinatorSelection)) ?? "").toMatch(
      /installed Host build changed/,
    );
    await expect(
      labReleaseChangeBlocker({ ...coordinatorSelection, hostReleaseLink: release }),
    ).resolves.toBeNull();
  });

  it("requires the installed commit object even when the checkout is shallow", async () => {
    const { origin, published } = installation();
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "newer checkout");
    const root = path.dirname(origin);
    const checkout = path.join(root, "shallow");
    git(root, "clone", "--quiet", "--depth", "1", pathToFileURL(origin).href, checkout);
    const head = git(checkout, "rev-parse", "HEAD");
    await expect(checkoutContainment(checkout, published, head)).resolves.toBe("no");
    git(checkout, "fetch", "--quiet", "--depth", "1", "origin", published);
    await expect(checkoutContainment(checkout, published, head)).resolves.toBe("probably-not");
  });

  it("refuses a provably older checkout even when its history is shallow", async () => {
    const { origin, published } = installation();
    const root = path.dirname(origin);
    const checkout = path.join(root, "shallow");
    git(root, "clone", "--quiet", "--depth", "1", pathToFileURL(origin).href, checkout);
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "installed upgrade");
    const installed = git(origin, "rev-parse", "HEAD");
    git(checkout, "fetch", "--quiet", "origin", installed);
    expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
    await expect(checkoutContainment(checkout, installed, published)).resolves.toBe("no");
  });

  it("refuses a commit that arrived without its history", async () => {
    const { origin, source } = installation();
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "second");
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "third");
    const tip = git(origin, "rev-parse", "HEAD");
    const root = path.dirname(origin);
    git(root, "clone", "--quiet", "--depth", "1", pathToFileURL(origin).href, "shallow");
    // What the on-screen fix does when pointed at a shallow checkout by mistake.
    git(source, "fetch", "--quiet", path.join(root, "shallow"), tip);
    git(source, "remote", "remove", "origin");
    await expect(liveCheckoutBase(source, tip)).rejects.toBeInstanceOf(LiveCheckoutSourceMissing);
  });

  it("uses the source-update receipt when the installer marker is absent", async () => {
    const { source, published } = installation();
    writeFileSync(
      path.join(source, ".installation-source.json"),
      JSON.stringify({ sourceCommit: published }),
    );
    git(source, "remote", "remove", "origin");
    const installed = await readInstalledRevision(source);
    expect(installed).toBe(published);
    await expect(liveCheckoutBase(source, installed)).resolves.toBe(published);
  });

  it("starts a release that names no commit from main, as before", async () => {
    const { source } = installation();
    writeFileSync(path.join(source, ".installer-release.json"), "{}");
    const unnamed = await readInstalledRevision(source);
    expect(unnamed).toBeNull();
    await expect(liveCheckoutBase(source, unnamed)).resolves.toBe("origin/main");
    const input = { checkout: source, hostReleaseLink: source, coordinatorReleaseLink: source };
    await expect(labBuildSourceBlocker(input)).resolves.toMatch(
      /installer.*recorded source commit/i,
    );
  });
});

describe("live dev service", () => {
  it("judges readiness from a type changed a moment ago, not from its cached one", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "live-type-"));
    // Local-only, so no dev server is ever started.
    const liveDev = createLiveDev({
      config: {
        public: { origin: "http://localhost:6770" },
        stateDir,
        deployment: { hostReleaseLink: path.join(stateDir, "releases", "host-current") },
      } as unknown as InstallationConfig,
      logger: pino({ level: "silent" }),
      ownerSession: () => false,
      secureCookies: false,
    });
    try {
      await liveDev.sync();
      expect(liveBlocker((await liveDev.status()).requirements ?? [])).toBeNull();
      writeFileSync(
        path.join(stateDir, "installation-type.json"),
        JSON.stringify({ version: 1, type: "lab", changedAt: "2026-12-09T00:00:00.000Z" }),
      );
      await liveDev.sync();
      expect(liveBlocker((await liveDev.status()).requirements ?? [])).not.toBeNull();
    } finally {
      await liveDev.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

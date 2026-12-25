import { SkillLibrary } from "../../orchestration-skills/internal/library.js";
import type { InstallationSkill } from "@getpaseo/protocol/skill-library";
import {
  collectInstallationSkills,
  mergeInstallationSkills,
  installationSkillsSettled,
  projectInstallationSkills,
} from "./skill-catalog.js";
import { InstallationSkillPackages } from "./skill-packages.js";
import type { SkillFiles } from "../../orchestration-skills/internal/inventory.js";
import { packageHash } from "../../orchestration-skills/internal/inventory.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import {
  InstallationSettingsSchema,
  type InstallationSettings,
} from "@getpaseo/protocol/installation-settings";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type { InstallationConfig } from "../config.js";
import { writePrivateFileAtomicSync } from "../../private-files.js";
import { ACCOUNT_ORDER_MOVES_SETTINGS_FILE } from "./account-order-moves-file.js";
import { z } from "zod";
import {
  createGatewayDefinitionsStore,
  GATEWAY_DEFINITIONS_FILE,
  GatewayDefinitionsUnavailableError,
  splitGatewayDefinitions,
} from "./gateway-definitions-file.js";
import {
  createInstallationSettings,
  createSettingsJournal,
  gatewayDefinitionsStore,
  installationHostInstructions,
} from "./runtime.js";
import { nativeHostInstallationInstructions } from "./instructions.js";
import { SettingsEnvironmentFake } from "./fakes.js";
import { InstallationSettingsService, SettingsBackupSchema } from "./service.js";

test("private filesystem journal preserves migration, edits, and recoverable policy backups", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const host = new SettingsEnvironmentFake("host");
    const container = new SettingsEnvironmentFake("container");
    host.config.appendSystemPrompt = "Host policy";
    container.config.appendSystemPrompt = "Container policy";
    const journal = createSettingsJournal(directory);
    const service = new InstallationSettingsService(journal, [host, container]);
    await service.reconcile();
    const restored = new InstallationSettingsService(createSettingsJournal(directory), [
      host,
      container,
    ]);
    expect(restored.snapshot()).toEqual(service.snapshot());
    await restored.update({
      expectedRevision: 1,
      settings: { appendSystemPrompt: "Shared policy" },
    });
    await restored.reconcile();
    expect(journal.read()).toEqual(restored.snapshot());
    const backups = path.join(directory, "backups");
    const files = readdirSync(backups);
    expect(files).toHaveLength(4);
    const receipts = files.map((file) =>
      SettingsBackupSchema.parse(JSON.parse(readFileSync(path.join(backups, file), "utf8"))),
    );
    const migration = receipts.find((receipt) => receipt.reason === "initial-migration");
    expect(migration?.observations.host.appendSystemPrompt).toBe("Host policy");
    expect(migration?.observations.container.appendSystemPrompt).toBe("Container policy");
    if (process.platform !== "win32") {
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(backups).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(directory, "state.json")).mode & 0o777).toBe(0o600);
      for (const file of files) expect(statSync(path.join(backups, file)).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(directory).sort()).toEqual(["backups", "skill-packages", "state.json"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("with the account order setting saved, an older coordinator still reads state.json", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const host = new SettingsEnvironmentFake("host");
    const container = new SettingsEnvironmentFake("container");
    const service = new InstallationSettingsService(createSettingsJournal(directory), [
      host,
      container,
    ]);
    const initial = await service.reconcile();
    await service.update({
      expectedRevision: initial.revision,
      settings: { accountOrderMoves: { enabled: true, afterLast: "ask" } },
    });

    // What a coordinator from before the setting reads: state.json without accountOrderMoves.
    const state = path.join(directory, "state.json");
    const text = readFileSync(state, "utf8");
    expect(text).not.toContain("accountOrderMoves");
    InstallationSettingsSchema.omit({ accountOrderMoves: true }).parse(JSON.parse(text).settings);
    expect(readdirSync(directory)).toContain(ACCOUNT_ORDER_MOVES_SETTINGS_FILE);
    expect(createSettingsJournal(directory).read()).toEqual(service.snapshot());

    // After a rollback the older coordinator edits state.json; the setting comes back after the
    // next upgrade, and its own edit wins.
    const raw = JSON.parse(text);
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: raw.revision + 1,
        settings: { ...raw.settings, appendSystemPrompt: "Edited after rollback" },
      }),
      { mode: 0o600 },
    );
    const upgradedAgain = createSettingsJournal(directory).read();
    expect(upgradedAgain?.settings?.appendSystemPrompt).toBe("Edited after rollback");
    expect(upgradedAgain?.settings?.accountOrderMoves).toEqual({ enabled: true, afterLast: "ask" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a save that stopped between the setting's file and state.json reopens as before it", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const host = new SettingsEnvironmentFake("host");
    const container = new SettingsEnvironmentFake("container");
    const service = new InstallationSettingsService(createSettingsJournal(directory), [
      host,
      container,
    ]);
    const initial = await service.reconcile();
    const on = await service.update({
      expectedRevision: initial.revision,
      settings: { accountOrderMoves: { enabled: true, afterLast: "wait" } },
    });
    const state = path.join(directory, "state.json");
    const movesFile = path.join(directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE);
    const committedState = readFileSync(state, "utf8");
    // The next save turns moves off and stops right after the setting's first write: the file
    // holds the new value, unmarked, and state.json still holds the earlier text.
    await service.update({
      expectedRevision: on.revision,
      settings: { accountOrderMoves: { enabled: false, afterLast: "wait" } },
    });
    const pending = { ...JSON.parse(readFileSync(movesFile, "utf8")), committed: false };
    writeFileSync(movesFile, JSON.stringify(pending), { mode: 0o600 });
    writeFileSync(state, committedState, { mode: 0o600 });
    const reopened = createSettingsJournal(directory).read();
    expect(reopened?.settings?.accountOrderMoves).toEqual({ enabled: true, afterLast: "wait" });

    // A rollback to an older coordinator, which saves something else under the very revision the
    // stopped save meant to use; after the upgrade the earlier value still holds.
    const raw = JSON.parse(committedState);
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: on.revision + 1,
        settings: { ...raw.settings, appendSystemPrompt: "Saved by an older coordinator" },
      }),
      { mode: 0o600 },
    );
    const upgraded = createSettingsJournal(directory).read();
    expect(upgraded?.settings?.appendSystemPrompt).toBe("Saved by an older coordinator");
    expect(upgraded?.settings?.accountOrderMoves).toEqual({ enabled: true, afterLast: "wait" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Injects one failure into a save's writes and flushes while armed. */
function journalFaults(fails: string) {
  const faults = {
    armed: false,
    /** A second save after both flushes failed: flushes still fail, or it stops at state.json. */
    second: null as "still-failing" | "stops" | null,
    markedBeforeStateOnDisk: false,
  };
  let movesWrites = 0;
  let stateOnDisk = false;
  let stateFlushes = 0;
  const writeFile = (file: string, text: string) => {
    if (faults.second === "stops" && file.endsWith("state.json"))
      throw new Error("No space left on device");
    if (faults.armed) {
      let at = "state";
      if (file.endsWith(ACCOUNT_ORDER_MOVES_SETTINGS_FILE)) {
        movesWrites += 1;
        at = movesWrites === 1 ? "moves-pending" : "moves-mark";
      }
      if (at === fails) throw new Error("No space left on device");
      if (at === "moves-mark" && !stateOnDisk) faults.markedBeforeStateOnDisk = true;
      if (at === "state" && fails === "state-after-rename") {
        writePrivateFileAtomicSync(file, text);
        throw new Error("Operation not permitted");
      }
    }
    writePrivateFileAtomicSync(file, text);
  };
  // Fails the first flush of state.json while armed, or every one.
  const sync = (file: string) => {
    if (faults.second === "still-failing" && file.endsWith("state.json"))
      throw new Error("Input/output error");
    if (!faults.armed || !file.endsWith("state.json")) return;
    stateFlushes += 1;
    if (fails === "state-sync" || (fails === "state-sync-once" && stateFlushes === 1))
      throw new Error("Input/output error");
    stateOnDisk = true;
  };
  return { faults, writeFile, sync };
}

/** Every flush of state.json fails for a journal opened with this. */
const failingFlush = (file: string) => {
  if (file.endsWith("state.json")) throw new Error("Input/output error");
};

/** Whether the account order setting's file is marked committed. */
const markOf = (directory: string) =>
  JSON.parse(readFileSync(path.join(directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE), "utf8"))
    .committed;

/**
 * After both flushes of the first save failed, the setting stays pending. If the renamed
 * state.json survives, it is read with its own setting: the new switch and the new order
 * together, never one without the other. Then an optional second save, and a crash that loses
 * whatever state.json never reached the disk.
 */
async function afterBothFlushesFail(context: {
  service: InstallationSettingsService;
  faults: ReturnType<typeof journalFaults>["faults"];
  directory: string;
  revision: number;
  second: "still-failing" | "stops" | null;
  durableBefore: string;
  order: (settings: InstallationSettings | null | undefined) => unknown;
}) {
  const { directory, second, order } = context;
  expect(markOf(directory)).toBe(false);
  const survived = createSettingsJournal(directory, { sync: failingFlush, warn: () => {} }).read()
    ?.settings;
  expect({ moves: survived?.accountOrderMoves, order: order(survived) }).toEqual({
    moves: { enabled: true, afterLast: "wait" },
    order: ["Work", "Home"],
  });
  expect(markOf(directory)).toBe(false);
  if (second !== null) await secondSave(second, context);
  // A second save that met working flushes put the first save's state.json on disk first.
  if (second !== "stops")
    writeFileSync(path.join(directory, "state.json"), context.durableBefore, { mode: 0o600 });
}

/** A second save after the first one's flushes failed; one that is refused writes nothing. */
async function secondSave(
  second: "still-failing" | "stops",
  context: {
    service: InstallationSettingsService;
    faults: ReturnType<typeof journalFaults>["faults"];
    directory: string;
    revision: number;
  },
) {
  const movesPath = path.join(context.directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE);
  const state = path.join(context.directory, "state.json");
  const recordBefore = readFileSync(movesPath, "utf8");
  const stateBefore = readFileSync(state, "utf8");
  context.faults.second = second;
  const retry = context.service.update({
    expectedRevision: context.revision,
    settings: { appendSystemPrompt: "Second" },
  });
  await expect(retry).rejects.toThrow(
    second === "still-failing" ? "has not reached the disk" : "No space left on device",
  );
  context.faults.second = null;
  if (second === "still-failing") {
    expect(readFileSync(movesPath, "utf8")).toBe(recordBefore);
    expect(readFileSync(state, "utf8")).toBe(stateBefore);
  }
}

/**
 * One save turns moves on and reorders a family whose accounts carry no places (as an older
 * client sends it), so the coordinator stores new places in the same snapshot. A failure is
 * injected at one write or flush of that save. The setting is marked committed only after
 * state.json is on disk. After both flushes fail, a second save either meets flushes that still
 * fail (it is refused before writing anything) or flushes that work again but stops before its
 * own state.json (it first settles the earlier save).
 */
test.each([
  { boundary: "the setting's first write", fails: "moves-pending", saved: false },
  { boundary: "the state.json write", fails: "state", saved: false },
  { boundary: "the mark after state.json", fails: "moves-mark", saved: true },
  { boundary: "a step after the state.json rename", fails: "state-after-rename", saved: true },
  { boundary: "the first flush of state.json", fails: "state-sync-once", saved: true },
  { boundary: "both flushes of state.json", fails: "state-sync", saved: false },
  {
    boundary: "a retry while flushes still fail",
    fails: "state-sync",
    saved: false,
    second: "still-failing",
  },
  {
    boundary: "a retry that stops before state.json",
    fails: "state-sync",
    saved: false,
    second: "stops",
  },
] as const)(
  "a failure at $boundary leaves reply, live state and reopened state in agreement",
  async (row) => {
    const { fails, saved } = row;
    const second = "second" in row ? row.second : null;
    const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
    try {
      const { faults, writeFile, sync } = journalFaults(fails);
      const host = new SettingsEnvironmentFake("host");
      const container = new SettingsEnvironmentFake("container");
      host.config.providers = {
        "claude-home": { extends: "claude", label: "Home", enabled: true },
        "claude-work": { extends: "claude", label: "Work", enabled: true },
      };
      const service = new InstallationSettingsService(
        createSettingsJournal(directory, { writeFile, sync, warn: () => {} }),
        [host, container],
      );
      const initial = await service.reconcile();
      // The family's accounts by their stored places; unstamped places read as missing.
      const order = (settings: InstallationSettings | null | undefined) => {
        const family = (settings?.providerDefinitions ?? []).filter(
          (entry) => entry.policy.label === "Home" || entry.policy.label === "Work",
        );
        if (family.some((entry) => entry.policy.order === undefined)) return "no stored places";
        return family
          .toSorted((left, right) => left.policy.order! - right.policy.order!)
          .map((entry) => entry.policy.label);
      };
      expect(order(initial.settings)).toEqual(["Home", "Work"]);
      // An older client: Work first, places dropped.
      const definitions = structuredClone(initial.settings?.providerDefinitions ?? []);
      for (const entry of definitions) delete entry.policy.order;
      const work = definitions.findIndex((entry) => entry.policy.label === "Work");
      const reordered = [definitions[work]!, ...definitions.filter((_, index) => index !== work)];

      const state = path.join(directory, "state.json");
      const durableBefore = readFileSync(state, "utf8");
      faults.armed = true;
      const reply = service.update({
        expectedRevision: initial.revision,
        settings: {
          providerDefinitions: reordered,
          accountOrderMoves: { enabled: true, afterLast: "wait" },
        },
      });
      if (saved) await expect(reply).resolves.toBeDefined();
      else
        await expect(reply).rejects.toThrow(
          fails === "state-sync" ? "Input/output error" : "No space left on device",
        );
      faults.armed = false;
      expect(faults.markedBeforeStateOnDisk).toBe(false);
      if (fails === "state-sync")
        await afterBothFlushesFail({
          service,
          faults,
          directory,
          revision: initial.revision,
          second,
          durableBefore,
          order,
        });
      if (fails === "moves-mark") {
        // The mark is repaired only once state.json is on disk.
        createSettingsJournal(directory, { sync: failingFlush, warn: () => {} }).read();
        expect(markOf(directory)).toBe(false);
      }

      const firstSave = { moves: { enabled: true, afterLast: "wait" }, order: ["Work", "Home"] };
      const before = { moves: undefined, order: ["Home", "Work"] };
      const live = service.snapshot().settings;
      expect({ moves: live?.accountOrderMoves, order: order(live) }).toEqual(
        saved ? firstSave : before,
      );
      // Every reopen reads one whole save: the switch and the order from the same one.
      const expected = saved || second === "stops" ? firstSave : before;
      const reopened = createSettingsJournal(directory).read()?.settings;
      expect({ moves: reopened?.accountOrderMoves, order: order(reopened) }).toEqual(expected);
      if (fails === "moves-mark") expect(markOf(directory)).toBe(true);

      // A rollback to an older coordinator edits state.json; after the upgrade the outcome holds.
      const raw = JSON.parse(readFileSync(state, "utf8"));
      writeFileSync(
        state,
        JSON.stringify({
          ...raw,
          revision: raw.revision + 1,
          settings: { ...raw.settings, appendSystemPrompt: "Older" },
        }),
        { mode: 0o600 },
      );
      const upgraded = createSettingsJournal(directory).read()?.settings;
      expect(upgraded?.accountOrderMoves).toEqual(expected.moves);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("corrupt persisted state fails closed without replacing it", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const file = path.join(directory, "state.json");
    writeFileSync(file, "invalid JSON", { mode: 0o600 });
    expect(() => createSettingsJournal(directory).read()).toThrow();
    expect(readFileSync(file, "utf8")).toBe("invalid JSON");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("host authority uses the installer skill path outside coordinator state", () => {
  const stateDir = "/private/installation/state/coordinator";
  const expected = nativeHostInstallationInstructions(
    "/private/installation/skills/installation-maintenance/SKILL.md",
  );
  expect(
    installationHostInstructions({
      stateDir,
      ownerPasswordFile: "/private/installation/owner-password",
    }),
  ).toBe(expected);
  expect(installationHostInstructions({ stateDir })).toBe(expected);
});

test("shared skill storage retains verified content privately without environment paths", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-packages-"));
  try {
    const files = new Map([
      [
        "SKILL.md",
        Buffer.from("---\nname: example\ndescription: Example\n---\nShared instructions\n"),
      ],
    ]);
    const pkg = {
      name: "example",
      source: null,
      sha256: packageHash(files),
      files: [
        {
          path: "SKILL.md",
          content: files.get("SKILL.md")!.toString("base64"),
          executable: false,
        },
      ],
    };
    const store = new InstallationSkillPackages(directory);
    const definition = store.save(pkg);
    expect(definition).toEqual({
      name: pkg.name,
      source: null,
      sha256: pkg.sha256,
      identity: `content:${pkg.sha256}`,
    });
    expect(JSON.stringify(definition)).not.toContain("Shared instructions");
    expect(new InstallationSkillPackages(directory).read(definition)).toEqual(pkg);
    expect(() => store.read({ ...definition, identity: "different" })).toThrow(
      "conflicting identity",
    );
    expect(store.save({ ...pkg, name: "alias" })).toEqual({
      ...definition,
      name: "alias",
    });
    expect(readdirSync(directory)).toEqual([`${pkg.sha256}.json`]);
    const file = path.join(directory, `${pkg.sha256}.json`);
    if (process.platform !== "win32") {
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    writeFileSync(file, "corrupt retained package");
    expect(() => store.read(definition)).toThrow();
    expect(() => store.save(pkg)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("corrupt retained package");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared skill collection preserves both environments and reports conflicting versions", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-catalog-"));
  try {
    const store = new InstallationSkillPackages(path.join(directory, "packages"));
    const observations: Record<string, InstallationSkill[]> = {};
    for (const environment of ["host", "container"]) {
      const home = path.join(directory, environment);
      for (const name of ["shared", environment]) {
        const target = path.join(home, ".agents/skills", name);
        mkdirSync(target, { recursive: true });
        writeFileSync(
          path.join(target, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${environment}\n---\n${environment} instructions\n`,
        );
        writeFileSync(
          path.join(target, ".vorteo-skill-source.json"),
          JSON.stringify({
            repository: "example/skills",
            directory: name,
            revision: environment === "host" ? "a".repeat(40) : "b".repeat(40),
          }),
        );
      }
      const library = new SkillLibrary(path.join(home, "state"), home);
      observations[environment] = await collectInstallationSkills(
        { readSkillLibrary: (request) => library.read(request) },
        store,
      );
    }
    const merged = mergeInstallationSkills(observations);
    expect(merged.definitions.map((entry) => entry.identity)).toEqual([
      "github:example/skills/container",
      "github:example/skills/host",
      "github:example/skills/shared",
    ]);
    expect(merged.conflicts).toEqual([
      {
        identity: "github:example/skills/shared",
        candidates: {
          host: [observations.host.find((entry) => entry.name === "shared")],
          container: [observations.container.find((entry) => entry.name === "shared")],
        },
      },
    ]);
    expect(readdirSync(path.join(directory, "packages"))).toHaveLength(4);
    expect(JSON.stringify(merged)).not.toContain(directory);
    for (const definitions of Object.values(observations))
      for (const definition of definitions)
        expect(store.read(definition).sha256).toBe(definition.sha256);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one environment's different copies of a skill keep the shared library's copy", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-duplicates-"));
  try {
    const store = new InstallationSkillPackages(path.join(directory, "packages"));
    const home = path.join(directory, "host");
    // As on a real Mac: Claude Code holds the same copy as the shared library.
    for (const [folder, body] of [
      [".agents/skills", "shared library copy"],
      [".claude/skills", "shared library copy"],
      [".codex/skills", "Codex copy with extras"],
    ]) {
      const target = path.join(home, folder, "writing");
      mkdirSync(target, { recursive: true });
      writeFileSync(
        path.join(target, "SKILL.md"),
        `---\nname: writing\ndescription: writing\n---\n${body}\n`,
      );
    }
    const library = new SkillLibrary(path.join(home, "state"), home);
    const collected = await collectInstallationSkills(
      { readSkillLibrary: (request) => library.read(request) },
      store,
    );
    const kept = collected.filter((entry) => entry.name === "writing");
    expect(kept).toHaveLength(1);
    const instructions = store.read(kept[0]).files.find((file) => file.path === "SKILL.md");
    expect(Buffer.from(instructions?.content ?? "", "base64").toString()).toContain(
      "shared library copy",
    );
    expect(mergeInstallationSkills({ host: collected }).conflicts).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared skill projection installs verified content and provider discovery without repeated writes", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-projection-"));
  try {
    const store = new InstallationSkillPackages(path.join(directory, "packages"));
    const files = new Map([
      ["SKILL.md", Buffer.from("---\nname: shared\ndescription: Shared\n---\nInstructions\n")],
    ]);
    const definition = store.save({
      name: "shared",
      source: null,
      sha256: packageHash(files),
      files: [
        {
          path: "SKILL.md",
          content: files.get("SKILL.md")!.toString("base64"),
          executable: false,
        },
      ],
    });
    for (const environment of ["host", "container"]) {
      const home = path.join(directory, environment);
      const library = new SkillLibrary(path.join(home, "state"), home);
      const port = {
        readSkillLibrary: library.read.bind(library),
        changeSkillLibrary: library.change.bind(library),
      };
      expect(await installationSkillsSettled(port, [definition])).toBe(false);
      await projectInstallationSkills(port, [definition], store);
      expect(await installationSkillsSettled(port, [definition])).toBe(true);
      const history = await library.read({ kind: "audit" });
      await projectInstallationSkills(port, [definition], store);
      expect(await library.read({ kind: "audit" })).toEqual(history);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("canonical settings refuse skill references without verified stored packages", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-reference-"));
  try {
    const journal = createSettingsJournal(directory);
    const service = new InstallationSettingsService(journal, [
      new SettingsEnvironmentFake("host"),
      new SettingsEnvironmentFake("container"),
    ]);
    await service.reconcile();
    const previous = service.snapshot();
    await expect(
      service.update({
        expectedRevision: previous.revision,
        settings: {
          skillLibrary: [
            {
              name: "missing",
              source: null,
              sha256: "a".repeat(64),
              identity: `content:${"a".repeat(64)}`,
            },
          ],
        },
      }),
    ).rejects.toThrow();
    expect(service.snapshot()).toEqual(previous);
    expect(journal.read()).toEqual(previous);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pinned skill preparation retains reviewable bytes and modes without changing canonical settings", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-skill-prepare-"));
  try {
    const journal = createSettingsJournal(directory);
    const service = new InstallationSettingsService(journal, [new SettingsEnvironmentFake("host")]);
    await service.reconcile();
    const original = service.snapshot();
    const source = {
      repository: "owner/repository",
      revision: "a".repeat(40),
      directory: "skills/example",
    };
    const files: SkillFiles = new Map([
      ["SKILL.md", Buffer.from("---\nname: example\ndescription: Example\n---\nReview me\n")],
      ["run.sh", Buffer.from("echo example\n")],
    ]);
    files.executables = new Set(["run.sh"]);
    const download = vi.fn(async () => files);
    const store = new InstallationSkillPackages(path.join(directory, "skill-packages"));
    const prepared = await store.prepare(source, download);
    expect(download).toHaveBeenCalledWith(source);
    expect(prepared.definition.identity).toBe("github:owner/repository/skills/example");
    expect(prepared.package.files.find((file) => file.path === "run.sh")).toEqual({
      path: "run.sh",
      content: files.get("run.sh")!.toString("base64"),
      executable: true,
    });
    expect(store.read(prepared.definition)).toEqual(prepared.package);
    expect(service.snapshot()).toEqual(original);
    expect(journal.read()).toEqual(original);
    await expect(store.prepare({ ...source, revision: "main" }, download)).rejects.toThrow();
    expect(download).toHaveBeenCalledTimes(1);
    await service.update({
      expectedRevision: original.revision,
      settings: { ...original.settings, skillLibrary: [prepared.definition] },
    });
    expect(service.snapshot().settings?.skillLibrary).toEqual([prepared.definition]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// COMPAT(gatewayDefinitionsFile): what a coordinator from before gateway accounts (live/main
// c77182376) accepts in state.json: no gateway account setup, and every provider reference
// names a definition in the same file. The cross-version run of that code is in the change notes.
const PreGatewayAccountSetupSchema = z.strictObject({
  provider: z.enum(["codex", "claude"]),
  creationId: z.string().uuid(),
  signIn: z.literal("full").optional(),
});

function assertPreGatewayState(text: string, gatewayNames: readonly string[]): void {
  for (const name of gatewayNames) expect(text).not.toContain(name.replace(/^managed\//, ""));
  const settings = JSON.parse(text).settings;
  const ids = settings.providerDefinitions.map((entry: InstallationProvider) => {
    if (entry.accountSetup) PreGatewayAccountSetupSchema.parse(entry.accountSetup);
    return entry.id;
  });
  const metadata = settings.metadataGeneration.providers.map(
    (entry: { provider: string }) => entry.provider,
  );
  for (const exclusions of Object.values<Record<string, string[]>>(settings.resourceExclusions)) {
    for (const id of exclusions.providerIds ?? []) expect(ids).toContain(id);
    for (const id of exclusions.metadataProviderIds) expect(metadata).toContain(id);
  }
  for (const policy of Object.values<{ providerIds?: string[] }>(settings.projectPolicies ?? {}))
    for (const id of policy.providerIds ?? []) expect(ids).toContain(id);
  if (settings.primaryConnection) expect(ids).toContain(settings.primaryConnection.providerId);
}

const liveCreation = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
const removedCreation = "0b7c0d47-6a55-4d0c-9c43-37b1e3e9a3c0";
const gatewayEntry = (creationId: string, removed?: true): InstallationProvider => ({
  id: `managed/${creationId}`,
  providerType: "claude",
  ...(removed ? { removed } : {}),
  accountSetup: { provider: "gateway", creationId, address: "https://gateway.example.test" },
  bindings: { host: `gateway-account-${creationId}` },
  policy: { label: "Model gateway" },
});
const claudeId = "c6c1b1f0-5b0f-4d7e-9b44-1f1e8d0c2a11";
const claude: InstallationProvider = {
  id: "managed/claude-work",
  providerType: "claude",
  accountSetup: { provider: "claude", creationId: claudeId },
  bindings: { host: `claude-account-${claudeId}` },
  policy: {},
};
const live = gatewayEntry(liveCreation);
const removed = gatewayEntry(removedCreation, true);

/** Settled settings that name the gateways in every place a provider reference can go. */
async function gatewayState(directory: string) {
  const service = new InstallationSettingsService(createSettingsJournal(directory), [
    new SettingsEnvironmentFake("host"),
  ]);
  await service.reconcile();
  const base = service.snapshot();
  if (!base.settings) throw new Error("expected settled settings");
  return {
    ...base,
    revision: 2,
    settings: {
      ...base.settings,
      providerDefinitions: [live, claude, removed],
      primaryConnection: { providerId: live.id },
      resourceExclusions: {
        host: {
          providerIds: [live.id, removed.id],
          terminalProfileIds: [],
          metadataProviderIds: [live.bindings.host],
        },
      },
      projectPolicies: { "/projects/sample": { providerIds: [claude.id, live.id] } },
      metadataGeneration: {
        providers: [
          { provider: "claude" },
          { provider: live.bindings.host, model: "studio/haiku" },
        ],
      },
    },
  };
}

test("gateways and every reference to them stay out of state.json and come back on read", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const full = await gatewayState(directory);
    const state = path.join(directory, "state.json");
    // A state.json written with inline gateways (the Mac candidate) still reads and converts once.
    writeFileSync(state, JSON.stringify(full), { mode: 0o600 });
    const journal = createSettingsJournal(directory);
    expect(journal.read()).toEqual(full);
    journal.write(full);
    assertPreGatewayState(readFileSync(state, "utf8"), [live.id, removed.id]);
    expect(JSON.parse(readFileSync(state, "utf8")).settings.primaryConnection).toBeNull();
    expect(readdirSync(directory)).toContain(GATEWAY_DEFINITIONS_FILE);
    expect(createSettingsJournal(directory).read()).toEqual(full);

    // An older coordinator after a rollback writes later revisions: its own edits win, the
    // settings it left alone get their gateway references back.
    const raw = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: 4,
        settings: {
          ...raw.settings,
          appendSystemPrompt: "Edited after rollback",
          primaryConnection: { providerId: claude.id },
          projectPolicies: { "/projects/sample": { providerIds: [] } },
          providerDefinitions: [
            claude,
            { ...claude, id: "managed/added-after-rollback", policy: { label: "Added" } },
          ],
        },
      }),
      { mode: 0o600 },
    );
    const upgradedAgain = createSettingsJournal(directory).read();
    expect(upgradedAgain?.revision).toBe(4);
    expect(upgradedAgain?.settings).toEqual({
      ...full.settings,
      appendSystemPrompt: "Edited after rollback",
      primaryConnection: { providerId: claude.id },
      projectPolicies: { "/projects/sample": { providerIds: [live.id] } },
      providerDefinitions: [
        live,
        claude,
        removed,
        { ...claude, id: "managed/added-after-rollback", policy: { label: "Added" } },
      ],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a save that never reached state.json never comes back, in either crash order", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const full = await gatewayState(directory);
    const state = path.join(directory, "state.json");
    const journal = createSettingsJournal(directory);
    journal.write(full); // revision 2, committed
    const committedText = readFileSync(state, "utf8");
    // Revision 3 removes the live gateway from the primary connection and adds nothing else.
    const next = {
      ...full,
      revision: 3,
      settings: { ...full.settings, primaryConnection: { providerId: claude.id } },
    };

    // Crash after the gateway file, before state.json: revision 2 still applies, and after a
    // rollback that writes revision 3 itself, the unfinished entry is not used.
    const { state: nextState, entry } = splitGatewayDefinitions(next);
    gatewayDefinitionsStore(directory).prepare(
      entry,
      JSON.stringify(nextState, null, 2),
      committedText,
    );
    expect(createSettingsJournal(directory).read()).toEqual(full);
    const raw = JSON.parse(committedText);
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: 3,
        settings: { ...raw.settings, appendSystemPrompt: "Old" },
      }),
      { mode: 0o600 },
    );
    expect(createSettingsJournal(directory).read()?.settings).toEqual({
      ...full.settings,
      appendSystemPrompt: "Old",
    });

    // Crash after state.json, before the commit mark: the new state.json is recognised by its
    // checksum, the entry is marked committed on read, and a later rollback keeps it.
    writeFileSync(state, committedText, { mode: 0o600 });
    const commit = gatewayDefinitionsStore(directory).prepare(
      entry,
      JSON.stringify(nextState, null, 2),
      committedText,
    );
    expect(commit).not.toBeNull();
    writeFileSync(state, JSON.stringify(nextState, null, 2), { mode: 0o600 });
    expect(createSettingsJournal(directory).read()).toEqual(next);
    const after = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(state, JSON.stringify({ ...after, revision: 4 }), { mode: 0o600 });
    expect(createSettingsJournal(directory).read()?.settings).toEqual(next.settings);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an older release's edit to a held list keeps the gateway entries the owner put there", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const full = await gatewayState(directory);
    const state = path.join(directory, "state.json");
    createSettingsJournal(directory).write(full);
    // The older release excludes another provider on Host and in the project, and puts codex
    // first for metadata generation: every held list is edited.
    const raw = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: 3,
        settings: {
          ...raw.settings,
          resourceExclusions: {
            host: {
              providerIds: [claude.id],
              terminalProfileIds: [],
              metadataProviderIds: ["codex"],
            },
          },
          projectPolicies: { "/projects/sample": { providerIds: [] } },
          metadataGeneration: { providers: [{ provider: "codex" }, { provider: "claude" }] },
        },
      }),
      { mode: 0o600 },
    );
    const read = createSettingsJournal(directory).read();
    expect(read?.settings?.resourceExclusions.host).toEqual({
      providerIds: [live.id, removed.id, claude.id],
      terminalProfileIds: [],
      metadataProviderIds: [live.bindings.host, "codex"],
    });
    expect(read?.settings?.projectPolicies).toEqual({
      "/projects/sample": { providerIds: [live.id] },
    });
    expect(read?.settings?.metadataGeneration.providers).toEqual([
      { provider: "codex" },
      { provider: "claude" },
      { provider: live.bindings.host, model: "studio/haiku" },
    ]);
    expect(read?.settings?.primaryConnection).toEqual({ providerId: live.id });

    // An emptied metadata generation list turns it off: the gateway stays out, and so does its
    // metadata exclusion, which would otherwise name no metadata provider.
    writeFileSync(
      state,
      JSON.stringify({
        ...raw,
        revision: 4,
        settings: { ...raw.settings, metadataGeneration: { providers: [] } },
      }),
      { mode: 0o600 },
    );
    const emptied = createSettingsJournal(directory).read();
    expect(emptied?.settings?.metadataGeneration.providers).toEqual([]);
    expect(emptied?.settings?.resourceExclusions.host.metadataProviderIds).toEqual([]);
    expect(emptied?.settings?.resourceExclusions.host.providerIds).toEqual([live.id, removed.id]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an unreadable gateway file is moved aside once, pauses gateways, and comes back when restored", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const full = await gatewayState(directory);
    createSettingsJournal(directory).write(full);
    const gatewayFile = path.join(directory, GATEWAY_DEFINITIONS_FILE);
    const good = readFileSync(gatewayFile, "utf8");
    writeFileSync(gatewayFile, "{ not json", { mode: 0o600 });
    const warnings: string[] = [];
    const read = createSettingsJournal(directory, {
      warn: (message) => warnings.push(message),
    }).read();
    // Gateways and every reference to them are unavailable; the rest of the settings load.
    expect(read?.settings?.providerDefinitions).toEqual([claude]);
    expect(read?.settings?.primaryConnection).toBeNull();
    expect(read?.settings?.appendSystemPrompt).toBe(full.settings.appendSystemPrompt);
    expect(warnings).toEqual([
      expect.stringMatching(
        /could not be read when the coordinator started.*Saved gateways are paused and their keys stay on the Host\. To restore them: stop the coordinator, fix the cause, rename the moved file back to gateway-definitions\.json, then start the coordinator\./,
      ),
    ]);
    // Moved aside once, and kept: the gateways are unavailable, not gone.
    const aside = `${gatewayFile}.unreadable`;
    expect(readFileSync(aside, "utf8")).toBe("{ not json");
    expect(
      readdirSync(directory).filter((name) => name.startsWith(GATEWAY_DEFINITIONS_FILE)),
    ).toEqual([`${GATEWAY_DEFINITIONS_FILE}.unreadable`]);
    const journal = createSettingsJournal(directory, { warn: (message) => warnings.push(message) });
    // Later reads and saves without a gateway neither copy nor warn again, nor write a file.
    const later = journal.read();
    if (!later) throw new Error("expected state");
    expect(journal.gatewaysUnavailable?.()).toBe(true);
    journal.write({ ...later, revision: later.revision + 1 });
    expect(warnings).toHaveLength(1);
    expect(
      readdirSync(directory).filter((name) => name.startsWith(GATEWAY_DEFINITIONS_FILE)),
    ).toEqual([`${GATEWAY_DEFINITIONS_FILE}.unreadable`]);
    // Saving a gateway now would leave the unreadable ones behind, so it is refused.
    expect(() =>
      journal.write({
        ...later,
        revision: later.revision + 2,
        settings: { ...later.settings!, providerDefinitions: [claude, live] },
      }),
    ).toThrow(GatewayDefinitionsUnavailableError);
    // Restored while this coordinator runs: still paused, and the file is left exactly as is.
    writeFileSync(gatewayFile, good, { mode: 0o600 });
    journal.write({ ...later, revision: later.revision + 3 });
    expect(journal.gatewaysUnavailable?.()).toBe(true);
    expect(readFileSync(gatewayFile, "utf8")).toBe(good);
    // After a restart the restored file brings every gateway back.
    const restored = createSettingsJournal(directory);
    expect(restored.gatewaysUnavailable?.()).toBe(false);
    expect(restored.read()?.settings).toEqual(full.settings);

    // A commit mark that cannot be written during a read is only reported.
    const { state, entry } = splitGatewayDefinitions(full);
    const text = JSON.stringify(state, null, 2);
    let stored: string | null = null;
    const io = {
      read: () => stored,
      write: (value: string) => {
        stored = value;
      },
      moveAside: () => "unused",
      movedAside: () => false,
    };
    createGatewayDefinitionsStore(io).prepare(entry, text, null);
    const failing: string[] = [];
    const store = createGatewayDefinitionsStore(
      {
        ...io,
        write: () => {
          throw new Error("disk full");
        },
      },
      (message) => failing.push(message),
    );
    expect(store.entryFor(text, full.revision)?.settings?.gateways).toEqual([live, removed]);
    expect(failing).toEqual([expect.stringContaining("disk full")]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a gateway file that breaks while running says so, and the gateways held are written afresh", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-"));
  try {
    const full = await gatewayState(directory);
    const gatewayFile = path.join(directory, GATEWAY_DEFINITIONS_FILE);
    const warnings: string[] = [];
    const journal = createSettingsJournal(directory, { warn: (message) => warnings.push(message) });
    journal.write(full);
    expect(journal.read()).toEqual(full);

    // Holding gateways: the warning says a fresh file is written and the copy must not come back.
    writeFileSync(gatewayFile, "{ not json", { mode: 0o600 });
    journal.write({ ...full, revision: full.revision + 1 });
    expect(warnings).toEqual([
      expect.stringMatching(
        /could not be read while the coordinator was running.*still holds every saved gateway and writes them to a fresh gateway-definitions\.json now\. Do not restore the moved file, which is older: move it to an archive folder\./,
      ),
    ]);
    expect(readFileSync(`${gatewayFile}.unreadable`, "utf8")).toBe("{ not json");
    const reloaded = createSettingsJournal(directory);
    expect(reloaded.read()?.settings).toEqual(full.settings);
    expect(reloaded.gatewaysUnavailable?.()).toBe(false);

    // Holding none: nothing is lost, and the copy can go to an archive folder.
    const none = {
      ...full,
      revision: full.revision + 2,
      settings: {
        ...full.settings,
        providerDefinitions: [claude],
        primaryConnection: null,
        resourceExclusions: {
          host: { providerIds: [], terminalProfileIds: [], metadataProviderIds: [] },
        },
        projectPolicies: { "/projects/sample": { providerIds: [claude.id] } },
        metadataGeneration: { providers: [{ provider: "claude" }] },
      },
    };
    reloaded.write(none);
    writeFileSync(gatewayFile, "{ not json either", { mode: 0o600 });
    const without: string[] = [];
    const third = createSettingsJournal(directory, { warn: (message) => without.push(message) });
    third.write({ ...none, revision: none.revision + 1 });
    expect(without).toEqual([
      expect.stringMatching(
        /could not be read while the coordinator was running.*holds no saved gateway, so nothing is lost\. Move the moved file to an archive folder; until then, a restart pauses gateway saving\./,
      ),
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prepareProviderAccounts requires genericAccountCreation and dispatches generic accounts to createProviderAccount", async () => {
  const creationId = "3a6c8e12-4b5d-4f7a-9c10-1234567890ab";
  const providerId = `antigravity-account-${creationId}`;
  const withOptions: InstallationProvider = {
    id: `managed/${creationId}`,
    providerType: "antigravity",
    accountSetup: {
      provider: "generic",
      baseProviderId: "antigravity",
      creationId,
      options: { workspace: "alpha", dryRun: true },
    },
    bindings: { "host-id": providerId },
    policy: { label: "Antigravity Work" },
  };
  const withoutLabelOrOptions: InstallationProvider = {
    id: `managed/default-${creationId}`,
    providerType: "antigravity",
    accountSetup: {
      provider: "generic",
      baseProviderId: "antigravity",
      creationId,
    },
    bindings: { "host-id": providerId },
    policy: {},
  };
  let genericSupported = true;
  const client = {
    getLastServerInfoMessage: () => ({
      features: {
        installationSettingsAuthority: true,
        ...(genericSupported ? { genericAccountCreation: true } : {}),
      },
    }),
    createProviderAccount: vi.fn(async () => ({ providerId, name: "Antigravity Work" })),
    close: vi.fn(async () => undefined),
  };
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "settings-runtime-generic-"));
  try {
    const config = {
      stateDir,
      ownerPasswordFile: path.join(stateDir, "owner-password"),
      public: { environments: [{ serverId: "host-id", kind: "host" }] },
    } as unknown as InstallationConfig;
    const service = createInstallationSettings(
      config,
      undefined,
      async () => client as unknown as DaemonClient,
    );
    const [environment] = service["environments"];

    await expect(
      environment.prepareProviderAccounts([withOptions, withoutLabelOrOptions]),
    ).resolves.toBeUndefined();
    expect(client.createProviderAccount).toHaveBeenNthCalledWith(
      1,
      "antigravity",
      creationId,
      "Antigravity Work",
      { workspace: "alpha", dryRun: true },
    );
    expect(client.createProviderAccount).toHaveBeenNthCalledWith(
      2,
      "antigravity",
      creationId,
      "antigravity",
      undefined,
    );

    client.createProviderAccount.mockClear();
    genericSupported = false;
    // A daemon too old for one account names that account; it no longer refuses the others.
    await expect(environment.prepareProviderAccounts([withOptions])).resolves.toEqual([
      withOptions.id,
    ]);
    expect(client.createProviderAccount).not.toHaveBeenCalled();

    // Unbound environments do not block or require genericAccountCreation.
    await expect(
      environment.prepareProviderAccounts([
        { ...withOptions, bindings: { "other-env": providerId } },
      ]),
    ).resolves.toBeUndefined();
    expect(client.createProviderAccount).not.toHaveBeenCalled();

    // A lost connection stops the pass. It is never read as one account that cannot be
    // prepared, and the accounts after it are not tried.
    genericSupported = true;
    client.createProviderAccount.mockRejectedValueOnce(new Error("socket closed"));
    Object.assign(client, { isConnected: false });
    await expect(
      environment.prepareProviderAccounts([withOptions, withoutLabelOrOptions]),
    ).rejects.toThrow("socket closed");
    expect(client.createProviderAccount).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

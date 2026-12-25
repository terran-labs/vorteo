import { isHostOnlyProviderDefinition, validateProviderAccountSetup } from "./providers.js";
import {
  ACCOUNT_ORDER_MOVES_SETTINGS_FILE,
  type HeldAccountOrderMoves,
  accountOrderStateDigest,
  committedAccountOrderMoves,
  holdsAccountOrderMoves,
  mergeAccountOrderMoves,
  parseHeldAccountOrderMoves,
  splitAccountOrderMoves,
  withoutAccountOrderMoves,
} from "./account-order-moves-file.js";
import {
  ACCOUNT_ORDER_FLOORS_SETTINGS_FILE,
  NO_HELD_FLOORS,
  holdsAccountFloors,
  mergeAccountFloors,
  parseHeldAccountFloors,
  splitAccountFloors,
  withoutAccountFloors,
} from "./account-order-floors-file.js";
import {
  PAID_USAGE_SETTINGS_FILE,
  type HeldPaidUsage,
  NO_HELD_PAID_USAGE,
  committedPaidUsage,
  holdsPaidUsage,
  LATCHED_PAID_USAGE,
  mergePaidUsage,
  onlyLatchedPaidUsage,
  paidUsageStateDigest,
  parseHeldPaidUsage,
  splitPaidUsage,
  withoutPaidUsage,
} from "./paid-usage-file.js";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import { InstallationSkillPackages } from "./skill-packages.js";
import {
  createGatewayDefinitionsStore,
  GATEWAY_DEFINITIONS_FILE,
  mergeGatewayDefinitions,
  splitGatewayDefinitions,
} from "./gateway-definitions-file.js";
import {
  collectInstallationSkills,
  installationSkillsSettled,
  projectInstallationSkills,
} from "./skill-catalog.js";
import type { InstallationSkill } from "@getpaseo/protocol/skill-library";
import type {
  PluginSourceResolutionInput,
  ResolvedPluginSource,
} from "@getpaseo/protocol/plugin-installation";
import { projectInstallationPlugins } from "./plugins.js";
import type { InstallationPlugin } from "@getpaseo/protocol/plugin-installation";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setInterval } from "node:timers/promises";
import type { Logger } from "pino";
import type { AgentSkillSelection, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { InstallationSettingsSnapshotSchema } from "@getpaseo/protocol/installation-settings";
import { ensurePrivateDirectory, writePrivateFileAtomicSync } from "../../private-files.js";
import type { InstallationConfig } from "../config.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ExecutionEnvironmentKind } from "@getpaseo/protocol/execution-installation";
import { connectInstallationDaemon, createInstallationRegistrationAdmission } from "../daemon.js";
import { nativeHostInstallationInstructions } from "./instructions.js";
import { classifyProviders, usableProviders } from "../../system-project/launch-selection.js";
import {
  InstallationSettingsService,
  SettingsBackupSchema,
  type SettingsJournal,
} from "./service.js";

function syncDirectory(directory: string): void {
  const descriptor = openSync(directory, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function syncFileAndDirectory(file: string): void {
  for (const target of [file, path.dirname(file)]) {
    syncDirectory(target);
  }
}

/** The gateway definitions file beside `state.json`; see gateway-definitions-file.ts. */
export function gatewayDefinitionsStore(directory: string, warn?: (message: string) => void) {
  const file = path.join(directory, GATEWAY_DEFINITIONS_FILE);
  return createGatewayDefinitionsStore(
    {
      read: () => (existsSync(file) ? readFileSync(file, "utf8") : null),
      write(text) {
        writePrivateFileAtomicSync(file, text);
        syncFileAndDirectory(file);
      },
      moveAside() {
        // One marker name; a second incident while the first copy is still there keeps both.
        const marker = `${file}.unreadable`;
        const target = existsSync(marker)
          ? `${marker}-${new Date().toISOString().replaceAll(":", "-")}`
          : marker;
        renameSync(file, target);
        syncFileAndDirectory(target);
        return target;
      },
      movedAside: () => existsSync(`${file}.unreadable`),
    },
    warn,
  );
}

/**
 * Marks the gateway entry committed once `state.json` is written and flushed. Never fails the
 * save: the entry on disk already matches that `state.json` by checksum, so a restart reads the
 * new revision and the next save marks the entry committed; failing here would leave the live
 * revision behind what is on disk. Only for after the flush: a `state.json` write or flush that
 * fails still fails the save.
 */
function markGatewayEntrySaved(
  commit: (() => void) | null,
  warn: ((message: string) => void) | undefined,
): void {
  try {
    commit?.();
  } catch (error) {
    warn?.(
      `Gateway definitions could not be marked saved (${error instanceof Error ? error.message : String(error)}); the settings are saved, and the next save or a restart marks them.`,
    );
  }
}

/**
 * Flushes the visible `state.json` of an earlier save whose gateway entry is not yet marked, or
 * refuses the new save: a save may build on that record only once its `state.json` is on disk.
 */
function visibleStateOnDiskOrRefuse(
  file: string,
  sync: (file: string) => void = syncFileAndDirectory,
): () => void {
  return () => {
    try {
      sync(file);
    } catch {
      throw new Error("The last settings save has not reached the disk yet. Try again.");
    }
  };
}

function readTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** directory belongs to the protected installation, outside guest writable mounts. */
export interface SettingsJournalOptions {
  /** The atomic write of one file; tests inject a failure at one exact boundary. */
  writeFile?: (file: string, text: string) => void;
  /** Flushes a file and its directory to disk; tests inject a failure. */
  sync?: (file: string) => void;
  /** Told, without any values, when the account order setting's mark could not be written. */
  warn?: (message: string) => void;
}

export function createSettingsJournal(
  directory: string,
  options: SettingsJournalOptions = {},
): SettingsJournal {
  const writeFile = options.writeFile ?? writePrivateFileAtomicSync;
  const sync = options.sync ?? syncFileAndDirectory;
  const warn = options.warn ?? ((message: string) => process.emitWarning(message));
  ensurePrivateDirectory(directory);
  syncFileAndDirectory(directory);
  const file = path.join(directory, "state.json");
  const movesFile = path.join(directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE);
  const floorsFile = path.join(directory, ACCOUNT_ORDER_FLOORS_SETTINGS_FILE);
  // Each connection's floor for "Move threads in this order" lives beside state.json, never in
  // it (account-order-floors-file.ts). An unreadable file reads as no floors, and says so.
  const readFloors = () => {
    if (!existsSync(floorsFile)) return NO_HELD_FLOORS;
    const held = parseHeldAccountFloors(readTextOrNull(floorsFile));
    if (held) return held;
    warn(
      `${floorsFile} could not be read, so no connection has a floor and the next settings save replaces the file. Set the floors again in Settings › Accounts.`,
    );
    return NO_HELD_FLOORS;
  };
  const paidUsageFile = path.join(directory, PAID_USAGE_SETTINGS_FILE);
  // An unreadable paid-usage.json latches Wait for this coordinator's life: it is never read as
  // the default (which lets OpenAI accounts spend credits), and never rewritten until the owner
  // saves a choice, when it is first moved aside and kept.
  // KNOWN-LIMITATION(paid-usage-unreadable-latch): while the file is unreadable the app shows Wait,
  // not the owner's lost choice, and an owner who saves Wait itself leaves the damaged file in
  // place (it still reads as Wait after a restart); accepted because Wait spends nothing and the
  // file is kept for recovery; to close: show the owner that the stored choice could not be read.
  let paidUsageLatched = false;
  const readPaidFile = (): HeldPaidUsage | "unreadable" => {
    let text: string;
    try {
      text = readFileSync(paidUsageFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return NO_HELD_PAID_USAGE;
      return "unreadable";
    }
    return parseHeldPaidUsage(text);
  };
  const latchIfPaidUsageUnreadable = (): HeldPaidUsage | "latched" => {
    if (paidUsageLatched) return "latched";
    const paid = readPaidFile();
    if (paid !== "unreadable") return paid;
    paidUsageLatched = true;
    warn(
      `${paidUsageFile} could not be read. "When a plan runs out" is treated as Wait, so no account goes past its plan by itself, and the file is left as it is until the owner chooses again in Settings › Accounts.`,
    );
    return "latched";
  };
  const readPaid = (stateText: string): HeldPaidUsage => {
    const paid = latchIfPaidUsageUnreadable();
    if (paid === "latched") return LATCHED_PAID_USAGE;
    return committedPaidUsage(paid, stateText);
  };
  /**
   * Preserves a damaged `paid-usage.json` under a collision-safe `.unreadable-<time>` name while
   * leaving `paid-usage.json` itself in place until the atomic replacement succeeds. Uses a hard
   * link first so `0o000` (`EACCES`) files are preserved without reading them, falling back to a
   * byte copy only when the filesystem refuses hard links.
   */
  const tryHardLinkUnreadablePaidUsage = (base: string): boolean => {
    for (let suffix = 0; ; suffix += 1) {
      const target = suffix === 0 ? base : `${base}-${suffix}`;
      try {
        linkSync(paidUsageFile, target);
        try {
          sync(target);
        } catch (syncError) {
          if ((syncError as NodeJS.ErrnoException)?.code !== "EACCES") throw syncError;
          syncDirectory(directory);
        }
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") continue;
        if (code === "ENOENT") return true;
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") return false;
        throw error;
      }
    }
  };
  const copyUnreadablePaidUsage = (base: string) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(paidUsageFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
    for (let suffix = 0; ; suffix += 1) {
      const target = suffix === 0 ? base : `${base}-${suffix}`;
      try {
        writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
        sync(target);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
        throw error;
      }
    }
  };
  const preserveUnreadablePaidUsage = () => {
    const base = `${paidUsageFile}.unreadable-${Date.now()}`;
    if (!tryHardLinkUnreadablePaidUsage(base)) copyUnreadablePaidUsage(base);
  };
  const readHeld = () =>
    parseHeldAccountOrderMoves(existsSync(movesFile) ? readFileSync(movesFile, "utf8") : null);
  const readCommittedMoves = (stateText: string) =>
    committedAccountOrderMoves(readHeld(), stateText);
  /**
   * The account order setting counts as committed only once state.json is on disk: its mark is
   * written after state.json has been flushed, never before. Until then the setting stays
   * pending, paired by digest with the exact state.json text it belongs to, so whichever
   * state.json survives a crash is read with its own setting.
   */
  const flushState = () => {
    try {
      sync(file);
    } catch {
      warn("A saved settings file could not be flushed to disk; retrying.");
      sync(file);
    }
  };
  /**
   * Writes and flushes state.json. If the write reports a failure but state.json already holds
   * the new text, only the flush is left. If the flush fails twice the save fails and the
   * setting stays pending.
   */
  const commitState = (text: string) => {
    try {
      writeFile(file, text);
    } catch (error) {
      if (!existsSync(file) || readFileSync(file, "utf8") !== text) throw error;
      warn("The settings were saved but their file could not be finished; continuing.");
    }
    flushState();
  };
  /** Called only after state.json is on disk. A failed mark warns; the next read repairs it. */
  const markCommitted = (held: HeldAccountOrderMoves) => {
    try {
      writeFile(movesFile, JSON.stringify({ ...held, committed: true }, null, 2));
      sync(movesFile);
    } catch {
      warn("The account order setting was saved but its file could not be marked; retrying later.");
    }
  };
  const markPaidUsageCommitted = (held: HeldPaidUsage) => {
    try {
      writeFile(paidUsageFile, JSON.stringify({ ...held, committed: true }, null, 2));
      sync(paidUsageFile);
    } catch {
      warn("The paid-usage setting was saved but its file could not be marked; retrying later.");
    }
  };
  /**
   * Whether the visible state.json is safe to build on: no unmarked setting belongs to it, or it
   * is now on disk. A missing mark is finished once the flush succeeds.
   */
  const settledOnDisk = (stateText: string): boolean => {
    const held = readHeld();
    const movesPending =
      held.committed === false &&
      held.stateDigest !== undefined &&
      held.stateDigest === accountOrderStateDigest(stateText);
    const paid = paidUsageLatched ? null : readPaidFile();
    const pendingPaidToMark =
      paid !== null &&
      paid !== "unreadable" &&
      paid.committed === false &&
      paid.stateDigest !== undefined &&
      paid.stateDigest === paidUsageStateDigest(stateText)
        ? paid
        : null;
    if (!movesPending && !pendingPaidToMark) return true;
    try {
      sync(file);
    } catch {
      warn("The settings file could not be flushed to disk; its sidecar mark waits.");
      return false;
    }
    if (movesPending) markCommitted(held);
    if (pendingPaidToMark) markPaidUsageCommitted(pendingPaidToMark);
    return true;
  };
  const gateways = gatewayDefinitionsStore(directory, warn);
  const packages = new InstallationSkillPackages(path.join(directory, "skill-packages"));
  return {
    validateSkillCatalog(definitions) {
      for (const definition of definitions) packages.read(definition);
    },
    read() {
      if (!existsSync(file)) {
        latchIfPaidUsageUnreadable();
        return null;
      }
      const text = readFileSync(file, "utf8");
      const stored = InstallationSettingsSnapshotSchema.parse(JSON.parse(text));
      settledOnDisk(text);
      const paid = readPaid(text);
      const definitions = mergeGatewayDefinitions(
        mergeAccountOrderMoves(stored, readCommittedMoves(text)),
        gateways.entryFor(text, stored.revision, visibleStateOnDiskOrRefuse(file, sync)),
      );
      return mergePaidUsage(
        // After the gateways are back, so a gateway's own floor returns too.
        mergeAccountFloors(definitions, readFloors()),
        paid,
        { latched: paidUsageLatched },
      );
    },
    gatewaysUnavailable: () => gateways.unavailable(),
    paidUsageLatched: () => paidUsageLatched,
    write(snapshot) {
      const validated = InstallationSettingsSnapshotSchema.parse(snapshot);
      // The account order setting, paid-usage setting, and gateway definitions each live in a file
      // of their own, so an older coordinator can always read state.json.
      const currentText = existsSync(file) ? readFileSync(file, "utf8") : null;
      // The record of an earlier save is replaced only once the state.json it describes is on
      // disk; otherwise a crash could pair this save's record with an older state.json.
      if (currentText !== null && !settledOnDisk(currentText))
        throw new Error("The last settings save has not reached the disk yet. Try again.");
      const committed =
        currentText !== null ? readCommittedMoves(currentText) : parseHeldAccountOrderMoves(null);
      let committedPaid: HeldPaidUsage;
      if (currentText !== null) {
        committedPaid = readPaid(currentText);
      } else {
        const existingPaid = latchIfPaidUsageUnreadable();
        committedPaid = existingPaid === "latched" ? LATCHED_PAID_USAGE : NO_HELD_PAID_USAGE;
      }
      const { state: withoutFloors, held: floors } = splitAccountFloors(validated);
      const { state: withoutPaid, held: paid } = splitPaidUsage(withoutFloors, committedPaid);
      const { state: withoutGateways, entry } = splitGatewayDefinitions(withoutPaid);
      const { state, held } = splitAccountOrderMoves(withoutGateways, committed);
      const text = JSON.stringify(state, null, 2);
      // The gateway entry is recorded before state.json, never based on an unflushed one.
      const commit = gateways.prepare(
        entry,
        text,
        currentText,
        visibleStateOnDiskOrRefuse(file, sync),
      );
      // The setting is written first, marked with the exact state.json text it belongs to, then
      // state.json and its flush, then the mark that the save landed. A stop before state.json is
      // on disk leaves the earlier values in force, whatever an older coordinator writes
      // afterwards. Installations
      // that never set it get no file; a cleared value is written as cleared.
      const keep = holdsAccountOrderMoves(held) || existsSync(movesFile);
      const pending = { ...held, stateDigest: accountOrderStateDigest(text), committed: false };
      if (keep) {
        writeFile(movesFile, JSON.stringify(pending, null, 2));
        sync(movesFile);
      }
      // "When a plan runs out" follows the same digest-committed protocol. While an unreadable
      // file is latched, any save that carries no new explicit choice (including settings: null /
      // conflict states or the latched Wait itself) leaves the damaged file byte-identical. A new
      // owner choice first preserves a backup copy, writes the pending record paired with the new
      // state.json digest (with previous = Wait), and unlatches + marks committed only after
      // state.json is flushed to disk.
      const keepPaid = paidUsageLatched
        ? holdsPaidUsage(paid) && !onlyLatchedPaidUsage(paid)
        : holdsPaidUsage(paid) || existsSync(paidUsageFile);
      const pendingPaid = {
        ...paid,
        stateDigest: paidUsageStateDigest(text),
        committed: false,
      };
      if (keepPaid) {
        if (paidUsageLatched) preserveUnreadablePaidUsage();
        writeFile(paidUsageFile, JSON.stringify(pendingPaid, null, 2));
        sync(paidUsageFile);
      }
      // Floors go beside state.json, written first. Installations that never set one get no
      // file; clearing the last floor writes the file as empty.
      if (holdsAccountFloors(floors) || existsSync(floorsFile)) {
        writeFile(floorsFile, JSON.stringify(floors, null, 2));
        sync(floorsFile);
      }
      commitState(text);
      if (keep) markCommitted(pending);
      if (keepPaid) {
        paidUsageLatched = false;
        markPaidUsageCommitted(pendingPaid);
      }
      markGatewayEntrySaved(commit, warn);
    },
    backup(backup) {
      // KNOWN-LIMITATION(account-order-moves-backups): backups drop the "Move in order" setting
      // so an older coordinator can always read them; accepted because the live value is kept in
      // its own file and the backups exist to recover policy differences; to close: keep a copy
      // beside each backup.
      // KNOWN-LIMITATION(paid-usage-backups): the same for "When a plan runs out"; accepted for
      // the same reason; to close: keep a copy beside each backup.
      const validated = SettingsBackupSchema.parse(
        withoutAccountFloors(withoutPaidUsage(withoutAccountOrderMoves(backup))),
      );
      const backups = path.join(directory, "backups");
      ensurePrivateDirectory(backups);
      const receipt = path.join(backups, `${randomUUID()}.json`);
      writeFileSync(receipt, JSON.stringify(validated, null, 2), {
        mode: 0o600,
        flag: "wx",
      });
      syncFileAndDirectory(receipt);
    },
  };
}

const ACCOUNT_CREATION_CAPABILITY = {
  codex: "codexAccountCreation",
  claude: "claudeAccountCreation",
  gateway: "installationGatewayAccounts",
  generic: "genericAccountCreation",
} as const;

function hasAccountCreationCapabilities(
  setup: NonNullable<InstallationProvider["accountSetup"]>,
  features: ReturnType<DaemonClient["getLastServerInfoMessage"]> extends infer M
    ? M extends { features?: infer F }
      ? F
      : undefined
    : undefined,
): boolean {
  if (features?.installationSettingsAuthority !== true) return false;
  if (features[ACCOUNT_CREATION_CAPABILITY[setup.provider]] !== true) return false;
  if (setup.signIn === "full" && features.claudeFullSignIn !== true) return false;
  return true;
}

async function prepareProviderAccountDefinition(
  client: DaemonClient,
  serverId: string,
  environmentKind: "host" | "container",
  definition: InstallationProvider,
  assertCurrent: () => void,
): Promise<void> {
  validateProviderAccountSetup(definition);
  const setup = definition.accountSetup;
  if (!setup || !Object.hasOwn(definition.bindings, serverId)) return;
  if (isHostOnlyProviderDefinition(definition) && environmentKind !== "host") return;
  const features = client.getLastServerInfoMessage()?.features;
  // An older daemon never receives gateway definitions (see the projection filter
  // below), so its binding waits for an update instead of holding back every other
  // shared setting for this environment.
  if (setup.provider === "gateway" && features?.installationGatewayAccounts !== true) return;
  if (!hasAccountCreationCapabilities(setup, features))
    throw new Error("Update the daemon before creating shared account bindings.");
  const name =
    definition.policy.label ??
    (setup.provider === "generic" ? setup.baseProviderId : setup.provider);
  assertCurrent();
  if (setup.provider === "gateway")
    await client.createGatewayAccount({
      creationId: setup.creationId,
      name,
      address: setup.address,
      ...(setup.plainHttp ? { plainHttp: true } : {}),
    });
  else if (setup.provider === "codex") await client.createCodexAccount(setup.creationId, name);
  else if (setup.provider === "generic")
    await client.createProviderAccount(setup.baseProviderId, setup.creationId, name, setup.options);
  // A setup-token binding whose definition was upgraded switches to full sign-in in place.
  else if (setup.signIn === "full" && features?.claudeSignInUpgrade === true)
    await client.upgradeClaudeAccount(setup.creationId, name);
  else await client.createClaudeAccount(setup.creationId, name, setup.signIn);
}

export function createInstallationSettings(
  config: InstallationConfig,
  assertRegistrationReadiness?: (target: "host" | "container-daemon") => void,
  // The coordinator passes shared connections; see daemon-connections.ts.
  connect: (kind: ExecutionEnvironmentKind) => Promise<DaemonClient> = (kind) =>
    connectInstallationDaemon(config, kind),
  warn?: (message: string) => void,
  retiringDevId?: string,
): InstallationSettingsService {
  const assertReady = createInstallationRegistrationAdmission(config, assertRegistrationReadiness);
  const journal = createSettingsJournal(path.join(config.stateDir, "shared-settings"), { warn });
  const packages = new InstallationSkillPackages(
    path.join(config.stateDir, "shared-settings/skill-packages"),
  );
  const environments = config.public.environments.map((environment) => ({
    serverId: environment.serverId,
    kind: environment.kind,
    installationInstructions:
      environment.kind === "host" ? installationHostInstructions(config) : "",
    async read() {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        if (
          client.getLastServerInfoMessage()?.features?.installationSettingsAuthority !== true ||
          client.getLastServerInfoMessage()?.features?.skillSelectionPreview !== true ||
          client.getLastServerInfoMessage()?.features?.skillPackageTransfer !== true ||
          client.getLastServerInfoMessage()?.features?.pluginPinnedInstallation !== true
        )
          throw new Error("Update the daemon before sharing installation settings.");
        return (await client.getDaemonConfig()).config;
      } finally {
        await client.close();
      }
    },
    async prepareProviderAccounts(definitions: readonly InstallationProvider[]) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        const failed: string[] = [];
        for (const definition of definitions) {
          try {
            await prepareProviderAccountDefinition(
              client,
              environment.serverId,
              environment.kind,
              definition,
              assertCurrent,
            );
          } catch (error) {
            // A lost connection or an environment that is no longer ready stops the pass, so
            // a dead daemon costs one timeout, not one per account. Otherwise one account
            // that cannot be prepared is named and never stops the others.
            if (client.isConnected === false) throw error;
            assertCurrent();
            failed.push(definition.id);
          }
        }
        return failed.length ? failed : undefined;
      } finally {
        await client.close();
      }
    },
    async readSkillCatalog() {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        return await collectInstallationSkills(client, packages);
      } finally {
        await client.close();
      }
    },
    async skillCatalogSettled(definitions: readonly InstallationSkill[]) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        return await installationSkillsSettled(client, definitions);
      } finally {
        await client.close();
      }
    },
    async projectSkillCatalog(definitions: readonly InstallationSkill[]) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        await projectInstallationSkills(
          {
            readSkillLibrary: (request) => client.readSkillLibrary(request),
            changeSkillLibrary(request) {
              assertCurrent();
              return client.changeSkillLibrary(request);
            },
          },
          definitions,
          packages,
        );
      } finally {
        await client.close();
      }
    },
    async supportsGatewayAccounts() {
      if (environment.kind !== "host") return false;
      assertReady("host");
      const client = await connect("host");
      try {
        const features = client.getLastServerInfoMessage()?.features;
        return (
          features?.installationSettingsAuthority === true &&
          features.installationGatewayAccounts === true &&
          features.gatewayAccountCreation === true &&
          features.gatewayKeyDelivery === true
        );
      } finally {
        await client.close();
      }
    },
    async readPlugins(options?: { includeBuiltinProviders?: boolean }) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        return await client.listPlugins(options);
      } finally {
        await client.close();
      }
    },
    async projectPlugins(
      definitions: readonly InstallationPlugin[],
      excludedIds: readonly string[],
    ) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        await projectInstallationPlugins(
          {
            listPlugins: () => client.listPlugins(),
            previewPluginUpdates: (input) => client.previewPluginUpdates(input),
            installResolvedPluginSource(input) {
              assertCurrent();
              return client.installResolvedPluginSource(input);
            },
            applyPluginUpdates(proposals) {
              assertCurrent();
              return client.applyPluginUpdates(proposals);
            },
            enablePlugin(id) {
              assertCurrent();
              return client.enablePlugin(id);
            },
            disablePlugin(id) {
              assertCurrent();
              return client.disablePlugin(id);
            },
          },
          definitions,
          excludedIds,
        );
      } finally {
        await client.close();
      }
    },
    async previewSkills(selection: AgentSkillSelection) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        return await client.previewAgentSkillsSelection(selection);
      } finally {
        await client.close();
      }
    },
    async readProviderReadiness() {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const [snapshot, usage, daemon] = await Promise.all([
          client.getProvidersSnapshot(),
          client.listProviderUsage(),
          client.getDaemonConfig(),
        ]);
        const ready = snapshot.entries.filter((entry) => entry.enabled && entry.status === "ready");
        const { failing, unconfirmed } = classifyProviders(ready, usage.providers);
        const loading = snapshot.entries
          .filter((entry) => entry.enabled && entry.status === "loading")
          .map((entry) => entry.provider);
        return {
          usable: usableProviders(ready, usage.providers, daemon.config),
          pending: [...loading, ...failing],
          unconfirmed,
          automatic:
            client.getLastServerInfoMessage()?.features?.primaryConnectionAutomatic === true,
        };
      } finally {
        await client.close();
      }
    },
    async patch(patch: MutableDaemonConfigPatch, confirmedSkillRemovals: readonly string[] = []) {
      assertReady(environment.kind === "host" ? "host" : "container-daemon");
      const client = await connect(environment.kind);
      try {
        const assertCurrent = () =>
          assertReady(environment.kind === "host" ? "host" : "container-daemon");
        assertCurrent();
        if (patch.skills?.selection) {
          const result = await client.saveAgentSkillsSelection(
            patch.skills.selection,
            confirmedSkillRemovals,
          );
          if (result.confirmationRequired || result.ops.length)
            throw new Error("Skill selection still needs review or reconciliation.");
        }
        assertCurrent();
        const projection = patch.installationProviderPolicy;
        if (
          projection &&
          (environment.kind !== "host" ||
            client.getLastServerInfoMessage()?.features?.installationGatewayAccounts !== true)
        ) {
          patch = {
            ...patch,
            installationProviderPolicy: {
              ...projection,
              definitions: projection.definitions.filter((provider) =>
                environment.kind !== "host"
                  ? !isHostOnlyProviderDefinition(provider)
                  : provider.accountSetup?.provider !== "gateway",
              ),
            },
          };
        }
        return (await client.patchDaemonConfig(patch)).config;
      } finally {
        await client.close();
      }
    },
  }));
  return new InstallationSettingsService(journal, environments, Date.now, retiringDevId, warn);
}

export function installationHostInstructions(
  config: Pick<InstallationConfig, "ownerPasswordFile" | "stateDir">,
): string {
  const root =
    config.ownerPasswordFile === undefined
      ? path.dirname(path.dirname(config.stateDir))
      : path.dirname(config.ownerPasswordFile);
  return nativeHostInstallationInstructions(
    path.join(root, "skills/installation-maintenance/SKILL.md"),
  );
}

export function startSettingsReconciliation(
  settings: InstallationSettingsService,
  logger: Logger,
): () => void {
  const controller = new AbortController();
  let running = false;
  async function reconcile() {
    if (running) return;
    running = true;
    try {
      await settings.reconcile({ background: true });
    } catch {
      // Port errors are reflected in sources. Journal failures must not leak config values.
      logger.warn("Shared settings reconciliation could not persist installation state");
    } finally {
      running = false;
    }
  }
  async function poll() {
    try {
      for await (const _tick of setInterval(5000, undefined, {
        signal: controller.signal,
        ref: false,
      })) {
        await reconcile();
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  }
  void reconcile();
  void poll();
  return () => controller.abort();
}

export type InstallationPluginSourceResolver = (
  input: PluginSourceResolutionInput,
) => Promise<ResolvedPluginSource>;

/** Resolve owner-selected code on the trusted Host, without building or installing it. */
export async function resolveInstallationPluginSource(
  config: InstallationConfig,
  input: PluginSourceResolutionInput,
): Promise<ResolvedPluginSource> {
  const client = await connectInstallationDaemon(config, "host");
  try {
    return await client.resolvePluginSource(input);
  } finally {
    await client.close();
  }
}

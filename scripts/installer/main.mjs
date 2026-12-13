#!/usr/bin/env node
// Installer engine command line. The installer UX (install.sh) calls it; see
// docs/execution-installation.md#one-command-installation-contract.
//
//   detect --json                    What exists here and which prerequisites are met.
//   plan --answers <file> --json     {plan, summary} from the answers; changes nothing.
//   plan --adopt [--source <dir>]    {plan, summary} upgrading the Host installation made
//                                    before this installer at --root in place.
//   apply --plan <file>              One JSON object per line: {step, status, message, fix?},
//                                    then {result: {origin, localOrigin, passwordFile, name}}.
//   status --json                    The installation's services, readiness and steps.
//   uninstall [--keep-data]          Stops and unregisters everything this installation added.
//   repair                           Re-registers services and reruns the idempotent steps.
//   plan --upgrade --source <dir> --revision <commit> [--release <tag>] [--settings <file>]
//        [--settings-only] --json
//                                    What an installation made by this installer runs, how it
//                                    compares with <commit>, its settings, and {plan, summary}
//                                    to upgrade it in place or change only its settings.
//   upgrade --plan <file> [--leave-dev]
//                                    Applies that plan like apply, resuming an unfinished one.
//                                    --leave-dev never updates Dev: the run stops before the
//                                    snapshot and any restart unless Dev is out of reach and
//                                    the new coordinator can update it later.
//   coordinator-follow [--check]     Restarts the coordinator on the release the Host runs,
//                                    returning it to its previous release if it fails.
//                                    --check only reports whether it can.
//   cancel-upgrade [--check] [--id <id>] [--by <who>] [--pause-updates|--keep-automatic]
//                  [--json]          Ends pending, approved or stuck upgrades, source upgrades
//                                    and Lab updates the coordinator cannot end itself. Only the
//                                    coordinator restarts, on the release it runs. --check
//                                    reports what would be cancelled and changes nothing.
//   adopt [--source <dir>] [--outcome <file>]
//                                    Plans and applies that in-place upgrade, resuming a
//                                    started one; the coordinator runs it detached.
//
// Every command takes --root <folder> in place of ~/vorteo.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { applyPlan, hostRelease, installationStatus, repair, uninstall } from "./apply.mjs";
import { createContext } from "./context.mjs";
import { detect } from "./detect.mjs";
import { adoptHost, createHostAdoptionPlan } from "./host-adoption.mjs";
import { createPlan } from "./plan.mjs";
import {
  applyUpgrade,
  cancelUpgrade,
  createUpgradePlan,
  deferHangup,
  followHostRelease,
} from "./upgrade.mjs";
import { isMainModule } from "../is-main-module.mjs";
import { stopRunning } from "./primitives.mjs";

const USAGE =
  "Usage: main.mjs detect|plan --answers <file>|plan --adopt [--source <dir>]|plan --upgrade --source <dir> --revision <commit> [--release <tag>] [--settings <file>] [--settings-only]|apply --plan <file>|upgrade --plan <file> [--leave-dev]|status|uninstall [--keep-data]|repair|adopt [--source <dir>] [--outcome <file>]|host-release --revision <commit> --outcome <file> [--build-only] [--json] [--root <folder>]|coordinator-follow [--check] [--root <folder>]|cancel-upgrade [--check] [--id <id>] [--by <who>] [--pause-updates|--keep-automatic] [--json] [--root <folder>]";

function readJsonFile(file, label) {
  if (!file) throw Object.assign(new Error(`Pass --${label} <file>.`), { usage: true });
  return JSON.parse(readFileSync(file, "utf8"));
}

const exit = (ok) => (ok ? 0 : 1);

/** Each command returns its exit status. */
const COMMANDS = {
  async detect({ context, pretty, values }) {
    pretty(await detect(context, { docker: !values["no-docker"] }));
    return 0;
  },
  async plan({ context, values, write, pretty }) {
    let result;
    if (values.upgrade)
      result = await createUpgradePlan(context, {
        source: values.source,
        revision: values.revision,
        release: values.release,
        settings: values.settings ? readJsonFile(values.settings, "settings") : undefined,
        settingsOnly: values["settings-only"] === true,
      });
    else if (values.adopt)
      result = await createHostAdoptionPlan(context, {
        source: values.source,
        revision: values.revision,
      });
    else result = await createPlan(readJsonFile(values.answers, "answers"), context);
    if (values.json) pretty(result);
    else write((result.summary ?? [`Nothing to change: ${result.comparison}.`]).join("\n") + "\n");
    return 0;
  },
  apply: async ({ context, values, line }) =>
    exit(await applyPlan(readJsonFile(values.plan, "plan"), context, line)),
  upgrade: async ({ context, values, line }) =>
    exit(
      await applyUpgrade(readJsonFile(values.plan, "plan"), context, line, {
        leaveDev: values["leave-dev"] === true,
      }),
    ),
  async status({ context, pretty }) {
    pretty(await installationStatus(context));
    return 0;
  },
  uninstall: async ({ context, values, line }) =>
    exit(await uninstall(context, { keepData: values["keep-data"] === true }, line)),
  repair: async ({ context, line }) => exit(await repair(context, line)),
  adopt: async ({ context, values, line }) =>
    exit(
      await adoptHost(
        context,
        { source: values.source, revision: values.revision, outcome: values.outcome },
        line,
      ),
    ),
  "coordinator-follow": async ({ context, values, line }) =>
    exit(await followHostRelease(context, line, { checkOnly: values.check === true })),
  // People run this one by hand, so it prints sentences unless --json asks for the events.
  "cancel-upgrade": async ({ context, values, line, write }) =>
    exit(
      await cancelUpgrade(
        context,
        values.json ? line : (event) => event.message && write(`${event.message}\n`),
        {
          checkOnly: values.check === true,
          id: values.id,
          by: values.by,
          pauseUpdates: values["pause-updates"] === true,
          keepAutomatic: values["keep-automatic"] === true,
        },
      ),
    ),
  "host-release": async ({ context, values }) =>
    exit(
      await hostRelease(context, {
        revision: values.revision,
        outcome: values.outcome,
        buildOnly: values["build-only"],
      }),
    ),
};

/**
 * @param {string[]} argv
 * @param {{ context?: object, write?: (text: string) => void }} [options]
 * @returns {Promise<number>} the exit status
 */
export async function main(
  argv,
  { context: provided, write = (text) => process.stdout.write(text) } = {},
) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      root: { type: "string" },
      answers: { type: "string" },
      plan: { type: "string" },
      "keep-data": { type: "boolean" },
      "no-docker": { type: "boolean" },
      revision: { type: "string" },
      outcome: { type: "string" },
      "build-only": { type: "boolean" },
      adopt: { type: "boolean" },
      check: { type: "boolean" },
      upgrade: { type: "boolean" },
      release: { type: "string" },
      settings: { type: "string" },
      "settings-only": { type: "boolean" },
      source: { type: "string" },
      "leave-dev": { type: "boolean" },
      id: { type: "string" },
      by: { type: "string" },
      "pause-updates": { type: "boolean" },
      "keep-automatic": { type: "boolean" },
    },
  });
  if (values.help) {
    write(USAGE + "\n");
    return 0;
  }
  const context = provided ?? createContext({ root: values.root });
  const line = (value) => write(JSON.stringify(value) + "\n");
  const pretty = (value) => write(JSON.stringify(value, null, 2) + "\n");
  const command = positionals[0];
  try {
    const run = COMMANDS[command];
    if (!run) {
      write(USAGE + "\n");
      return 2;
    }
    return await run({ context, values, write, line, pretty });
  } catch (error) {
    const failure = { error: { message: error.message, ...(error.fix ? { fix: error.fix } : {}) } };
    if (
      values.json ||
      ["apply", "uninstall", "repair", "adopt", "upgrade", "coordinator-follow"].includes(command)
    )
      line(failure);
    else write(`${error.message}${error.fix ? `\n${error.fix}` : ""}\n`);
    return error.usage ? 2 : 1;
  }
}

if (isMainModule(import.meta.url)) {
  // Stopping the installer stops its builds and Docker steps too, then exits.
  const codes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  for (const [signal, code] of Object.entries(codes))
    process.on(signal, () => {
      // A closed terminal waits for a service switch to finish its check or rollback.
      if (signal === "SIGHUP" && deferHangup()) {
        process.stdout.on("error", () => {});
        process.stderr.on("error", () => {});
        return;
      }
      stopRunning(signal);
      process.exit(code);
    });
  process.exitCode = await main(process.argv.slice(2));
}

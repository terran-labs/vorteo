import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { writeJsonFileAtomic } from "../../atomic-file.js";
import { stepKey } from "../daemon/labels.js";
import type { RunDriver, StepToCheck, StepToStart, StepToStop } from "../engine/driver.js";
import {
  readLegacyFixedSignal,
  readSignal,
  resolveSignal,
  type GitHubSignal,
  type ResolvedWaitSignal,
  type WaitCommand,
  type WaitSignal,
} from "../graph/signal.js";
import { sameRepository } from "../locks/work-item.js";
import type { StepLink } from "../record/moves.js";
import type { RunRecordStore } from "../record/store.js";
import { scheduleTimeout, type Schedule } from "./schedule.js";

/**
 * Does a step that waits for a signal: a time, or something on GitHub. It looks again and again
 * until the signal arrives or the step's time limit ends. When the wait began, its resolved
 * target, and the repository and commit it is about, are written down once, so a daemon restart
 * carries on the exact same wait, whatever has become of the run's directory.
 */

export type SignalLook =
  | { kind: "passed"; summary: string }
  | { kind: "failed"; summary: string }
  | { kind: "not-yet" };

/** Throws when it could not find out. That is neither a pass nor a failure. */
export interface SignalHost {
  /** The commit the directory stands at. Null when it is in no repository. */
  commitOf(directory: string): Promise<string | null>;
  /** The repository on GitHub it is a clone of, as `owner/name`. Null when it is not one. */
  repositoryOf(directory: string): Promise<string | null>;
  look(signal: GitHubSignal, at: SignalPlace): Promise<SignalLook>;
}

/** What a wait is about, as it was when the wait began. */
export interface SignalPlace {
  repository: string | null;
  commit: string | null;
}

export interface SignalWaitOptions {
  stepDirectory: RunRecordStore["stepDirectory"];
  report: Pick<RunDriver, "finish" | "trouble">;
  host: SignalHost;
  /** When a limit that began then ends, by the clock `now` reads. Time paused is left out. */
  limitEnd(runId: string, since: number, limitMs: number): Promise<number>;
  now?: () => number;
  schedule?: Schedule;
  /** Something went wrong that no caller is waiting to hear about. */
  onProblem(runId: string, error: unknown): void;
}

export interface SignalWaitPort {
  start(input: StepToStart): Promise<StepLink>;
  check(input: StepToCheck): Promise<void>;
  stop(input: StepToStop): Promise<void>;
  /** Before a shutdown. Nothing more is looked at or reported. */
  close(): void;
}

const beginningSchema = z.object({
  since: z.iso.datetime(),
  repository: z.string().nullable(),
  commit: z.string().nullable(),
  /** Resolved wait target when the wait began. Absent in wait files written before dynamic targets. */
  target: z.string().optional(),
});
type Beginning = z.infer<typeof beginningSchema>;

interface Wait {
  key: string;
  input: StepToStart;
  signal: WaitSignal | null;
  /** When GitHub first could not be asked, with no answer since. */
  blindSince: number | null;
  cancel: () => void;
}

const WAIT_FILE = "wait.json";
const LOOK_AGAIN_MS = 60_000;
/** GitHub not answering for this long is trouble, so You hear of it. */
const LONGEST_BLIND_MS = 60 * 60_000;
const LINK: StepLink = { kind: "command" };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function commandOf({ step }: StepToStart): WaitCommand {
  const { doer } = step;
  if (doer.by !== "command" || doer.command.kind !== "wait") {
    throw new TypeError("Expected a wait for a signal.");
  }
  return doer.command;
}

class InvalidWaitTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWaitTargetError";
  }
}

function resolveOrThrow(command: WaitCommand, input: StepToStart): ResolvedWaitSignal {
  const outcome = resolveSignal(command, input.given.values);
  if (!outcome.ok) throw new InvalidWaitTargetError(outcome.reason);
  return outcome.resolved;
}

function assertConsistentCommit(signal: WaitSignal, persistedCommit: string | null): void {
  if (signal.kind !== "workflow-run" && signal.kind !== "named-checks") return;
  const explicit = signal.commit ?? null;
  if (!explicit) return;
  if (!persistedCommit || explicit.toLowerCase() !== persistedCommit.toLowerCase()) {
    throw new InvalidWaitTargetError(
      `Saved wait target pins commit ${explicit}, which conflicts with recorded commit ${persistedCommit ?? "none"}.`,
    );
  }
}

/** Null for a signal that is not a time. */
function momentOf(signal: WaitSignal, since: number): number | null {
  if (signal.kind === "minutes") return since + signal.minutes * 60_000;
  return signal.kind === "moment" ? signal.at.getTime() : null;
}

export function createSignalWaits({
  stepDirectory,
  report,
  host,
  limitEnd,
  now = Date.now,
  schedule = scheduleTimeout,
  onProblem,
}: SignalWaitOptions): SignalWaitPort {
  const waits = new Map<string, Wait>();
  let closed = false;

  function isWaiting(wait: Wait): boolean {
    return waits.get(wait.key) === wait;
  }

  function release(wait: Wait): void {
    wait.cancel();
    if (isWaiting(wait)) waits.delete(wait.key);
  }

  async function readExistingBeginning(file: string): Promise<Beginning | null> {
    try {
      return beginningSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
  }

  async function placeOf(resolved: ResolvedWaitSignal, directory: string): Promise<SignalPlace> {
    const { signal, target, dynamicRepository } = resolved;
    if (signal.kind === "minutes" || signal.kind === "moment") {
      return { repository: null, commit: null };
    }
    if (signal.kind === "pull-request") {
      if (dynamicRepository) {
        const runRepository = await host.repositoryOf(directory);
        if (signal.repository !== null) {
          if (!runRepository) {
            throw new Error("The run's directory is not a clone of a GitHub repository.");
          }
          if (!sameRepository(signal.repository, runRepository)) {
            throw new Error(
              `Pull request target "${target}" is in ${signal.repository}, outside this run's repository ${runRepository}.`,
            );
          }
        }
        return { repository: signal.repository ?? runRepository, commit: null };
      }
      const repository = signal.repository ?? (await host.repositoryOf(directory));
      return { repository, commit: null };
    }
    return {
      repository: await host.repositoryOf(directory),
      commit: signal.commit ?? (await host.commitOf(directory)),
    };
  }

  async function loadOrBegin(
    wait: Wait,
    command: WaitCommand,
  ): Promise<{ beginning: Beginning; signal: WaitSignal }> {
    const { run, ticket } = wait.input;
    const directory = stepDirectory(run.runId, ticket);
    const file = join(directory, WAIT_FILE);
    const existing = await readExistingBeginning(file);
    if (existing) {
      if (existing.target !== undefined) {
        const persisted = readSignal({ ...command, target: existing.target });
        if (!persisted) {
          throw new InvalidWaitTargetError(
            `Saved wait target "${existing.target}" is not something this step can wait for.`,
          );
        }
        assertConsistentCommit(persisted, existing.commit);
        return { beginning: existing, signal: persisted };
      }
      const legacy = readLegacyFixedSignal(command);
      if (!legacy) {
        throw new InvalidWaitTargetError(
          `Saved wait target "${command.target}" is not something this step can wait for.`,
        );
      }
      return { beginning: existing, signal: legacy };
    }
    const resolved = resolveOrThrow(command, wait.input);
    const since = new Date(now()).toISOString();
    const beginning: Beginning = {
      since,
      ...(await placeOf(resolved, run.directory)),
      target: resolved.target,
    };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeJsonFileAtomic(file, beginning);
    return { beginning, signal: resolved.signal };
  }

  /** Real time, from when the wait began: time the daemon was down counts too. */
  async function endOf({ input: { run, step } }: Wait, { since }: Beginning): Promise<number> {
    const minutes = step.timeLimitMinutes;
    if (minutes === null) return Infinity;
    return limitEnd(run.runId, Date.parse(since), minutes * 60_000);
  }

  async function lookOnce(wait: Wait, beginning: Beginning): Promise<SignalLook> {
    const { signal, input } = wait;
    if (!signal) throw new Error("Wait signal was not initialized.");
    if (signal.kind === "minutes" || signal.kind === "moment") {
      const at = momentOf(signal, Date.parse(beginning.since)) ?? 0;
      // Both moments are known, so the earlier one counts, also when a look comes after both.
      if (now() < at || (await endOf(wait, beginning)) < at) return { kind: "not-yet" };
      return { kind: "passed", summary: `It is past ${new Date(at).toISOString()}.` };
    }
    try {
      const { repository, commit } = beginning;
      const look = await host.look(signal, { repository, commit });
      wait.blindSince = null;
      return look;
    } catch (error) {
      onProblem(input.run.runId, error);
      wait.blindSince ??= now();
      if (now() - wait.blindSince < LONGEST_BLIND_MS) return { kind: "not-yet" };
      return { kind: "failed", summary: `GitHub could not be asked: ${messageOf(error)}` };
    }
  }

  async function lookAt(wait: Wait, beginning: Beginning): Promise<void> {
    const { run, ticket, step } = wait.input;
    const look = await lookOnce(wait, beginning);
    if (!isWaiting(wait)) return;
    if (look.kind === "passed") {
      const result = { summary: look.summary, values: {}, commit: null, attachments: [] };
      const verdict = await report.finish(run.runId, { ticket, outcome: "passed", result });
      if (verdict.kind === "refused") {
        await report.trouble(run.runId, ticket, "failed", verdict.reason);
      }
      release(wait);
      return;
    }
    if (look.kind === "failed") {
      await report.trouble(run.runId, ticket, "failed", look.summary);
      release(wait);
      return;
    }
    // A pause never runs a wait out of time. It goes on looking meanwhile.
    const endsAt = await endOf(wait, beginning);
    if (!isWaiting(wait)) return;
    if (now() >= endsAt) {
      const summary = `The signal did not arrive in ${step.timeLimitMinutes} minutes.`;
      await report.trouble(run.runId, ticket, "timed out", summary);
      release(wait);
      return;
    }
    const arrivesAt = wait.signal
      ? (momentOf(wait.signal, Date.parse(beginning.since)) ?? Infinity)
      : Infinity;
    lookIn(wait, beginning, Math.min(LOOK_AGAIN_MS, endsAt - now(), arrivesAt - now()));
  }

  function lookIn(wait: Wait, beginning: Beginning, delayMs: number): void {
    if (!isWaiting(wait)) return;
    wait.cancel = schedule(Math.max(delayMs, 0), () => {
      lookAt(wait, beginning).catch((error: unknown) => {
        // The outcome could not be written down, so the step is still open.
        onProblem(wait.input.run.runId, error);
        lookIn(wait, beginning, LOOK_AGAIN_MS);
      });
    });
  }

  async function start(input: StepToStart): Promise<StepLink> {
    const command = commandOf(input);
    const key = stepKey(input.run.runId, input.ticket);
    if (closed || waits.has(key)) return LINK;
    const wait: Wait = { key, input, signal: null, blindSince: null, cancel: () => {} };
    waits.set(key, wait);
    try {
      const { beginning, signal } = await loadOrBegin(wait, command);
      if (!isWaiting(wait)) return LINK;
      wait.signal = signal;
      // The first look is not waited for: a finish waits until this start is written down.
      lookIn(wait, beginning, 0);
    } catch (error) {
      release(wait);
      throw error;
    }
    return LINK;
  }

  return {
    start,
    async check(input) {
      try {
        await start(input);
      } catch (error) {
        if (!(error instanceof InvalidWaitTargetError)) throw error;
        await report.trouble(input.run.runId, input.ticket, "failed", error.message);
      }
    },
    async stop({ run, ticket }) {
      const wait = waits.get(stepKey(run.runId, ticket));
      if (wait) release(wait);
    },
    close() {
      closed = true;
      for (const wait of waits.values()) release(wait);
    },
  };
}

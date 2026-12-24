import { readFile } from "node:fs/promises";
import type { Logger } from "pino";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import type { ProviderUsage } from "../../messages.js";
import { KEPT_READING_DETAIL } from "../../../services/quota-fetcher/last-good-readings.js";

/**
 * The turn-failure code a provider stamps when the account's sign-in itself was rejected. Claude
 * stamps it from the CLI's own authentication tag. Codex has no such tag, so it matches the
 * refusal wording of a rejected token refresh and stamps only while the sign-in file is still the
 * one the turn started on: a failure from a sign-in already replaced says nothing about the new one.
 */
export const SIGN_IN_REQUIRED_CODE = "sign_in_required";

/** How many usage checks in a row must reject the sign-in before the account is held. */
const USAGE_REJECTIONS_TO_HOLD = 2;

const SIGNED_OUT_INSTRUCTIONS =
  "This account was signed out. Sign in again in Providers settings to resume its threads.";

/** What showed the sign-in is gone: a failed turn, or the usage check being refused. */
export type SignedOutEvidence = "turn" | "usage";

/** What showed the sign-in is back. */
export type SignedInEvidence = "sign-in" | "turn" | "usage";

const SignedOutAccountSchema = z.object({
  provider: z.string(),
  since: z.string(),
  evidence: z.enum(["turn", "usage"]),
  /**
   * Whether a usage check has seen this account without a working sign-in since the hold began.
   * A working usage reading lifts the hold only after that, so a token that keeps answering for
   * a few minutes after the CLI lost its sign-in cannot lift it early.
   */
  usageDark: z.boolean(),
});
export type SignedOutAccount = z.infer<typeof SignedOutAccountSchema>;

const StoredSchema = z.object({ accounts: z.array(SignedOutAccountSchema) });

export interface SignedOutAccountsOptions {
  /** Where holds persist, so a restart neither forgets one nor announces it twice; null keeps memory only. */
  file: string | null;
  logger: Logger;
  now?: () => number;
  /**
   * Runs once per sign-out, never per failed turn. `agentId` names the thread whose turn showed
   * it, when a turn did, so an alert can open that thread.
   */
  onSignedOut?: (account: SignedOutAccount, agentId: string | null) => void;
  /** Runs once when a held account works again. */
  onSignedIn?: (provider: string, evidence: SignedInEvidence) => void;
}

/** A reading rebuilt from past limit messages. It was never checked against the provider. */
const REMEMBERED_READING_DETAIL = "claude-limit-observation";
/** A provider's last good reading, handed out again while it backs off from a rate limit; a failed check's stand-in carries KEPT_READING_DETAIL. */
const BACKED_OFF_READING_SUFFIX = "-rate-limited";

/** A reading the provider did not answer just now, so it says nothing about the sign-in today. */
function isCached(reading: ProviderUsage): boolean {
  return (
    reading.details?.some(
      (detail) =>
        detail.id === REMEMBERED_READING_DETAIL ||
        detail.id === KEPT_READING_DETAIL ||
        detail.id.endsWith(BACKED_OFF_READING_SUFFIX),
    ) ?? false
  );
}

/** A usage reading the provider answered just now, which proves the sign-in works. */
function worksNow(reading: ProviderUsage): boolean {
  return reading.status === "available" && !reading.authRecovery && !isCached(reading);
}

/**
 * A usage reading taken without a working sign-in. A fetch error says nothing either way, so a
 * network blip neither arms nor lifts a hold.
 */
function isDark(reading: ProviderUsage): boolean {
  return reading.authRecovery !== undefined || reading.status === "unavailable";
}

/** An unreadable file starts empty: the next failed turn or usage check holds the account again. */
async function readStored(options: SignedOutAccountsOptions): Promise<SignedOutAccount[]> {
  if (!options.file) return [];
  try {
    return StoredSchema.parse(JSON.parse(await readFile(options.file, "utf8"))).accounts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      options.logger.warn({ err: error }, "Could not read the signed-out accounts; starting empty");
    return [];
  }
}

/**
 * The accounts whose sign-in has died. An account enters once, on the first piece of evidence,
 * and leaves when a sign-in, a completed turn or a recovered usage reading shows it works again.
 * Everything that sends work on its own (queues, schedules, reviews, worker launches) asks here
 * first, so a dead sign-in stops costing failed turns after the first one.
 */
export class SignedOutAccounts {
  private readonly accounts = new Map<string, SignedOutAccount>();
  /** Consecutive usage checks that rejected each account not yet held. */
  private readonly usageRejections = new Map<string, number>();
  /**
   * When each account last proved its sign-in works. Memory only: a restart ends every turn that
   * began before it, and those turns are all this guards against.
   */
  private readonly signedInAt = new Map<string, number>();
  private readonly logger: Logger;
  private readonly now: () => number;
  private writing: Promise<void> = Promise.resolve();

  /** `held` seeds the holds a previous run left; `open` reads them from the file. */
  constructor(
    private readonly options: SignedOutAccountsOptions,
    held: readonly SignedOutAccount[] = [],
  ) {
    this.logger = options.logger.child({ module: "signed-out-accounts" });
    this.now = options.now ?? Date.now;
    for (const account of held) this.accounts.set(account.provider, account);
  }

  /**
   * Loads the holds a previous run saved. Await it before anything sends work, so a restart
   * cannot release a dead account's queues in the gap before the file is read.
   */
  static async open(options: SignedOutAccountsOptions): Promise<SignedOutAccounts> {
    return new SignedOutAccounts(options, await readStored(options));
  }

  isSignedOut(provider: string): boolean {
    return this.accounts.has(provider);
  }

  list(): SignedOutAccount[] {
    return [...this.accounts.values()];
  }

  /**
   * A turn on this account failed because its sign-in was rejected. Once the account has signed
   * in again, only a turn known to have started afterwards counts: a turn still dying on the old
   * sign-in must not hold the new one, pause its queues and raise a false alert. Skipping a real
   * one costs a single further failed turn, which then holds the account.
   */
  reportTurnFailure(provider: string, agentId: string, startedAt: Date | null): void {
    const signedInAt = this.signedInAt.get(provider);
    if (signedInAt !== undefined && (!startedAt || startedAt.getTime() < signedInAt)) {
      this.logger.info({ provider }, "Ignored a sign-in failure from before the account signed in");
      return;
    }
    this.hold(provider, "turn", agentId);
  }

  /**
   * A turn on this account completed. It lifts a hold only when the turn began after the hold
   * did: a turn already under way when the sign-in died can still finish on the token it had,
   * and that must not release the account's queues into another failure and a second alert.
   */
  reportTurnCompleted(provider: string, startedAt: Date | null): void {
    const held = this.accounts.get(provider);
    if (!held || !startedAt || startedAt.getTime() < Date.parse(held.since)) return;
    this.confirmSignedIn(provider, "turn");
  }

  /** The account demonstrably works: a sign-in finished on it, or a new turn completed. */
  confirmSignedIn(provider: string, evidence: SignedInEvidence): void {
    this.usageRejections.delete(provider);
    // Recorded for an account not held too: its sign-in may have been replaced before any
    // failure arrived, and the old sign-in's failures can still be on their way.
    this.signedInAt.set(provider, this.now());
    if (!this.accounts.delete(provider)) return;
    this.persist();
    this.logger.info({ provider, evidence }, "Account signed in again; its threads resume");
    this.options.onSignedIn?.(provider, evidence);
  }

  /**
   * Takes the usage readings just fetched, before any overlay. Repeated readings served from a
   * back-off must not be passed: each one would count as another check.
   */
  observeUsage(readings: readonly ProviderUsage[]): void {
    for (const reading of readings) {
      const held = this.accounts.get(reading.providerId);
      if (held) this.observeHeld(held, reading);
      else this.observeFree(reading);
    }
  }

  /**
   * Marks a held account's reading. `signedOutSince` says the account's work is actually held,
   * which is what the app's notice reads: `authRecovery` alone also appears after a single
   * refused usage check, before anything is held. `authRecovery` is what launch routing and the
   * account picker read; a reading that already carries one keeps its own instructions. The added
   * one names the interactive sign-in, so the app opens that rather than manual steps when the
   * usage check itself still answers, as it can for a while after the CLI lost its sign-in.
   */
  overlay(reading: ProviderUsage): ProviderUsage {
    const held = this.accounts.get(reading.providerId);
    if (!held) return reading;
    return {
      ...reading,
      signedOutSince: held.since,
      authRecovery: reading.authRecovery ?? {
        method: "device_code",
        instructions: SIGNED_OUT_INSTRUCTIONS,
      },
    };
  }

  /** Resolves once every pending write has landed. */
  flush(): Promise<void> {
    return this.writing;
  }

  private observeHeld(held: SignedOutAccount, reading: ProviderUsage): void {
    if (held.usageDark && worksNow(reading)) {
      this.confirmSignedIn(held.provider, "usage");
      return;
    }
    if (!held.usageDark && isDark(reading)) {
      this.accounts.set(held.provider, { ...held, usageDark: true });
      this.persist();
    }
  }

  private observeFree(reading: ProviderUsage): void {
    if (!reading.authRecovery) {
      this.usageRejections.delete(reading.providerId);
      return;
    }
    const rejections = (this.usageRejections.get(reading.providerId) ?? 0) + 1;
    this.usageRejections.set(reading.providerId, rejections);
    if (rejections >= USAGE_REJECTIONS_TO_HOLD) this.hold(reading.providerId, "usage");
  }

  private hold(provider: string, evidence: SignedOutEvidence, agentId: string | null = null): void {
    if (this.accounts.has(provider)) return;
    this.usageRejections.delete(provider);
    const account: SignedOutAccount = {
      provider,
      since: new Date(this.now()).toISOString(),
      evidence,
      // The usage check already saw a usage-reported sign-out without a working sign-in.
      usageDark: evidence === "usage",
    };
    this.accounts.set(provider, account);
    this.persist();
    this.logger.warn({ provider, evidence }, "Account signed out; holding its threads");
    this.options.onSignedOut?.(account, agentId);
  }

  private persist(): void {
    const { file } = this.options;
    if (!file) return;
    const stored = { accounts: this.list() };
    this.writing = this.writing
      .then(() => writeJsonFileAtomic(file, stored))
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Could not save the signed-out accounts");
      });
  }
}

/** One sign-out to tell the owner about; `agentId` names the thread to open, when a turn showed it. */
export interface SignedOutAlert {
  provider: string;
  agentId: string | null;
}

/**
 * Keeps sign-out alerts raised before anything can send them. Usage checks and restarted turns
 * run before the daemon's notification sender exists, and an account is announced only once, so
 * an alert dropped in that gap would never reach the owner.
 */
export class SignedOutAlerts {
  private send: ((alert: SignedOutAlert) => void) | null = null;
  private readonly waiting: SignedOutAlert[] = [];

  raise(alert: SignedOutAlert): void {
    if (this.send) this.send(alert);
    else this.waiting.push(alert);
  }

  /** Names the sender, and sends everything raised before there was one. */
  ready(send: (alert: SignedOutAlert) => void): void {
    this.send = send;
    for (const alert of this.waiting.splice(0)) send(alert);
  }
}

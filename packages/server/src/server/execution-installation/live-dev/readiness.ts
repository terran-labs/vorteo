import type { LiveDevRequirement, LiveDevServerState } from "@getpaseo/protocol/live-dev";
import type { Containment } from "./checkout-base.js";

export function missingLabReleaseRevision(component: "Host" | "coordinator"): string {
  return `The installed ${component} build has no recorded source commit. Run an installer upgrade to a build with a recorded source commit before requesting a Lab self-update.`;
}

/**
 * What the coordinator observed about live mode. Gathering is the service's job; judging it is
 * here, so every screen that explains live mode reads one list. See docs/live-dev-mode.md.
 */
export interface LiveDevFacts {
  /** Why this installation has no address the dev server admits, or null when it has one. */
  addressProblem: string | null;
  /** Stable, Lab, or a record that cannot be read. */
  type: "stable" | "lab" | "unreadable";
  /** The commit the installed Host release was built from; null when the release names none. */
  installedRevision: string | null;
  releaseProblem: string | null;
  /** The installation's source folder, where a new live checkout starts. */
  sourceDirectory: string | null;
  checkoutExists: boolean;
  /** Whether the live checkout's HEAD contains the installed commit; null when not asked. */
  checkoutHasInstalled: Containment | null;
  preparation: {
    state: "idle" | "running" | "failed";
    /** The installed commit was found neither in the source folder nor on its origin. */
    sourceMissing: boolean;
  };
  /** True once the live checkout's dependencies were installed and built. */
  prepared: boolean;
  server: { state: LiveDevServerState; detail: string | null };
}

type Verdict = Pick<LiveDevRequirement, "met" | "detail">;

const WAITING = "Waits for the requirements above.";
const MET: Verdict = { met: true, detail: null };

function short(revision: string): string {
  return revision.slice(0, 12);
}

function sourceRequirement(facts: LiveDevFacts): Verdict {
  if (facts.releaseProblem) return { met: facts.checkoutExists, detail: facts.releaseProblem };
  const revision = facts.installedRevision;
  // Older releases still serve the interface. The separate self-update guard needs ancestry.
  if (!revision) return { met: true, detail: missingLabReleaseRevision("Host") };
  if (facts.checkoutExists) {
    // The live interface is being served either way, so this is a note, not a blocker.
    if (facts.checkoutHasInstalled === "probably-not")
      return {
        met: true,
        detail: `The live checkout may not contain the installed build (${short(revision)}); its history here is too short to be sure. If the installer upgraded this installation since the checkout was last synced, bring that build in with live-dev sync before a lab self-update.`,
      };
    if (facts.checkoutHasInstalled === "no")
      return {
        met: true,
        detail: `The live checkout does not contain the installed build (${short(revision)}), so the live interface can differ from the running daemon. Bring it in with live-dev sync when that build is on main, otherwise by promoting a local branch made at that commit. Until then a lab self-update is refused, because it would rebuild the daemon from the live checkout's older code.`,
      };
    return MET;
  }
  // Only a finished search is reported; while the coordinator is still fetching, the checkout
  // requirement says it is preparing.
  if (facts.preparation.state === "failed" && facts.preparation.sourceMissing)
    return {
      met: false,
      detail: `The installed build (${short(revision)}) is not in the installation's source folder or on its origin, so the live checkout cannot start from it. Fetch that commit into ${facts.sourceDirectory ?? "the source folder"} from a full, not shallow, checkout that built it (git fetch <checkout> ${revision}). The live checkout then starts by itself.`,
    };
  return MET;
}

function checkoutRequirement(facts: LiveDevFacts): Verdict {
  if (facts.preparation.state === "running")
    return { met: false, detail: "Preparing the live checkout. This takes several minutes." };
  if (facts.preparation.state === "failed")
    return {
      met: false,
      detail:
        "The live checkout could not be prepared. The coordinator log has details. Choose Stable and then Lab to try again.",
    };
  if (facts.checkoutExists && facts.prepared) return MET;
  return { met: false, detail: "The live checkout is not prepared yet." };
}

function serverRequirement(facts: LiveDevFacts): Verdict {
  if (facts.server.state === "ready") return MET;
  const fallback: Record<Exclude<LiveDevServerState, "ready">, string> = {
    stopped: "The live dev server is stopped.",
    starting: "The live dev server is starting.",
    failed: "The live dev server is not running. The coordinator log has details.",
  };
  return { met: false, detail: facts.server.detail ?? fallback[facts.server.state] };
}

function typeRequirement(facts: LiveDevFacts): Verdict {
  if (facts.type === "lab") return MET;
  return {
    met: false,
    detail:
      facts.type === "unreadable"
        ? "The installation type record is unreadable. Choose Stable in General settings to repair it, then Lab."
        : "The installation type is Stable. Choose Lab in General settings.",
  };
}

/**
 * Everything live mode needs, in the order it is needed. A requirement behind an unmet one
 * reports that it waits, so the first unmet entry is always the one to fix. A met requirement
 * may still carry a `detail`: a note about something that does not stop the live interface.
 */
export function liveDevRequirements(facts: LiveDevFacts): LiveDevRequirement[] {
  const steps: { id: string; label: string; verdict: () => Verdict }[] = [
    { id: "type", label: "Installation type is Lab", verdict: () => typeRequirement(facts) },
    {
      id: "address",
      label: "Address the dev server admits",
      verdict: () => ({ met: facts.addressProblem === null, detail: facts.addressProblem }),
    },
    {
      id: "source",
      label: "Installed build available to start from",
      verdict: () => sourceRequirement(facts),
    },
    { id: "checkout", label: "Live checkout prepared", verdict: () => checkoutRequirement(facts) },
    { id: "server", label: "Live dev server running", verdict: () => serverRequirement(facts) },
  ];
  let blocked = false;
  return steps.map(({ id, label, verdict }) => {
    if (blocked) return { id, label, met: false, detail: WAITING };
    const result = verdict();
    if (!result.met) blocked = true;
    return { id, label, met: result.met, detail: result.detail };
  });
}

/** Why a Lab is not serving the live interface, or null when it is, or when the type is not Lab. */
export function liveBlocker(requirements: readonly LiveDevRequirement[]): string | null {
  const type = requirements.find((requirement) => requirement.id === "type");
  // Stable is a choice, not a fault.
  if (!type?.met) return null;
  const first = requirements.find((requirement) => !requirement.met);
  return first ? (first.detail ?? `${first.label} is not ready.`) : null;
}

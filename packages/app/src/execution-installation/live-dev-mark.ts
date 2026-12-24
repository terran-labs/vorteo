import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";

/** How the coordinator served this tab. */
export interface LiveDevDocument {
  source: "live" | "static" | undefined;
  /** The state on the coordinator's marker, or null when the page carries none. */
  marker: string | null;
  detail: string | null;
  /** The tab uses a loopback recovery address, which always serves the static interface. */
  local: boolean;
}

export interface LiveDevMark {
  state: LiveDevMarkState;
  /** The interface the owner has now; null when a fallback stands in for Live dev. */
  chosen: LiveDevInterface | null;
  tone: "success" | "muted" | "warning" | "error";
  label: string;
  title: string;
  body: string;
  detail: string | null;
  branch: string | null;
  /** False where this browser cannot choose: a recovery address, or a locked owner session. */
  canSwitch: boolean;
}

export type LiveDevInterface = "live" | "static";
type FallbackState = "static" | "fallback" | "slow" | "starting" | "down" | "locked" | "local";
export type LiveDevMarkState = "live" | FallbackState;

const FALLBACK_COPY: Record<FallbackState, Pick<LiveDevMark, "label" | "title" | "body">> = {
  static: {
    label: "Static",
    title: "Static interface",
    body: "You chose the static interface for this browser. It shows the last installed release, which live edits never touch.",
  },
  fallback: {
    label: "Static",
    title: "Static interface",
    body: "This tab shows the last installed release. Live edits do not appear here.",
  },
  slow: {
    label: "Slow",
    title: "Live dev is slow to answer",
    body: "The live dev server did not answer in time, so this tab shows the static interface.",
  },
  starting: {
    label: "Starting",
    title: "Live dev is starting",
    body: "The live dev server is still starting, so this tab shows the static interface. Try again in a moment.",
  },
  down: {
    label: "Offline",
    title: "Live dev is unavailable",
    body: "The live dev server is not running, so this tab shows the static interface.",
  },
  locked: {
    label: "Locked",
    title: "Owner session locked",
    body: "Unlock with the owner password in the warning at the lower right to return to Live dev.",
  },
  local: {
    label: "Static",
    title: "Local recovery address",
    body: "This address always shows the static interface. Open the installation's HTTPS address for Live dev.",
  },
};

const OPEN_LIVE_BODY = {
  starting: "The live dev server is starting again. Edits appear in this tab once it is ready.",
  down: "The live dev server is not running, so edits do not appear in this tab.",
} as const;

/** A tab that already shows the live checkout stays on it when the server behind it stops. */
function openLiveState(liveDev: LiveDevStatus | null): "live" | keyof typeof OPEN_LIVE_BODY {
  if (!liveDev || (liveDev.available && liveDev.server.state === "ready")) return "live";
  return liveDev.available && liveDev.server.state === "starting" ? "starting" : "down";
}

const FALLBACK_TONE: Partial<Record<FallbackState, LiveDevMark["tone"]>> = {
  static: "muted",
  down: "error",
};

function fallbackState(page: LiveDevDocument, liveDev: LiveDevStatus | null): FallbackState {
  if (page.local || page.marker === "local") return "local";
  if (page.marker === "locked") return "locked";
  // The owner's own choice of the static interface stays what it is when the server later fails.
  if (page.marker === "safe") return "static";
  if (liveDev && (!liveDev.available || liveDev.server.state === "failed")) return "down";
  if (page.marker === "slow" || page.marker === "starting" || page.marker === "down")
    return page.marker;
  if (liveDev?.server.state === "stopped") return "down";
  return liveDev?.server.state === "starting" ? "starting" : "fallback";
}

function markDetail(
  page: LiveDevDocument,
  liveDev: LiveDevStatus | null,
  error: string | null,
  live: boolean,
): string | null {
  const unmet = liveDev?.requirements?.find((requirement) => !requirement.met);
  if (unmet) return unmet.detail ?? `${unmet.label} is pending.`;
  if (error) return error;
  if (liveDev && !liveDev.available && liveDev.reason) return liveDev.reason;
  if (live) return null;
  return liveDev?.server.detail ?? page.detail;
}

/** The mark beside the installation's name, or null when the installation is not in Live dev. */
export function resolveLiveDevMark(
  page: LiveDevDocument,
  liveDev: LiveDevStatus | null,
  error: string | null,
): LiveDevMark | null {
  // A development bundle alone is not Live dev: a plain Expo server serves one too, with no
  // coordinator behind it. The coordinator's marker or its own status says so.
  if (liveDev?.mode !== "live" && !page.marker) return null;
  const branch = liveDev?.checkout?.branch ?? null;
  const openState = openLiveState(liveDev);
  if (page.source === "live" && openState !== "live") {
    return {
      state: openState,
      chosen: "live",
      tone: FALLBACK_TONE[openState] ?? "warning",
      label: FALLBACK_COPY[openState].label,
      title: FALLBACK_COPY[openState].title,
      body: OPEN_LIVE_BODY[openState],
      detail: markDetail(page, liveDev, error, false),
      branch,
      canSwitch: true,
    };
  }
  if (page.source === "live") {
    return {
      state: "live",
      chosen: "live",
      tone: "success",
      label: "Live",
      title: "Live dev",
      body: "This tab shows the live checkout. Edits appear within seconds.",
      detail: markDetail(page, liveDev, error, true),
      branch,
      canSwitch: true,
    };
  }
  const state = fallbackState(page, liveDev);
  return {
    state,
    chosen: state === "static" ? "static" : null,
    tone: FALLBACK_TONE[state] ?? "warning",
    ...FALLBACK_COPY[state],
    detail: markDetail(page, liveDev, error, false),
    branch,
    canSwitch: state !== "local" && state !== "locked",
  };
}

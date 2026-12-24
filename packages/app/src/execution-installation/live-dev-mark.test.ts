import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";
import { expect, test } from "vitest";
import { resolveLiveDevMark, type LiveDevDocument } from "./live-dev-mark";

const LIVE_DEV: LiveDevStatus = {
  available: true,
  reason: null,
  mode: "live",
  revision: "rev-1",
  changedAt: null,
  server: { state: "ready", detail: null },
  checkout: { path: "/lab/source", branch: "live/main", head: null },
  requirements: [],
};
const FAILED: LiveDevStatus = {
  ...LIVE_DEV,
  server: { state: "failed", detail: "The server stopped." },
};

function served(marker: string | null, overrides: Partial<LiveDevDocument> = {}): LiveDevDocument {
  return {
    source: marker === "live" ? "live" : "static",
    marker,
    detail: null,
    local: false,
    ...overrides,
  };
}

test.each([
  ["a live page", served("live"), LIVE_DEV, { state: "live", chosen: "live", canSwitch: true }],
  [
    "a live page whose server then fails",
    served("live"),
    FAILED,
    { state: "down", chosen: "live", tone: "error", detail: "The server stopped." },
  ],
  [
    "the owner's own static choice, also after the server fails",
    served("safe"),
    FAILED,
    { state: "static", chosen: "static", tone: "muted", detail: "The server stopped." },
  ],
  [
    "a slow start that then failed",
    served("starting"),
    FAILED,
    { state: "down", chosen: null, tone: "error", canSwitch: true },
  ],
  ["a locked session", served("locked"), null, { state: "locked", canSwitch: false }],
  [
    "a recovery address",
    served(null, { local: true }),
    LIVE_DEV,
    { state: "local", canSwitch: false },
  ],
])("shows %s", (_name, page, liveDev, expected) => {
  expect(resolveLiveDevMark(page, liveDev, null)).toMatchObject(expected);
});

test("shows no mark outside Live dev", () => {
  expect(resolveLiveDevMark(served(null), { ...LIVE_DEV, mode: "reliable" }, null)).toBeNull();
  // A plain development server, with no coordinator and so no marker or status.
  expect(resolveLiveDevMark(served(null, { source: "live" }), null, null)).toBeNull();
});

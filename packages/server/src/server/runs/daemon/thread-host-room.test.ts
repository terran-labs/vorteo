import { expect, it } from "vitest";

import { QuotaLatchError, WorkerLaunchRefusal } from "../../agent/agent-manager.js";
import { QuotaReserveAdmissionError } from "../../agent/quota-reserve/admission.js";
import { RestartHoldError } from "../../agent/restart-hold.js";
import { SignedOutHoldError } from "../../agent/sign-in/hold-error.js";
import { isNoRoomYet } from "./thread-host-room.js";

it.each([
  ["a full team", new WorkerLaunchRefusal("full", "worker-limit"), true],
  ["no free account", new WorkerLaunchRefusal("none", "worker-account-unavailable"), true],
  ["a full team at turn start", new Error("Worker limit reached. Wait for a worker."), true],
  ["a quota pause", new QuotaLatchError("paused"), true],
  ["a restart", new RestartHoldError(), true],
  ["a refusal behind a failed turn", new Error("x", { cause: new RestartHoldError() }), true],
  ["a stop the owner must lift", new QuotaReserveAdmissionError("manual"), false],
  ["a signed-out account", new SignedOutHoldError("claude"), false],
  ["delegation off", new WorkerLaunchRefusal("off", "delegation-disabled"), false],
  ["any other failure", new Error("Agent is archived: a"), false],
])("tells waiting from failing: %s", (_name, error, waits) => {
  expect(isNoRoomYet(error)).toBe(waits);
});

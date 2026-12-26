import { helperReviewFixture } from "./helper-review.fixture";
import type { InstallationEnrollmentStatus } from "@getpaseo/protocol/installation-enrollment";
import { expect, test } from "vitest";
import { OwnerAccessExpired, type InstallationClient } from "./client";
import type { MaintenanceServiceView } from "@getpaseo/protocol/maintenance-service-status";
import {
  InstallationPanelModel,
  restartExplanation,
  restartOwnerDetail,
  restartRequestSummary,
  restartForceDeadline,
  restartBannerTitle,
  restartCancellable,
  delegationOverdueNote,
  restartNoticeVisible,
  restartBlockingReason,
  restartActionDisabledReason,
  supervisorRepairNeedsImmediateApproval,
  passwordCopyCommand,
} from "./panel-model";
import type { RestartJob } from "@getpaseo/protocol/execution-installation";
import type { LiveDevStatus } from "@getpaseo/protocol/live-dev";
import type { InstructionRequestQuery } from "@getpaseo/protocol/instruction-requests";
import { maintenanceProgress, messageHold } from "./maintenance-progress";

function enrollmentStatusModel(
  read: () => Promise<InstallationEnrollmentStatus | null>,
  restartSummary: () => Promise<null> = async () => null,
  services: Partial<
    Pick<
      InstallationClient,
      | "maintenanceServices"
      | "cancelMaintenanceService"
      | "recoveryAccess"
      | "restoreSession"
      | "decide"
      | "lock"
      | "unlock"
      | "dismissHealthFailure"
      | "listHealthDismissals"
    >
  > = {},
) {
  return new InstallationPanelModel({
    restartSummary,
    restoreSession: async () => true,
    lock: async () => {},
    unlock: async () => {},
    passwordFile: null,
    sessionsSupported: true,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    listRestarts: async () => [],
    listHelpers: async () => [],
    decide: async () => {
      throw new Error("Unexpected maintenance decision");
    },
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    enrollmentStatus: read,
    ...services,
  });
}

const enrollmentStatusFixture: InstallationEnrollmentStatus = {
  version: 1,
  installationId: "00000000-0000-4000-8000-000000000001",
  checkedAt: "2026-10-15T12:00:00.000Z",
  authority: "not-enrolled",
  grantRevision: null,
  activation: "not-enrolled",
  completedSteps: 0,
  totalSteps: 0,
  services: [],
  steps: [],
};

test("enrollment status retains its last observation on refresh failure and clears the error on recovery", async () => {
  let unavailable = false;
  const model = enrollmentStatusModel(async () => {
    if (unavailable) throw new Error("Connection failed");
    return enrollmentStatusFixture;
  });
  await model.initialize();
  expect(model.getState().enrollmentStatus).toEqual(enrollmentStatusFixture);
  unavailable = true;
  await model.refreshEnrollmentStatus();
  expect(model.getState().enrollmentStatus).toEqual(enrollmentStatusFixture);
  expect(model.getState().enrollmentError).toContain("Last known");
  expect(model.getState().enrollmentRefreshing).toBe(false);
  unavailable = false;
  await model.refreshEnrollmentStatus();
  expect(model.getState().enrollmentError).toBeNull();
});

test("enrollment status refresh cannot restore private state after locking owner controls", async () => {
  let wait = false;
  const pending = Promise.withResolvers<InstallationEnrollmentStatus | null>();
  let reads = 0;
  const model = enrollmentStatusModel(async () => {
    reads++;
    return wait ? pending.promise : enrollmentStatusFixture;
  });
  await model.initialize();
  wait = true;
  const first = model.refreshEnrollmentStatus();
  await model.refreshEnrollmentStatus();
  expect(reads).toBe(2);
  expect(model.getState().enrollmentRefreshing).toBe(true);
  await model.lock();
  pending.resolve(enrollmentStatusFixture);
  await first;
  expect(model.getState()).toMatchObject({
    unlocked: false,
    enrollmentStatus: null,
    enrollmentRefreshing: false,
  });
});

test("enrollment status authentication expiry clears observations instead of retaining private readiness", async () => {
  let expired = false;
  const model = enrollmentStatusModel(async () => {
    if (expired) throw new OwnerAccessExpired("Owner session expired");
    return enrollmentStatusFixture;
  });
  await model.initialize();
  expired = true;
  await model.refreshEnrollmentStatus();
  expect(model.getState()).toMatchObject({
    unlocked: false,
    enrollmentStatus: null,
    enrollmentRefreshing: false,
  });
});

test("owner access restored on another page unlocks only after the server confirms this session", async () => {
  let authenticated = true;
  let expired = false;
  let check: Promise<boolean> | null = null;
  const model = enrollmentStatusModel(
    async () => {
      if (expired) throw new OwnerAccessExpired("Owner session expired");
      return enrollmentStatusFixture;
    },
    async () => null,
    { restoreSession: () => check ?? Promise.resolve(authenticated) },
  );
  await model.initialize();
  expired = true;
  authenticated = false;
  await model.refresh();
  expect(model.getState()).toMatchObject({ unlocked: false, enrollmentStatus: null });
  // The server still denies this cookie, so polling keeps the page locked.
  await model.refresh();
  expect(model.getState()).toMatchObject({ unlocked: false, enrollmentStatus: null });
  // Another page unlocked the shared session; the server now confirms it.
  expired = false;
  authenticated = true;
  await model.refresh();
  expect(model.getState()).toMatchObject({
    unlocked: true,
    error: null,
    enrollmentStatus: enrollmentStatusFixture,
  });
  // A local lock during a pending check wins over its stale answer.
  await model.lock();
  const pending = Promise.withResolvers<boolean>();
  check = pending.promise;
  const refreshing = model.refresh();
  await model.lock();
  pending.resolve(true);
  await refreshing;
  expect(model.getState()).toMatchObject({ unlocked: false, enrollmentStatus: null });
});

test("saved connections skip setup on reload without unlocking owner controls", async () => {
  let queries = 0;
  const model = new InstallationPanelModel(
    {
      restartSummary: async () => null,
      restoreSession: async () => false,
      lock: async () => {},
      passwordFile: null,
      sessionsSupported: false,
      profileSharingStatus: async () => null,
      resolveProfileConflict: async () => {},
      unlock: async () => {},
      listHelpers: async () => [],
      decideHelper: async () => {
        throw new Error("Unexpected helper decision");
      },
      listRestarts: async () => {
        queries++;
        return [];
      },
      decide: async () => {
        throw new Error("Unexpected approval");
      },
    },
    { connectionsRegistered: true },
  );
  expect(model.getState()).toMatchObject({ visible: false, unlocked: false, password: "" });
  await model.refresh();
  expect(queries).toBe(0);
  model.open();
  expect(model.getState()).toMatchObject({ visible: true, unlocked: false });
});

test("opening or observing a request never approves it", async () => {
  let approvals = 0;
  let refusal: string | null = null;
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "container-agent",
    reason: "Update",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    status: "pending",
    detail: "Approval required",
  };
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [job],
    decide: async () => {
      if (refusal) throw new Error(refusal);
      approvals++;
    },
  });
  model.setPassword("owner-password");
  await model.unlock();
  expect(model.getState().password).toBe("");
  expect(model.getState().visible).toBe(false);
  model.close();
  await model.refresh();
  expect(model.getState().visible).toBe(false);
  model.open();
  expect(approvals).toBe(0);
  refusal = "Restart request is missing or changed";
  await model.decide(job, "approve");
  // The refresh that follows a refusal must not take its reason away.
  await model.refresh();
  expect(model.getState()).toMatchObject({ notice: refusal, noticeFailed: true });
  refusal = null;
  await model.decide(job, "approve");
  expect(approvals).toBe(1);
  expect(model.getState().noticeFailed).toBe(false);
});

test("a session host query the interface cannot parse never blocks the rest of Installation controls", async () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "container-agent",
    reason: "Update",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    status: "pending",
    detail: "Approval required",
  };
  let answer: () => Promise<null> = async () => {
    throw new Error("Session host receipt changed. Refresh before another action.");
  };
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [job],
    decide: async () => {},
    sessionHost: () => answer(),
  });
  model.setPassword("owner-password");
  await model.unlock();
  // The restart list and its approval buttons arrive; the session host card reports its failure.
  expect(model.getState().jobs).toEqual([job]);
  expect(model.getState().sessionHost).toBeNull();
  expect(model.getState().sessionHostError).toContain("Session host receipt changed");
  // A later answer the interface can parse replaces the error.
  answer = async () => null;
  await model.refresh();
  expect(model.getState().jobs).toEqual([job]);
});

test("failed unlock remains visible and can be retried without granting authority", async () => {
  let attempts = 0;
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {
      if (++attempts === 1) throw new Error("Incorrect installation password");
    },
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [],
    decide: async () => {
      throw new Error("Unexpected approval");
    },
  });
  model.setPassword("incorrect");
  await model.unlock();
  expect(model.getState()).toMatchObject({
    unlocked: false,
    busy: false,
    visible: true,
    error: "Incorrect installation password",
  });
  model.clearPasswordDraft();
  expect(model.getState()).toMatchObject({ password: "", error: null, unlocked: false });
  expect(attempts).toBe(1);
  model.setPassword("correct");
  await model.unlock();
  expect(model.getState()).toMatchObject({
    unlocked: true,
    busy: false,
    visible: false,
    error: null,
    password: "",
  });
});

test("restoring a browser session retains owner access and locking never approves requests", async () => {
  let approvals = 0;
  let locks = 0;
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => true,
    passwordFile: "/installation/owner-password",
    sessionsSupported: true,
    lock: async () => {
      locks++;
    },
    unlock: async () => {},
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [],
    decide: async () => {
      approvals++;
    },
  });
  await model.initialize();
  expect(model.getState()).toMatchObject({
    unlocked: true,
    visible: false,
    password: "",
    passwordFile: "/installation/owner-password",
    sessionsSupported: true,
  });
  await model.lock();
  expect(model.getState()).toMatchObject({ unlocked: false, password: "", jobs: [] });
  expect(locks).toBe(1);
  expect(approvals).toBe(0);
});

test("the approval queue retains old requests, excludes completed requests and keeps only the newest per target", async () => {
  const base: RestartJob = {
    id: "host-old",
    revision: "revision",
    target: "host",
    requestedBy: "host-agent",
    reason: "Prepared",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    status: "pending",
    detail: "Approval required",
  };
  let jobs: RestartJob[] = [
    base,
    { ...base, id: "expired", target: "container-daemon", expiresAt: "2020-01-01T00:00:00.000Z" },
    { ...base, id: "completed", status: "succeeded" },
    { ...base, id: "host-new", requestedBy: "owner" },
    { ...base, id: "container", target: "container-daemon" },
  ];
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => true,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: true,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => jobs,
    decide: async () => {},
  });
  await model.initialize();
  expect(model.getState().pendingJobs.map((job) => job.id)).toEqual(["container", "host-new"]);
  expect(model.getState().jobs).toEqual(jobs);
  expect(model.getState().visible).toBe(false);
  expect(model.getState().lastUpdatedAt).not.toBeNull();
  jobs = jobs.map((job) => (job.id === "container" ? { ...job, status: "running" as const } : job));
  await model.refresh();
  expect(model.getState().jobs.find((job) => job.id === "container")?.status).toBe("running");
  expect(model.getState().pendingJobs.map((job) => job.id)).toEqual(["host-new"]);
  jobs = structuredClone(jobs);
  for (const job of jobs) job.expiresAt = "2020-01-01T00:00:00.000Z";
  await model.refresh();
  expect(model.getState().pendingJobs.map((job) => job.id)).toEqual(["host-new"]);
});

test("owner expiry during session restoration does not navigate away from an open editor", async () => {
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => {
      throw new OwnerAccessExpired("Unlock controls to continue.");
    },
    passwordFile: null,
    sessionsSupported: true,
    lock: async () => {},
    unlock: async () => {},
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [],
    decide: async () => {},
  });
  await model.initialize();
  expect(model.getState()).toMatchObject({
    initialized: true,
    busy: false,
    unlocked: false,
    visible: false,
    error: "Unlock controls to continue.",
  });
});

test("restart explanations lead with the authored change and keep technical detail separate", () => {
  for (const header of ["(AI Generated)", "(AI Generated)."]) {
    for (const newline of ["\n", "\r\n"]) {
      expect(
        restartExplanation(
          `${header}${newline}${newline}Restart Host to activate protected workspaces.\n\nValidation passed.\n\nRollback is prepared.`,
        ),
      ).toEqual({
        summary: "Restart Host to activate protected workspaces.",
        details: "Validation passed.\n\nRollback is prepared.",
      });
    }
  }
  for (const prefix of [
    "(AI Generated) prose\n\n",
    "(AI Generated).extra\n\n",
    "(ai generated)\n\n",
    " (AI Generated)\n\n",
    "(AI Generated) \n\n",
    "(AI Generated).\n",
    "(AI Generated)\n \n",
    "Quoted later:\n\n(AI Generated).\n\n",
  ]) {
    const reason = `${prefix}Restart Host to activate protected workspaces.`;
    const explanation = restartExplanation(reason);
    expect(`${explanation.summary}\n\n${explanation.details}`).toContain(prefix.trim());
  }
  expect(restartExplanation("Restart Dev to activate shared profiles.")).toEqual({
    summary: "Restart Dev to activate shared profiles.",
    details: "",
  });
});

test("restart summaries omit build hashes", () => {
  expect(
    restartExplanation(
      "Restart Host to activate release 0123456789abcdef0123456789abcdef01234567 with protected workspaces.",
    ).summary,
  ).toBe("Restart Host to activate release with protected workspaces.");
});

test("legacy restart paragraphs show one sentence about the change", () => {
  const reason =
    "The owner requested another restart. The previous request was cancelled. Host already restarted. Dev remains on v139, worker 12345; this request activates v153 for Standing and Protected workspaces. It does not reload the coordinator.\n\nValidation passed.";
  expect(restartExplanation(reason)).toEqual({
    summary: "This restart activates v153 for Standing and Protected workspaces.",
    details: reason,
  });
  expect(
    restartExplanation("Maintenance was requested. Review the details. Wait until idle.").summary,
  ).toBe("Maintenance was requested.");
});

test("restart summaries omit version and source metadata without dangling labels", () => {
  expect(
    restartExplanation(
      "Activate task environments, version 0.11.0-beta.3.vorteo.175, source 0123456789abcdef0123456789abcdef01234567.",
    ).summary,
  ).toBe("Activate task environments.");
});

test("pending supervisor repair remains visible alongside an active source update", async () => {
  const base: RestartJob = {
    id: "source",
    revision: "revision",
    target: "container-daemon",
    requestedBy: "host-agent",
    reason: "Source update",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    status: "running",
    detail: "Installing",
  };
  const jobs: RestartJob[] = [
    base,
    { ...base, id: "supervisor", status: "pending", supervisorPlanSha256: "a".repeat(64) },
    { ...base, id: "factory", status: "pending", factoryRuntimePlanSha256: "c".repeat(64) },
  ];
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => true,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: true,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => jobs,
    decide: async () => {},
  });
  await model.initialize();
  expect(model.getState().pendingJobs.map((job) => job.id)).toEqual(["factory", "supervisor"]);
  expect(model.getState().jobs).toEqual(jobs);
  expect(restartBannerTitle(jobs[2]!)).toBe("Factory startup adoption needs review");
  expect(restartBannerTitle({ ...jobs[2]!, status: "running" })).toBe(
    "Adopting Factory startup in the legacy container",
  );
});

test("sidebar distinguishes blocked source updates from owner approval", () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "container-agent",
    reason: "Install features",
    createdAt: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Contributions need correction",
    sourceBatch: { status: "conflict", contributions: [] },
  };
  expect(restartBannerTitle(job)).toBe("Host daemon update awaiting agent repair");
  expect(restartBlockingReason(job)).toBe("Contributions need correction");
  expect(restartNoticeVisible(job)).toBe(false);
  expect(restartNoticeVisible({ ...job, target: "container-daemon" })).toBe(false);
  expect(restartNoticeVisible({ ...job, sourceBatch: undefined })).toBe(true);
  expect(restartNoticeVisible({ ...job, status: "approved" })).toBe(true);
  expect(restartNoticeVisible({ ...job, status: "running" })).toBe(true);
  for (const [status, title] of [
    ["preparing", "update is being checked"],
    ["waiting", "update is waiting"],
    ["ready", "restart needs approval"],
  ] as const) {
    const changed = { ...job, sourceBatch: { ...job.sourceBatch!, status } };
    expect(restartBannerTitle(changed)).toBe(`Host daemon ${title}`);
    expect(restartBlockingReason(changed)).toBeNull();
    expect(restartNoticeVisible(changed)).toBe(status === "ready");
  }
  expect(restartBannerTitle({ ...job, target: "container-daemon" })).toBe(
    "Legacy container daemon update awaiting agent repair",
  );
});

test("a wedged Dev offers immediate review of only its exact supervisor repair", () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "container-daemon",
    requestedBy: "host-agent",
    reason: "Dev supervisor is FATAL after a source update",
    createdAt: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Owner approval required",
    supervisorPlanSha256: "a".repeat(64),
    impact: {
      target: "container-daemon",
      checkedAt: new Date().toISOString(),
      agents: [],
      pendingStarts: 0,
      idleRestartSupported: false,
      error: "Cannot verify agent activity. The target may be offline.",
    },
  };
  expect(supervisorRepairNeedsImmediateApproval(job)).toBe(true);
  // An answering Dev keeps the finish-turns route; a plain restart never gains this action.
  expect(
    supervisorRepairNeedsImmediateApproval({ ...job, impact: { ...job.impact!, error: null } }),
  ).toBe(false);
  expect(supervisorRepairNeedsImmediateApproval({ ...job, supervisorPlanSha256: undefined })).toBe(
    false,
  );
  expect(supervisorRepairNeedsImmediateApproval({ ...job, status: "approved" })).toBe(false);
});

test("disabled restart actions explain their blocker and recovery without enabling approval", () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "container-agent",
    reason: "Install features",
    createdAt: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Existing release notes were edited; resolve explicitly",
    sourceBatch: { status: "conflict", contributions: [] },
  };
  expect(restartActionDisabledReason(job, "install", false)).toContain(
    "reconcile the release-note history and resubmit",
  );
  expect(restartActionDisabledReason(job, "install", false)).toContain(
    "The requesting agent must repair",
  );
  expect(restartActionDisabledReason(job, "install", false)).toContain(
    "Cancel update if you no longer want it",
  );
  expect(restartActionDisabledReason(job, "install", true)).toContain("Wait for it to finish");
  expect(restartActionDisabledReason(job, "finish", false, false)).toContain(
    "Restore its connection",
  );
  expect(restartActionDisabledReason(job, "finish", false, true)).toBeNull();
  expect(
    restartActionDisabledReason(
      { ...job, sourceBatch: { status: "preparing", contributions: [] } },
      "install",
      false,
    ),
  ).toContain("Wait for preparation");
  expect(
    restartActionDisabledReason(
      { ...job, sourceBatch: { status: "waiting", contributions: [] } },
      "install",
      false,
    ),
  ).toContain("earlier installation");
  const ready = { ...job, sourceBatch: { status: "ready" as const, contributions: [] } };
  expect(restartActionDisabledReason(ready, "install", false)).toContain(
    "No validated installation artifact",
  );
  expect(
    restartActionDisabledReason(
      {
        ...ready,
        update: {
          sourceCommit: "a".repeat(40),
          baseCommit: "b".repeat(40),
          sha256: "c".repeat(64),
          bytes: 100,
        },
      },
      "install",
      false,
    ),
  ).toBeNull();
});

test("restart summaries identify Dev requests and durable Host automatic approval", () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "container-agent",
    reason: "Install checklist recovery.",
    createdAt: new Date(0).toISOString(),
    expiresAt: new Date(60_000).toISOString(),
    status: "pending",
    detail: "Approval required",
  };
  expect(restartRequestSummary(job)).toBe(
    "Requested by a legacy container; your approval is required. Install checklist recovery.",
  );
  expect(restartRequestSummary({ ...job, status: "succeeded" })).not.toContain(
    "approval is required",
  );
  expect(
    restartRequestSummary({
      ...job,
      requestedBy: "host-agent",
      status: "approved",
      automaticApproval: {
        policyActivatedAt: new Date(0).toISOString(),
        requestRevision: "revision",
      },
    }),
  ).toBe("Automatically approved by installation policy. Install checklist recovery.");
});

test("a finished restart's detail leaves out the coordinator's process check", () => {
  const receipt = "Replacement worker 42 is ready; environment identity verified";
  const terminals = "Terminals were kept for the new daemon.";
  expect(restartOwnerDetail({ status: "succeeded", detail: receipt })).toBe("");
  expect(restartOwnerDetail({ status: "succeeded", detail: `${receipt} ${terminals}` })).toBe(
    terminals,
  );
  expect(restartOwnerDetail({ status: "failed", detail: "Host did not answer" })).toBe(
    "Host did not answer",
  );
});

test("helper model observes without approving and refuses stale decisions", async () => {
  let decisions = 0;
  let helper = helperReviewFixture;
  const failureReason = "Decision unconfirmed; refresh before retrying";
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listRestarts: async () => [],
    decide: async () => {
      throw new Error("Unexpected restart");
    },
    listHelpers: async () => [helper],
    decideHelper: async (job, action) => {
      decisions++;
      if (action === "verify-installed") {
        helper = { ...job, stage: "recovered" };
        return helper;
      }
      throw new Error(`${failureReason}\nAdditional diagnostic detail`);
    },
  });
  await model.unlock();
  expect(model.getState().helperJobs).toEqual([helperReviewFixture]);
  expect(decisions).toBe(0);
  await model.decideHelper({ ...helperReviewFixture, planSha256: "b".repeat(64) }, "approve");
  expect(decisions).toBe(0);
  expect(model.getState().helperError).toBe(
    "Helper request changed. Refresh and review the current artifact.",
  );
  await model.decideHelper(helperReviewFixture, "approve");
  expect(decisions).toBe(1);
  expect(model.getState()).toMatchObject({
    busy: false,
    error: null,
    helperError: failureReason,
    helperJobs: [helperReviewFixture],
  });
  await model.refresh();
  expect(model.getState().helperError).toBe(failureReason);
  model.dismissHelperError();
  expect(model.getState().helperError).toBeNull();
  expect(decisions).toBe(1);
  helper = { ...helperReviewFixture, status: "failed", stage: "recovery_required" };
  await model.refresh();
  await model.decideHelper(helper, "verify-installed");
  expect(decisions).toBe(2);
  expect(model.getState().helperJobs[0].stage).toBe("recovered");
  await model.lock();
  expect(model.getState().helperJobs).toEqual([]);
});

test("monitor model observes without approving, rejects stale decisions and clears private state on lock", async () => {
  const { monitorReviewFixture: job } = await import("./preview-monitor-review.fixture");
  let decisions = 0;
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listRestarts: async () => [],
    decide: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw Error("unexpected helper");
    },
    listMonitors: async () => [job],
    decideMonitor: async () => {
      decisions++;
      throw Error("Decision unconfirmed");
    },
  });
  await model.unlock();
  expect(model.getState().monitorJobs).toEqual([job]);
  expect(decisions).toBe(0);
  await model.decideMonitor({ ...job, planSha256: "b".repeat(64) }, "approve");
  expect(decisions).toBe(0);
  await model.decideMonitor(job, "approve");
  expect(decisions).toBe(1);
  expect(model.getState().helperError).toBe("Decision unconfirmed");
  await model.refresh();
  expect(model.getState().helperError).toBe("Decision unconfirmed");
  await model.lock();
  expect(model.getState().monitorJobs).toEqual([]);
});

test("daemon automation shows saved state and retains the prior value on failure", async () => {
  const initial = { revision: null, enabled: false, enabledAfter: null, legacyHostOnly: false };
  let failSave = false;
  let saves = 0;
  let suspendRead = false;
  const readStarted = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper operation");
    },
    listRestarts: async () => [],
    decide: async () => {
      throw new Error("Unexpected restart");
    },
    daemonAutomation: async () => {
      if (suspendRead) {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return initial;
    },
    changeDaemonAutomation: async (_preference, enabled) => {
      saves++;
      if (failSave) throw new Error("Preference could not be saved");
      return {
        revision: "10000000-0000-4000-8000-000000000001",
        enabled,
        enabledAfter: "2026-10-12T00:00:00.000Z",
        legacyHostOnly: false,
      };
    },
  });
  await model.changeDaemonAutomation(true);
  expect(saves).toBe(0);
  model.setPassword("owner-password");
  await model.unlock();
  await model.changeDaemonAutomation(true);
  expect(model.getState()).toMatchObject({
    daemonAutomation: { enabled: true },
    busy: false,
    notice: "Automatic maintenance preference saved.",
  });
  failSave = true;
  await model.changeDaemonAutomation(false);
  expect(model.getState()).toMatchObject({
    daemonAutomation: { enabled: true },
    busy: false,
    daemonAutomationError: "Preference could not be saved",
  });
  await model.refresh();
  expect(model.getState().daemonAutomationError).toBe("Preference could not be saved");
  suspendRead = true;
  const staleRefresh = model.refresh();
  await readStarted.promise;
  failSave = false;
  await model.changeDaemonAutomation(true);
  releaseRead.resolve();
  await staleRefresh;
  expect(model.getState().daemonAutomation?.enabled).toBe(true);
  await model.lock();
  expect(model.getState().daemonAutomation).toBeNull();
  expect(model.getState().daemonAutomationError).toBeNull();
});

test("container repair prepares the current revision without approving and prevents duplicate preparation", async () => {
  const job: RestartJob = {
    id: "dev-request",
    revision: "current",
    target: "container-daemon",
    requestedBy: "container-agent",
    reason: "Repair",
    createdAt: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Conflict",
    sourceBatch: { status: "conflict", contributions: [] },
  };
  let prepared = 0;
  let preparingIds: string[] = [];
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => true,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [job],
    decide: async () => {
      throw new Error("Unexpected approval");
    },
    devRepairStatus: async () => ({ available: true, preparingIds }),
    prepareDevRepair: async (current) => {
      expect(current.revision).toBe("current");
      prepared++;
      preparingIds = [job.id];
    },
  });
  await model.initialize();
  await model.prepareDevRepair({ ...job, revision: "old" });
  expect(prepared).toBe(0);
  expect(model.getState().error).toContain("changed");
  await model.prepareDevRepair(job);
  await model.prepareDevRepair(job);
  expect(prepared).toBe(1);
  expect(model.getState().notice).toContain("no restart is approved");
});

test("enrollment status refresh still runs when restart summary fails", async () => {
  let reads = 0;
  let summaryFails = false;
  const model = enrollmentStatusModel(
    async () => {
      reads++;
      if (summaryFails) throw new Error("Status unavailable");
      return enrollmentStatusFixture;
    },
    async () => {
      if (summaryFails) throw new Error("Restart summary unavailable");
      return null;
    },
  );
  await model.initialize();
  expect(model.getState().enrollmentStatus).toEqual(enrollmentStatusFixture);
  const previousReads = reads;
  summaryFails = true;
  await model.refresh();
  expect(reads).toBe(previousReads + 1);
  expect(model.getState().enrollmentError).toContain("Last known");
});

test("service queue refresh survives summary failure and cancellation retains actionable errors", async () => {
  const job = serviceViewFixture();
  let cancelled = false;
  let fail = true;
  let reads = 0;
  let pauseNextRead = false;
  let resumeRead: (() => void) | undefined;
  const model = enrollmentStatusModel(
    async () => enrollmentStatusFixture,
    async () => {
      throw new Error("Summary unavailable");
    },
    {
      maintenanceServices: async () => {
        reads++;
        if (pauseNextRead)
          await new Promise<void>((resolve) => {
            resumeRead = resolve;
          });
        return {
          installationId: enrollmentStatusFixture.installationId,
          available: true,
          jobs: [{ ...job, status: cancelled ? "rejected" : "approved", cancelable: !cancelled }],
        };
      },
      cancelMaintenanceService: async () => {
        if (fail) throw new Error("Connection lost during cancellation");
        cancelled = true;
        return { ...job, status: "rejected", cancelable: false };
      },
    },
  );
  await model.initialize();
  expect(reads).toBe(1);
  expect(model.getState().serviceQueue?.jobs[0]?.id).toBe(job.id);
  pauseNextRead = true;
  const inFlightRead = model.refreshServiceQueue();
  await model.cancelMaintenanceService(job);
  expect(model.getState().serviceQueueError).toBe(
    "Lost connection to the host. Try again once it reconnects.",
  );
  expect(model.getState().busy).toBe(false);
  pauseNextRead = false;
  expect(resumeRead).toBeDefined();
  resumeRead!();
  await inFlightRead;
  expect(model.getState().serviceQueueError).toContain("Lost connection");
  const readsBeforePoll = reads;
  await model.refresh();
  expect(reads).toBe(readsBeforePoll + 1);
  expect(model.getState().serviceQueueError).toContain("Lost connection");
  fail = false;
  await model.refreshServiceQueue();
  expect(model.getState().serviceQueueError).toBeNull();
  await model.cancelMaintenanceService(job);
  expect(model.getState().serviceQueue?.jobs[0]?.status).toBe("rejected");
  expect(model.getState().notice).toContain("cancelled before dispatch");
  await model.lock();
  expect(model.getState().serviceQueue).toBeNull();
});

function serviceViewFixture(): MaintenanceServiceView {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    revision: "00000000-0000-4000-8000-000000000002",
    target: "maintenance-controller",
    operation: "replacement",
    reason: "Update controller",
    createdAt: "2026-10-15T20:00:00.000Z",
    status: "approved",
    detail: "Waiting",
    cancelable: true,
    dispatchAfter: null,
    generation: null,
    outcome: null,
    observedAt: null,
  };
}

test("service cancellation expiry clears private state and permits unlocking again", async () => {
  const job = serviceViewFixture();
  const model = enrollmentStatusModel(
    async () => enrollmentStatusFixture,
    async () => null,
    {
      maintenanceServices: async () => ({
        installationId: enrollmentStatusFixture.installationId,
        available: true,
        jobs: [job],
      }),
      cancelMaintenanceService: async () => {
        throw new OwnerAccessExpired("Owner session expired");
      },
    },
  );
  await model.initialize();
  await model.cancelMaintenanceService(job);
  expect(model.getState()).toMatchObject({
    unlocked: false,
    busy: false,
    serviceQueue: null,
    serviceQueueError: null,
    serviceQueueRefreshing: false,
  });
  model.setPassword("owner-password");
  await model.unlock();
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().busy).toBe(false);
  expect(model.getState().serviceQueue?.jobs).toEqual([job]);
});

test("recovery bookmark refresh clears failed proof and expires private state on lock", async () => {
  let unavailable = false;
  const recovery = {
    version: 1 as const,
    installationId: enrollmentStatusFixture.installationId,
    checkedAt: new Date().toISOString(),
    status: "verified" as const,
    url: "https://machine.tail123.ts.net:8443",
    validUntil: new Date(Date.now() + 30_000).toISOString(),
  };
  const model = enrollmentStatusModel(
    async () => enrollmentStatusFixture,
    async () => null,
    {
      recoveryAccess: async () => {
        if (unavailable) throw new Error("native refused");
        return recovery;
      },
    },
  );
  await model.initialize();
  expect(model.getState().recoveryAccess).toEqual(recovery);
  unavailable = true;
  await model.refreshRecoveryAccess();
  expect(model.getState().recoveryAccess).toBeNull();
  expect(model.getState().recoveryAccessError).toContain("Unable to verify");
  unavailable = false;
  await model.refreshRecoveryAccess();
  expect(model.getState().recoveryAccess).toEqual(recovery);
  await model.lock();
  expect(model.getState().recoveryAccess).toBeNull();
  expect(model.getState().recoveryAccessRefreshing).toBe(false);
});

test("expired recovery owner access clears bookmark and does not leave controls busy", async () => {
  let expire = false;
  const model = enrollmentStatusModel(
    async () => enrollmentStatusFixture,
    async () => null,
    {
      recoveryAccess: async () => {
        if (expire) throw new OwnerAccessExpired("Owner access expired");
        return null;
      },
    },
  );
  await model.initialize();
  expire = true;
  await model.refreshRecoveryAccess();
  expect(model.getState().unlocked).toBe(false);
  expect(model.getState().recoveryAccess).toBeNull();
  expect(model.getState().recoveryAccessRefreshing).toBe(false);
  expect(model.getState().busy).toBe(false);
});

test("a delegated request reads as handled by its delegate and stays cancellable until dispatch", () => {
  const job: RestartJob = {
    id: "10000000-0000-4000-8000-000000000001",
    revision: "10000000-0000-4000-8000-000000000002",
    target: "host",
    reason: "Routine Host update",
    requester: "Nova integration",
    requestedBy: "host-agent",
    createdAt: new Date(0).toISOString(),
    expiresAt: new Date(1).toISOString(),
    status: "pending",
    detail: "Waiting",
    delegatedTo: "Nova integration",
  };
  expect(restartBannerTitle(job)).toBe("Being handled by Nova integration");
  expect(restartCancellable(job)).toBe(true);
  expect(restartCancellable({ ...job, status: "approved", whenIdle: true })).toBe(true);
  // An owner approve dispatches without a hold, so nothing is left to withdraw.
  expect(restartCancellable({ ...job, status: "approved" })).toBe(false);
  expect(restartCancellable({ ...job, status: "running" })).toBe(false);
  const { delegatedTo: _handled, ...owned } = job;
  expect(restartBannerTitle(owned)).not.toContain("Being handled");
});

test("an overdue delegated request returns to the owner with an explanation", () => {
  const job: RestartJob = {
    id: "10000000-0000-4000-8000-000000000001",
    revision: "10000000-0000-4000-8000-000000000002",
    target: "host",
    reason: "Routine Host update",
    requester: "Nova integration",
    requestedBy: "host-agent",
    createdAt: new Date(0).toISOString(),
    expiresAt: new Date(1).toISOString(),
    status: "pending",
    detail: "Waiting",
    delegationOverdue: "Nova integration",
  };
  expect(delegationOverdueNote(job)).toBe("Waiting longer than expected for Nova integration.");
  expect(restartBannerTitle(job)).not.toContain("Being handled");
  const { delegationOverdue: _late, ...owned } = job;
  expect(delegationOverdueNote(owned)).toBeNull();
});

test("full delegation retains saved authority on errors and rejects stale refreshes", async () => {
  const initial = { available: true, revision: null, enabled: false, activatedAt: null };
  let failSave = false;
  let saves = 0;
  let suspendRead = false;
  const readStarted = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    unlock: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper operation");
    },
    listRestarts: async () => [],
    decide: async () => {
      throw new Error("Unexpected restart");
    },
    maintenanceDelegation: async () => {
      if (suspendRead) {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return initial;
    },
    changeMaintenanceDelegation: async (_preference, enabled) => {
      saves++;
      if (failSave) throw new Error("Preference could not be saved");
      return {
        revision: "a".repeat(64),
        enabled,
        activatedAt: "2026-10-12T00:00:00.000Z",
        available: true,
      };
    },
  });
  await model.changeMaintenanceDelegation(true);
  expect(saves).toBe(0);
  model.setPassword("owner-password");
  await model.unlock();
  await model.changeMaintenanceDelegation(true);
  expect(model.getState()).toMatchObject({
    maintenanceDelegation: { enabled: true },
    busy: false,
    notice: "Maintenance delegation saved. Existing service permissions are retained.",
  });
  failSave = true;
  await model.changeMaintenanceDelegation(false);
  expect(model.getState()).toMatchObject({
    maintenanceDelegation: { enabled: true },
    busy: false,
    daemonAutomationError: "Preference could not be saved",
  });
  await model.refresh();
  expect(model.getState().daemonAutomationError).toBe("Preference could not be saved");
  suspendRead = true;
  const staleRefresh = model.refresh();
  await readStarted.promise;
  failSave = false;
  await model.changeMaintenanceDelegation(true);
  releaseRead.resolve();
  await staleRefresh;
  expect(model.getState().maintenanceDelegation?.enabled).toBe(true);
  await model.lock();
  expect(model.getState().maintenanceDelegation).toBeNull();
  expect(model.getState().daemonAutomationError).toBeNull();
});

test("delegation status failure preserves restart decisions and clears on recovery", async () => {
  const job: RestartJob = {
    id: "request",
    revision: "revision",
    target: "host",
    requestedBy: "host-agent",
    reason: "Update",
    createdAt: "2026-10-28T00:00:00.000Z",
    expiresAt: "9999-12-31T23:59:59.999Z",
    status: "pending",
    detail: "Approval required",
  };
  const delegation = { available: true, revision: null, enabled: false, activatedAt: null };
  let queryError: Error | null = new Error("Delegation file protection changed");
  let decisions = 0;
  let saves = 0;
  const model = new InstallationPanelModel({
    restartSummary: async () => null,
    restoreSession: async () => false,
    lock: async () => {},
    unlock: async () => {},
    passwordFile: null,
    sessionsSupported: false,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    listHelpers: async () => [],
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
    listRestarts: async () => [job],
    decide: async () => {
      decisions++;
    },
    maintenanceDelegation: async () => {
      if (queryError) throw queryError;
      return delegation;
    },
    changeMaintenanceDelegation: async () => {
      saves++;
      return delegation;
    },
  });
  model.setPassword("owner-password");
  await model.unlock();
  expect(model.getState()).toMatchObject({
    unlocked: true,
    jobs: [job],
    pendingJobs: [job],
    maintenanceDelegationError: "Delegation file protection changed",
    error: null,
  });
  await model.decide(job, "cancel");
  expect(decisions).toBe(1);
  queryError = null;
  await model.refresh();
  expect(model.getState()).toMatchObject({
    maintenanceDelegation: delegation,
    maintenanceDelegationError: null,
  });
  queryError = new Error("Delegation file protection changed");
  await model.refresh();
  await model.changeMaintenanceDelegation(true);
  expect(saves).toBe(0);
  expect(model.getState().maintenanceDelegation).toEqual(delegation);
  queryError = new OwnerAccessExpired();
  await model.refresh();
  expect(model.getState()).toMatchObject({
    unlocked: false,
    jobs: [],
    maintenanceDelegation: null,
    maintenanceDelegationError: null,
  });
});

test("the password copy command quotes the coordinator's path", () => {
  expect(passwordCopyCommand("/Users/owner/.local/share/vorteo/owner-password")).toBe(
    "pbcopy < '/Users/owner/.local/share/vorteo/owner-password'",
  );
  expect(passwordCopyCommand("/Users/o'neil/my host/owner-password")).toBe(
    "pbcopy < '/Users/o'\\''neil/my host/owner-password'",
  );
});

test("Dev Force uses the same delayed approval guard as Host", () => {
  const approvedAt = "2026-11-06T00:00:00.000Z";
  const job: RestartJob = {
    id: "dev-force",
    revision: "reviewed",
    target: "container-daemon",
    requestedBy: "container-agent",
    reason: "Activate Dev changes",
    createdAt: approvedAt,
    expiresAt: "9999-12-31T00:00:00.000Z",
    status: "approved",
    approvedAt,
    detail: "Waiting for current work",
  };
  const deadline = Date.parse(approvedAt) + 60_000;
  expect(restartForceDeadline(job)).toBe(deadline);
  expect(restartForceDeadline({ ...job, target: "host" })).toBe(deadline);
  expect(restartForceDeadline({ ...job, status: "pending" })).toBeNull();
  expect(restartForceDeadline({ ...job, engineRestartPlanSha256: "a".repeat(64) })).toBeNull();
  // An update holding for current turns can be ended the same way.
  const update: RestartJob = {
    ...job,
    target: "host",
    whenIdle: true,
    update: {
      sourceCommit: "a".repeat(40),
      baseCommit: "b".repeat(40),
      sha256: "c".repeat(64),
      bytes: 100,
    },
  };
  expect(restartForceDeadline(update)).toBe(deadline);
  // The server acts on it only while the update waits for idle.
  expect(restartForceDeadline({ ...update, whenIdle: false })).toBeNull();
});

// Maintenance progress (#720): one model for the sidebar, phone entry, Settings and composer.
const PROGRESS_NOW = Date.parse("2026-11-28T04:00:00.000Z");
function progressJob(overrides: Partial<RestartJob> & Record<string, unknown> = {}): RestartJob {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    revision: "10000000-0000-4000-8000-000000000002",
    target: "host",
    reason: "Install the reviewed update",
    requestedBy: "host-agent",
    createdAt: "2026-11-28T03:50:00.000Z",
    expiresAt: "2026-11-28T05:50:00.000Z",
    status: "approved",
    detail: "Waiting for current turns",
    approvedAt: "2026-11-28T03:51:00.000Z",
    finishCurrentTurns: true,
    update: {
      sourceCommit: "a".repeat(40),
      baseCommit: "b".repeat(40),
      sha256: "c".repeat(64),
      bytes: 10,
    },
    impact: {
      target: "host",
      checkedAt: "2026-11-28T03:59:50.000Z",
      agents: [
        { id: "agent-visible", title: "private title from coordinator", status: "running" },
        { id: "agent-hidden", title: "another workspace", status: "running" },
      ],
      pendingStarts: 0,
      idleRestartSupported: true,
      error: null,
    },
    ...overrides,
  } as RestartJob;
}
function progressOf(
  input: Partial<Parameters<typeof maintenanceProgress>[0]> = {},
): ReturnType<typeof maintenanceProgress> {
  return maintenanceProgress({
    unlocked: true,
    jobs: [progressJob()],
    serviceJobs: [],
    summary: null,
    lastUpdatedAt: "2026-11-28T03:59:58.000Z",
    now: PROGRESS_NOW,
    visibleThread: (_target, agentId) => (agentId === "agent-visible" ? "Fix room reset" : null),
    ...input,
  });
}

test("a turn hold holds messages, names only threads the owner can open, and marks overdue", () => {
  const [operation] = progressOf().operations;
  expect(operation).toMatchObject({
    target: "host",
    kind: "update",
    phase: "holding-turns",
    holdsMessages: true,
    overdue: false,
    since: { at: "2026-11-28T03:51:00.000Z", from: "approved" },
    // Approval is not the step's start; no step time until the coordinator reports one.
    stepSince: null,
    estimate: null,
  });
  expect(operation!.blockers.map((blocker) => blocker.title)).toEqual(["Fix room reset", null]);
  const overdue = progressOf({
    jobs: [progressJob({ holdDeadlineExceeded: true, requesterNotice: "not-notified" })],
  });
  expect(overdue.operations[0]).toMatchObject({ overdue: true, requesterNotNotified: true });
  // Rebuilt at coordinator startup: start times are unknown, never the startup time.
  const rebuilt = progressOf({ jobs: [progressJob({ progressReconstructed: true })] });
  expect(rebuilt.operations[0]).toMatchObject({ startUnknown: true, since: null, stepSince: null });
  expect(messageHold(overdue, "host")?.id).toBe(progressJob().id);
  expect(messageHold(overdue, "dev")).toBeNull();
});

test("concurrent Host and Dev work stays separate; finished, failed and owner-waiting work is not progress", () => {
  const dev = progressJob({
    id: "10000000-0000-4000-8000-000000000003",
    target: "container-daemon",
    status: "running",
    finishCurrentTurns: false,
  });
  const done = progressJob({ id: "10000000-0000-4000-8000-000000000004", status: "succeeded" });
  const failed = progressJob({ id: "10000000-0000-4000-8000-000000000005", status: "failed" });
  const awaitingOwner = progressJob({
    id: "10000000-0000-4000-8000-000000000006",
    status: "pending",
    approvedAt: undefined,
  });
  const service = { ...serviceViewFixture(), status: "running" as const };
  const progress = progressOf({
    jobs: [dev, progressJob(), done, failed, awaitingOwner],
    serviceJobs: [service],
  });
  expect(progress.operations.map((operation) => [operation.target, operation.phase])).toEqual([
    ["host", "holding-turns"],
    ["dev", "installing"],
    ["system", "running"],
  ]);
  expect(progress.operations[1]!.holdsMessages).toBe(false);
});

test("locked controls report only that maintenance runs, and a silent coordinator goes stale", () => {
  const locked = progressOf({
    unlocked: false,
    summary: { requested: 0, queued: 1, running: 1 },
  });
  expect(locked).toEqual({ operations: [], locked: { running: 1, queued: 1 }, staleSince: null });
  const stale = progressOf({ lastUpdatedAt: "2026-11-28T03:59:00.000Z" });
  expect(stale.staleSince).toBe("2026-11-28T03:59:00.000Z");
  expect(stale.operations).toHaveLength(1);
});

test("estimates come only from measured history of the same target and kind", () => {
  const finished = (index: number, minutes: number, target: RestartJob["target"] = "host") =>
    progressJob({
      id: `20000000-0000-4000-8000-00000000000${index}`,
      target,
      status: "succeeded",
      createdAt: `2026-11-2${index}T00:00:00.000Z`,
      startedAt: `2026-11-2${index}T00:00:00.000Z`,
      finishedAt: `2026-11-2${index}T00:${String(minutes).padStart(2, "0")}:00.000Z`,
    });
  const withSteps = progressJob({
    startedAt: "2026-11-28T03:52:00.000Z",
    stepStartedAt: "2026-11-28T03:55:00.000Z",
  });
  const twoSamples = progressOf({ jobs: [withSteps, finished(1, 4), finished(2, 8)] });
  expect(twoSamples.operations[0]).toMatchObject({
    since: { at: "2026-11-28T03:52:00.000Z", from: "started" },
    stepSince: "2026-11-28T03:55:00.000Z",
    estimate: null,
  });
  const measured = progressOf({
    jobs: [
      withSteps,
      finished(1, 4),
      finished(2, 8),
      finished(3, 6),
      finished(4, 30, "container-daemon"),
    ],
  });
  expect(measured.operations[0]!.estimate).toEqual({
    medianMs: 6 * 60_000,
    minMs: 4 * 60_000,
    maxMs: 8 * 60_000,
    samples: 3,
  });
});

test("an expiry seen outside the panel locks at once, even while an owner action is busy", async () => {
  const job = serviceViewFixture();
  let finishCancel: () => void = () => {};
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    maintenanceServices: async () => ({
      installationId: enrollmentStatusFixture.installationId,
      available: true,
      jobs: [job],
    }),
    cancelMaintenanceService: () =>
      new Promise((resolve) => {
        finishCancel = () => resolve({ ...job, status: "rejected", cancelable: false });
      }),
  });
  await model.initialize();
  expect(model.getState().unlocked).toBe(true);
  const cancel = model.cancelMaintenanceService(job);
  expect(model.getState().busy).toBe(true);
  // lock() would return early here because the panel is busy; expiry does not.
  model.expireSession();
  expect(model.getState().unlocked).toBe(false);
  finishCancel();
  await cancel;
  // The cancel began under the expired session, so its completion cannot restore access.
  expect(model.getState().unlocked).toBe(false);
  expect(model.getState().notice).toBeNull();
  // A new unlock creates a new session and unlocks again.
  model.setPassword("owner-password");
  await model.unlock();
  expect(model.getState().unlocked).toBe(true);
});

test("a session check still in flight when the session expires cannot restore access", async () => {
  let answer: (authenticated: boolean) => void = () => {};
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    restoreSession: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  const starting = model.initialize();
  model.expireSession();
  answer(true);
  await starting;
  expect(model.getState().unlocked).toBe(false);
});

/** A promise the test settles by hand, standing in for a request still on the wire. */
function held<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function expireAndUnlockAgain(model: InstallationPanelModel) {
  model.expireSession();
  expect(model.getState().unlocked).toBe(false);
  model.setPassword("owner-password");
  await model.unlock();
  expect(model.getState().unlocked).toBe(true);
}

test("an old decision's expired answer after a new unlock leaves the new session unlocked", async () => {
  const answer = held<void>();
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    decide: () => answer.promise,
  });
  await model.initialize();
  const decision = model.decide(progressJob({ id: "restart-1" }), "approve");
  expect(model.getState().busy).toBe(true);
  await expireAndUnlockAgain(model);
  answer.reject(new OwnerAccessExpired("old session"));
  await decision;
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().error).toBeNull();
  expect(model.getState().busy).toBe(false);
});

test("an old decision's late success after a new unlock publishes nothing into the new session", async () => {
  const answer = held<void>();
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    decide: () => answer.promise,
  });
  await model.initialize();
  const decision = model.decide(progressJob({ id: "restart-1" }), "approve");
  await expireAndUnlockAgain(model);
  answer.resolve();
  await decision;
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().notice).toBeNull();
});

test("an old refresh's expired answer after a new unlock leaves the new session unlocked", async () => {
  let summary: Promise<null> = Promise.resolve(null);
  const model = enrollmentStatusModel(
    async () => enrollmentStatusFixture,
    () => summary,
  );
  await model.initialize();
  const answer = held<null>();
  summary = answer.promise;
  const refresh = model.refresh();
  await expireAndUnlockAgain(model);
  answer.reject(new OwnerAccessExpired("old session"));
  await refresh;
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().error).toBeNull();
});

test("an old lock that settles after a new unlock does not lock the new session", async () => {
  const locking = held<void>();
  let lockCalls = 0;
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    lock: () => {
      lockCalls++;
      return lockCalls === 1 ? locking.promise : Promise.resolve();
    },
  });
  await model.initialize();
  const lock = model.lock();
  expect(model.getState().busy).toBe(true);
  await expireAndUnlockAgain(model);
  locking.resolve();
  await lock;
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().busy).toBe(false);
  // A lock the owner starts now still locks.
  await model.lock();
  expect(model.getState().unlocked).toBe(false);
});

test("an old dismissal that settles after a new unlock does not publish its data", async () => {
  const answer = held<{ dismissals: { queue: string; id: string; dismissedAt: string }[] }>();
  const current = { dismissals: [] };
  const model = enrollmentStatusModel(async () => enrollmentStatusFixture, undefined, {
    listHealthDismissals: async () => current,
    dismissHealthFailure: () => answer.promise,
  });
  await model.initialize();
  expect(model.getState().healthDismissals).toEqual(current);
  const dismiss = model.dismissHealthFailure("restart", "restart-1");
  await expireAndUnlockAgain(model);
  answer.resolve({
    dismissals: [{ queue: "restart", id: "restart-1", dismissedAt: "2026-11-29T10:00:00.000Z" }],
  });
  await dismiss;
  expect(model.getState().healthDismissals).toEqual(current);
});

test("deferred boot refresh skips heavy admin queries until Maintenance opens or a summary notice appears", async () => {
  const calls: string[] = [];
  let requestedRestarts = 0;
  let bootHasAttention = false;
  let bootLiveDev: LiveDevStatus | null = null;
  const model = new InstallationPanelModel(
    {
      restartSummary: async () => {
        calls.push("restartSummary");
        return { requested: requestedRestarts, queued: 0, running: 0 };
      },
      bootStatus: async () => {
        calls.push("bootStatus");
        return { hasAttention: bootHasAttention, liveDev: bootLiveDev };
      },
      restoreSession: async () => true,
      lock: async () => {},
      unlock: async () => {},
      passwordFile: null,
      sessionsSupported: true,
      enrollmentStatus: async () => {
        calls.push("enrollmentStatus");
        return enrollmentStatusFixture;
      },
      recoveryAccess: async () => {
        calls.push("recoveryAccess");
        return null;
      },
      maintenanceServices: async () => {
        calls.push("maintenanceServices");
        return {
          installationId: "00000000-0000-4000-8000-000000000001",
          available: true,
          jobs: [],
        };
      },
      listRestarts: async () => {
        calls.push("listRestarts");
        return [];
      },
      profileSharingStatus: async () => {
        calls.push("profileSharingStatus");
        return null;
      },
      resolveProfileConflict: async () => {},
      listHelpers: async () => {
        calls.push("listHelpers");
        return [];
      },
      listMonitors: async () => {
        calls.push("listMonitors");
        return [];
      },
      listBrokers: async () => {
        calls.push("listBrokers");
        return [];
      },
      listBrokerDeployments: async () => {
        calls.push("listBrokerDeployments");
        return [];
      },
      daemonAutomation: async () => {
        calls.push("daemonAutomation");
        return null;
      },
      maintenanceDelegation: async () => {
        calls.push("maintenanceDelegation");
        return null;
      },
      devRepairStatus: async () => {
        calls.push("devRepairStatus");
        return { available: false, preparingIds: [] };
      },
      maintenanceStatus: async () => {
        calls.push("maintenanceStatus");
        return null;
      },
      sessionHost: async () => {
        calls.push("sessionHost");
        return null;
      },
      listInstructionRequests: async () => {
        calls.push("listInstructionRequests");
        return null;
      },
      liveDev: async () => {
        calls.push("liveDev");
        return bootLiveDev;
      },
      customDomain: async () => {
        calls.push("customDomain");
        return null;
      },
      listHealthDismissals: async () => {
        calls.push("listHealthDismissals");
        return null;
      },
      decide: async () => {
        throw new Error("Unexpected decision");
      },
      decideHelper: async () => {
        throw new Error("Unexpected helper decision");
      },
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );

  // Boot initialize runs only lightweight status checks when Maintenance is closed and summary is quiet.
  await model.initialize();
  expect(calls).toEqual(["restartSummary", "enrollmentStatus", "bootStatus"]);
  expect(model.getState().unlocked).toBe(true);
  expect(model.getState().enrollmentStatus).toEqual(enrollmentStatusFixture);

  // Background poll stays lightweight while Maintenance remains closed, and still updates Lab liveDev status.
  calls.length = 0;
  bootLiveDev = {
    available: true,
    reason: null,
    mode: "live",
    revision: "rev-1",
    changedAt: "2026-12-15T10:00:00.000Z",
    server: { state: "ready", detail: null },
    checkout: null,
  };
  await model.pollRefresh();
  expect(calls).toEqual(["restartSummary", "enrollmentStatus", "bootStatus"]);
  expect(model.getState().liveDev).toEqual(bootLiveDev);

  // Opening Maintenance retains admin queries and loads all detailed admin panels.
  calls.length = 0;
  const release = model.retainAdminQueries();
  await expect.poll(() => calls).toContain("listRestarts");
  expect(calls).toContain("profileSharingStatus");
  expect(calls).toContain("listHelpers");
  expect(calls).toContain("listMonitors");
  expect(calls).toContain("listBrokers");
  expect(calls).toContain("listBrokerDeployments");
  expect(calls).toContain("daemonAutomation");
  expect(calls).toContain("maintenanceDelegation");
  expect(calls).toContain("devRepairStatus");
  expect(calls).toContain("maintenanceStatus");
  expect(calls).toContain("sessionHost");
  expect(calls).toContain("listInstructionRequests");
  expect(calls).toContain("liveDev");
  expect(calls).toContain("customDomain");
  expect(calls).toContain("listHealthDismissals");
  release();

  // Even when Maintenance is closed again, an active notice in restartSummary escalates to load banners.
  calls.length = 0;
  requestedRestarts = 1;
  await model.pollRefresh();
  expect(calls).toContain("restartSummary");
  expect(calls).toContain("listRestarts");

  // Quiet summary + bootStatus.hasAttention true (e.g., failed restart or pending instruction) also escalates.
  calls.length = 0;
  requestedRestarts = 0;
  bootHasAttention = true;
  await model.pollRefresh();
  expect(calls).toContain("bootStatus");
  expect(calls).toContain("listRestarts");
  expect(calls).toContain("listInstructionRequests");
});

function deferredPanelClient(
  calls: string[],
  bootStatus: () => Promise<{ hasAttention: boolean; liveDev: LiveDevStatus | null }>,
) {
  const record =
    <T>(name: string, value: T) =>
    async () => {
      calls.push(name);
      return value;
    };
  return {
    restartSummary: record("restartSummary", { requested: 0, queued: 0, running: 0 }),
    bootStatus: async () => {
      calls.push("bootStatus");
      return bootStatus();
    },
    restoreSession: async () => true,
    lock: async () => {},
    unlock: async () => {},
    passwordFile: null,
    sessionsSupported: true,
    enrollmentStatus: record("enrollmentStatus", enrollmentStatusFixture),
    recoveryAccess: record("recoveryAccess", null),
    maintenanceServices: record("maintenanceServices", {
      installationId: "00000000-0000-4000-8000-000000000001",
      available: true,
      jobs: [],
    }),
    listRestarts: record("listRestarts", []),
    profileSharingStatus: record("profileSharingStatus", null),
    resolveProfileConflict: async () => {},
    listHelpers: record("listHelpers", []),
    listMonitors: record("listMonitors", []),
    listBrokers: record("listBrokers", []),
    listBrokerDeployments: record("listBrokerDeployments", []),
    daemonAutomation: record("daemonAutomation", null),
    maintenanceDelegation: record("maintenanceDelegation", null),
    devRepairStatus: record("devRepairStatus", { available: false, preparingIds: [] }),
    maintenanceStatus: record("maintenanceStatus", null),
    sessionHost: record("sessionHost", null),
    listInstructionRequests: record("listInstructionRequests", null),
    liveDev: record("liveDev", null),
    customDomain: record("customDomain", null),
    listHealthDismissals: record("listHealthDismissals", null),
    decide: async () => {
      throw new Error("Unexpected decision");
    },
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
  };
}

test("opening Maintenance during a light check loads the admin details once", async () => {
  const calls: string[] = [];
  let releaseBootStatus: (() => void) | undefined;
  const model = new InstallationPanelModel(
    deferredPanelClient(
      calls,
      () =>
        new Promise((resolve) => {
          releaseBootStatus = () => resolve({ hasAttention: false, liveDev: null });
        }),
    ),
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  const initializing = model.initialize();
  await expect.poll(() => releaseBootStatus).toBeDefined();
  const release = model.retainAdminQueries();
  releaseBootStatus?.();
  await initializing;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.poll(() => model.getState().busy).toBe(false);
  expect(calls.filter((call) => call === "listRestarts")).toHaveLength(1);
  release();
});

test("reopening Maintenance after light-only checks reloads the admin details once", async () => {
  const calls: string[] = [];
  const model = new InstallationPanelModel(
    deferredPanelClient(calls, async () => ({ hasAttention: false, liveDev: null })),
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await model.initialize();
  const first = model.retainAdminQueries();
  await expect.poll(() => calls.filter((call) => call === "listRestarts")).toHaveLength(1);
  first();
  await model.pollRefresh();
  expect(calls.filter((call) => call === "listRestarts")).toHaveLength(1);
  const second = model.retainAdminQueries();
  await expect.poll(() => calls.filter((call) => call === "listRestarts")).toHaveLength(2);
  second();
});

test("a poll answered after Lock and unlock leaves the new session's full refresh to run", async () => {
  const calls: string[] = [];
  let bootStatus: () => Promise<{
    hasAttention: boolean;
    liveDev: LiveDevStatus | null;
  }> = async () => ({ hasAttention: false, liveDev: null });
  const model = new InstallationPanelModel(
    deferredPanelClient(calls, () => bootStatus()),
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await model.initialize();
  let answerOldPoll: ((value: { hasAttention: boolean; liveDev: null }) => void) | undefined;
  bootStatus = () =>
    new Promise((resolve) => {
      answerOldPoll = resolve;
    });
  const oldPoll = model.pollRefresh();
  await expect.poll(() => answerOldPoll).toBeDefined();
  await model.lock();
  await model.unlock();
  bootStatus = async () => ({ hasAttention: false, liveDev: null });
  // The previous session's poll answers last and asks for the admin details.
  answerOldPoll?.({ hasAttention: true, liveDev: null });
  await oldPoll;
  await expect.poll(() => model.getState().lastUpdatedAt).not.toBeNull();
  expect(model.getState().unlocked).toBe(true);
});

test("deferred cold start surfaces failed restarts, pending instructions, active liveDev, and legacy 404 fallback with Maintenance closed", async () => {
  const baseDeferredClient = () => ({
    restartSummary: async () => ({ requested: 0, queued: 0, running: 0 }),
    restoreSession: async () => true,
    lock: async () => {},
    unlock: async () => {},
    passwordFile: null,
    sessionsSupported: true,
    profileSharingStatus: async () => null,
    resolveProfileConflict: async () => {},
    listRestarts: async () => [] as RestartJob[],
    listHelpers: async () => [],
    decide: async () => {
      throw new Error("Unexpected decision");
    },
    decideHelper: async () => {
      throw new Error("Unexpected helper decision");
    },
  });
  const failedJob: RestartJob = {
    id: "00000000-0000-4000-8000-000000000099",
    target: "host",
    reason: "Host restart failed",
    status: "failed",
    revision: "00000000-0000-4000-8000-000000000097",
    requestedBy: "owner",
    createdAt: "2026-12-15T10:00:00.000Z",
    expiresAt: "2026-12-15T11:00:00.000Z",
    detail: "Service failed to come up",
  };
  const sha = "a".repeat(64);
  const instructionOverview: InstructionRequestQuery = {
    revision: 3,
    appendSystemPrompt: null,
    requests: [
      {
        id: "00000000-0000-4000-8000-000000000098",
        status: "pending",
        environment: "host",
        requester: "Host Builder",
        reason: "Add workspace rule",
        baseRevision: 3,
        baseSha256: sha,
        appendSystemPrompt: "Rule",
        proposedSha256: sha,
        createdAt: "2026-12-15T10:00:00.000Z",
        decidedAt: null,
        appliedRevision: null,
        detail: null,
        stale: false,
      },
    ],
  };
  const liveDevReady: LiveDevStatus = {
    available: true,
    reason: null,
    mode: "live",
    revision: "rev-4",
    changedAt: "2026-12-15T10:00:00.000Z",
    server: { state: "ready", detail: null },
    checkout: null,
  };

  // 1. Cold start with ONLY a failed restart (restartSummary all zero) escalates via bootStatus.hasAttention.
  const failedModel = new InstallationPanelModel(
    {
      ...baseDeferredClient(),
      bootStatus: async () => ({ hasAttention: true, liveDev: null }),
      listRestarts: async () => [failedJob],
      listInstructionRequests: async () => ({
        revision: 1,
        appendSystemPrompt: null,
        requests: [],
      }),
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await failedModel.initialize();
  expect(failedModel.getState().jobs).toEqual([failedJob]);

  // 2. Cold start with ONLY a pending instruction request escalates via bootStatus.hasAttention.
  const instructionModel = new InstallationPanelModel(
    {
      ...baseDeferredClient(),
      bootStatus: async () => ({ hasAttention: true, liveDev: null }),
      listInstructionRequests: async () => instructionOverview,
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await instructionModel.initialize();
  expect(instructionModel.getState().instructionRequests).toEqual(instructionOverview);

  // 3. Cold start with active Lab liveDev publishes liveDev without running heavy admin queries.
  const liveDevCalls: string[] = [];
  const liveDevModel = new InstallationPanelModel(
    {
      ...baseDeferredClient(),
      bootStatus: async () => ({ hasAttention: false, liveDev: liveDevReady }),
      listRestarts: async () => {
        liveDevCalls.push("listRestarts");
        return [];
      },
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await liveDevModel.initialize();
  expect(liveDevModel.getState().liveDev).toEqual(liveDevReady);
  expect(liveDevCalls).toEqual([]);

  // 4. Older coordinator without boot-status/query (returns null) falls back to full admin refresh.
  const legacyModel = new InstallationPanelModel(
    {
      ...baseDeferredClient(),
      bootStatus: async () => null,
      listRestarts: async () => [failedJob],
      liveDev: async () => liveDevReady,
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await legacyModel.initialize();
  expect(legacyModel.getState().jobs).toEqual([failedJob]);
  expect(legacyModel.getState().liveDev).toEqual(liveDevReady);

  // 5. Terminal transition: running restart finishes as succeeded while Maintenance is closed -> clears once, then stays quiet.
  let transitionStatus: RestartJob["status"] = "running";
  let transitionHasAttention = true;
  let transitionListCalls = 0;
  const transitionModel = new InstallationPanelModel(
    {
      ...baseDeferredClient(),
      restartSummary: async () => ({
        requested: 0,
        queued: 0,
        running: transitionStatus === "running" ? 1 : 0,
      }),
      bootStatus: async () => ({ hasAttention: transitionHasAttention, liveDev: null }),
      listRestarts: async () => {
        transitionListCalls += 1;
        return [{ ...failedJob, status: transitionStatus }];
      },
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );
  await transitionModel.initialize();
  expect(transitionListCalls).toBe(1);
  expect(transitionModel.getState().jobs[0]?.status).toBe("running");

  transitionStatus = "succeeded";
  transitionHasAttention = false;
  await transitionModel.pollRefresh();
  expect(transitionListCalls).toBe(2);
  expect(transitionModel.getState().jobs[0]?.status).toBe("succeeded");

  // Once cleared, subsequent background polls stay lightweight.
  await transitionModel.pollRefresh();
  expect(transitionListCalls).toBe(2);
});

test("deferred boot status retains prior Lab liveDev on read error and skips full polling for resolved session-host install failures", async () => {
  const failedLiveDev: LiveDevStatus = {
    available: true,
    reason: null,
    mode: "live",
    revision: "rev-fail",
    changedAt: "2026-12-15T10:00:00.000Z",
    server: { state: "failed", detail: "Metro exited" },
    checkout: null,
  };
  let bootAnswer: {
    hasAttention: boolean;
    liveDev?: LiveDevStatus | null;
    liveDevError?: string | null;
  } = { hasAttention: false, liveDev: failedLiveDev };
  let fullAdminCalls = 0;

  const sessionHostOverview = {
    jobs: [
      {
        id: "00000000-0000-4000-8000-000000000101",
        target: "session-host" as const,
        operation: "session-host-install" as const,
        status: "failed" as const,
        stage: "failed" as const,
        revision: "00000000-0000-4000-8000-000000000102",
        reason: "Install session host",
        requestedBy: "owner" as const,
        createdAt: "2026-12-15T10:00:00.000Z",
        detail: "Timed out waiting for launchd",
        planSha256: "b".repeat(64),
        plan: {
          version: 1 as const,
          operation: "session-host-install" as const,
          installationId: "00000000-0000-4000-8000-000000000001",
          label: "local.vorteo.test.session-host",
          serviceDomain: "gui/501",
          plistPath: "/Library/LaunchAgents/local.vorteo.test.session-host.plist",
          plistSha256: "c".repeat(64),
          node: "/usr/local/bin/node",
          entrypoint: "/opt/vorteo/session-host.js",
          paseoHome: "/opt/vorteo/home",
          logPath: "/opt/vorteo/logs/session-host.log",
          workingDirectory: "/opt/vorteo",
          environment: { HOME: "/opt/vorteo/home", PATH: "/usr/bin:/bin" },
        },
      },
    ],
    status: {
      supported: true,
      installed: true,
      detail: {
        label: "local.vorteo.test.session-host",
        observedAt: "2026-12-15T10:05:00.000Z",
        plist: "matching" as const,
        loaded: true,
        pid: 9001,
        lastExitStatus: 0,
        runs: 1,
        settingEnabled: false,
        host: { pid: 9001, sessions: 0 },
      },
    },
  };

  const model = new InstallationPanelModel(
    {
      restartSummary: async () => ({ requested: 0, queued: 0, running: 0 }),
      bootStatus: async () => bootAnswer,
      restoreSession: async () => true,
      lock: async () => {},
      unlock: async () => {},
      passwordFile: null,
      sessionsSupported: true,
      profileSharingStatus: async () => null,
      resolveProfileConflict: async () => {},
      listRestarts: async () => {
        fullAdminCalls += 1;
        return [];
      },
      listHelpers: async () => [],
      sessionHost: async () => sessionHostOverview,
      liveDev: async () => failedLiveDev,
      decide: async () => {
        throw new Error("Unexpected decision");
      },
      decideHelper: async () => {
        throw new Error("Unexpected helper decision");
      },
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );

  // 1. Cold start records the failed Lab status.
  await model.initialize();
  expect(model.getState().liveDev).toEqual(failedLiveDev);
  expect(model.getState().liveDevError).toBeNull();
  expect(fullAdminCalls).toBe(0);

  // 2. A failed liveDev read on the next poll retains the prior Lab status and records liveDevError.
  bootAnswer = { hasAttention: false, liveDevError: "Live development status is unavailable" };
  await model.pollRefresh();
  expect(model.getState().liveDev).toEqual(failedLiveDev);
  expect(model.getState().liveDevError).toBe("Live development status is unavailable");
  expect(fullAdminCalls).toBe(0);

  // 3. Authoritative liveDev: null clears both liveDev and liveDevError.
  bootAnswer = { hasAttention: false, liveDev: null };
  await model.pollRefresh();
  expect(model.getState().liveDev).toBeNull();
  expect(model.getState().liveDevError).toBeNull();

  // 4. Opening Maintenance loads the already-resolved failed session-host install; closing it must
  //    not keep full admin polling active on subsequent background polls.
  const release = model.retainAdminQueries();
  await expect.poll(() => fullAdminCalls).toBe(1);
  expect(model.getState().sessionHost).toEqual(sessionHostOverview);
  release();

  await model.pollRefresh();
  expect(fullAdminCalls).toBe(1);
});

test("a late restoreSession answer does not lock out a newer manual unlock", async () => {
  let resolveRestore!: (value: boolean) => void;
  const restorePromise = new Promise<boolean>((resolve) => {
    resolveRestore = resolve;
  });
  const model = new InstallationPanelModel(
    {
      restartSummary: async () => ({ requested: 0, queued: 0, running: 0 }),
      bootStatus: async () => ({ hasAttention: false, liveDev: null }),
      restoreSession: () => restorePromise,
      lock: async () => {},
      unlock: async () => {},
      passwordFile: null,
      sessionsSupported: true,
      profileSharingStatus: async () => null,
      resolveProfileConflict: async () => {},
      listRestarts: async () => [],
      listHelpers: async () => [],
      decide: async () => {
        throw new Error("Unexpected decision");
      },
      decideHelper: async () => {
        throw new Error("Unexpected helper decision");
      },
    },
    { connectionsRegistered: true, deferAdminQueries: true },
  );

  const init = model.initialize();
  model.expireSession();
  model.setPassword("owner-secret");
  await model.unlock();
  expect(model.getState().unlocked).toBe(true);

  resolveRestore(false);
  await init;
  expect(model.getState().unlocked).toBe(true);
});

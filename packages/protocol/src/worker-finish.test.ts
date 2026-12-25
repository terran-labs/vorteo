import { describe, expect, it } from "vitest";
import { hasActiveUsageLimitHold } from "./usage-limit.js";
import { starterUnableToAct, workerHold, workerHoldOf } from "./worker-finish.js";

describe("hasActiveUsageLimitHold", () => {
  it("returns true only for active usage-limit holds or team quota pauses", () => {
    expect(
      hasActiveUsageLimitHold({
        usageLimitHold: { releasedAt: undefined, optOut: undefined, gaveUp: undefined },
      }),
    ).toBe(true);
    expect(hasActiveUsageLimitHold({ quotaPausedAt: "2026-12-15T10:00:00.000Z" })).toBe(true);
    expect(
      hasActiveUsageLimitHold({
        usageLimitHold: { releasedAt: "2026-12-15T10:05:00.000Z" },
      }),
    ).toBe(false);
    expect(hasActiveUsageLimitHold({ usageLimitHold: { optOut: true } })).toBe(false);
    expect(hasActiveUsageLimitHold({ usageLimitHold: { gaveUp: true } })).toBe(false);
    // Opt-out / gave-up on an unreleased hold stays authoritative even when team quotaPausedAt is still set.
    expect(
      hasActiveUsageLimitHold({
        usageLimitHold: { optOut: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      hasActiveUsageLimitHold({
        usageLimitHold: { gaveUp: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe(false);
    // Once a prior hold is released, an active team quotaPausedAt still counts.
    expect(
      hasActiveUsageLimitHold({
        usageLimitHold: { releasedAt: "2026-12-15T10:05:00.000Z", optOut: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe(true);
    expect(hasActiveUsageLimitHold({})).toBe(false);
  });
});

describe("workerHold", () => {
  it("treats active usage-limit holds with error status or lastError as waiting rather than failed", () => {
    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        usageLimitHold: {},
      }),
    ).toBe("waiting");

    expect(
      workerHold({
        status: "closed",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe("waiting");
  });

  it("keeps opted-out, given-up, released, and non-quota errors as failed", () => {
    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        usageLimitHold: { optOut: true },
      }),
    ).toBe("failed");

    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        usageLimitHold: { gaveUp: true },
      }),
    ).toBe("failed");

    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        usageLimitHold: { optOut: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe("failed");

    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "You've hit your usage limit",
        pendingPermissionCount: 0,
        usageLimitHold: { gaveUp: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBe("failed");

    expect(
      workerHold({
        status: "error",
        turnOpen: false,
        lastError: "Process exited with code 1",
        pendingPermissionCount: 0,
      }),
    ).toBe("failed");
  });

  it("does not treat opted-out or given-up holds as recorded waits on cleanly stopped workers", () => {
    expect(
      workerHold({
        status: "idle",
        turnOpen: false,
        pendingPermissionCount: 0,
        usageLimitHold: { optOut: true },
      }),
    ).toBeNull();

    expect(
      workerHold({
        status: "idle",
        turnOpen: false,
        pendingPermissionCount: 0,
        usageLimitHold: { gaveUp: true },
        quotaPausedAt: "2026-12-15T10:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("keeps a worker with a postponed question without asking for the owner", () => {
    const facts = {
      status: "idle" as const,
      turnOpen: false,
      pendingPermissionCount: 0,
      questions: [{ status: "open" as const, postponedAt: "2026-12-24T10:00:00.000Z" }],
    };
    // Not finished either: clearing it would drop a question the owner means to answer.
    expect(workerHold(facts)).toBe("waiting");
    expect(workerHold({ ...facts, questions: [...facts.questions, { status: "open" }] })).toBe(
      "needs_you",
    );
  });

  it("keeps needs_you and active turns ahead of usage-limit holds", () => {
    expect(
      workerHoldOf({
        status: "error",
        turnOpen: false,
        lastError: "Limit reached",
        pendingPermissionCount: 1,
        openQuestionCount: 0,
        recordedWait: true,
        usageLimitHeld: true,
      }),
    ).toBe("needs_you");

    expect(
      workerHoldOf({
        status: "running",
        turnOpen: true,
        lastError: "Limit reached",
        pendingPermissionCount: 0,
        openQuestionCount: 0,
        recordedWait: true,
        usageLimitHeld: true,
      }),
    ).toBe("working");
  });
});

describe("starterUnableToAct", () => {
  it("names the most decisive reason a starter cannot act on a sub-thread's result", () => {
    const cases: [
      Parameters<typeof starterUnableToAct>[0],
      ReturnType<typeof starterUnableToAct>,
    ][] = [
      // Not at hand (another Host, a list still loading) is not the same as gone.
      [null, null],
      [undefined, null],
      ["no_record", "gone"],
      [{ status: "idle" }, null],
      [{ status: "running", importHold: { liftedAt: "2026-12-24T10:00:00.000Z" } }, null],
      [{ status: "error", archivedAt: "2026-12-24T10:00:00.000Z" }, "archived"],
      [{ status: "idle", importHold: {}, usageLimitHold: {} }, "held"],
      [{ status: "error", lastError: "Limit reached", usageLimitHold: {} }, "out_of_usage"],
      [{ status: "idle", quotaPausedAt: "2026-12-24T10:00:00.000Z" }, "out_of_usage"],
      [{ status: "closed", providerUnavailable: true }, "provider_unavailable"],
      [{ status: "error", usageLimitHold: { gaveUp: true } }, "failed"],
      [{ status: "idle", lastError: "Provider exited" }, "failed"],
    ];
    for (const [starter, expected] of cases) {
      expect(starterUnableToAct(starter)).toBe(expected);
    }
  });
});

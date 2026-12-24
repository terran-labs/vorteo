import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentProfile, ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import type { AdmittedProfileConfig } from "../../execution-installation/profiles/admission.js";
import { inventorySkills } from "../../orchestration-skills/internal/inventory.js";
import {
  captureSkillPolicy,
  sessionSkillSnapshot,
} from "../../orchestration-skills/internal/policy.js";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import {
  applyEvaluatedProfileUpdateToConfig,
  describeThreadProfileUpdateNotice,
  detectProfileDrift,
  diffSkillSnapshots,
  evaluateThreadProfileUpdate,
  replaceLeadingProfileInstructions,
  resolveSavedProfileForUpdate,
  threadMatchesProfileId,
} from "./apply.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function writeClaudeSkill(home: string, name: string, body = "v1"): Promise<string> {
  const dir = path.join(home, ".claude/skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`,
  );
  const inv = await inventorySkills({ home, provider: "claude" });
  return inv.skills.find((s) => s.name === name)!.identity;
}

describe("applying a saved profile's changes to its threads", () => {
  it("replaces leading profile instructions while preserving thread custom prompt and worker supervision text", () => {
    const initial =
      "Check timber tolerances first.\n\nFocus on Oak St Kitchen.\n\nYou supervise local workers.";
    expect(
      replaceLeadingProfileInstructions(
        initial,
        "Check timber tolerances first.",
        "Verify cabinet specs and timber tolerances.",
      ),
    ).toBe(
      "Verify cabinet specs and timber tolerances.\n\nFocus on Oak St Kitchen.\n\nYou supervise local workers.",
    );
    // Clearing profile instructions keeps trailing thread prompt intact.
    expect(replaceLeadingProfileInstructions(initial, "Check timber tolerances first.", "")).toBe(
      "Focus on Oak St Kitchen.\n\nYou supervise local workers.",
    );
    // Adding profile instructions when previously empty prepends cleanly.
    expect(
      replaceLeadingProfileInstructions("Focus on Oak St Kitchen.", undefined, "Verify permits."),
    ).toBe("Verify permits.\n\nFocus on Oak St Kitchen.");
  });

  it("treats instructions and skill policy changes as updatable while keeping nodeAccess explicit recreate only", () => {
    const frozen: AgentProfile = {
      id: "shared-profile/claude/site-lead",
      name: "Site Lead",
      provider: "claude",
      instructions: "Old site checklist.",
      skillPolicy: { mode: "inherit", include: [], exclude: [] },
    };
    const sameDefaultNodeAccess: AgentProfile = {
      ...frozen,
      nodeAccess: { mode: "selected", includeMainHost: true },
    };
    expect(detectProfileDrift(frozen, sameDefaultNodeAccess)).toEqual({
      instructionsChanged: false,
      skillPolicyChanged: false,
      helperCapsChanged: false,
      quotaReserveChanged: false,
      effortAndPermissionsChanged: false,
      nodeAccessRequiresRecreate: false,
    });

    const edited: AgentProfile = {
      ...frozen,
      instructions: "Updated site checklist.",
      skillPolicy: { mode: "none" },
      nodeAccess: { mode: "none" },
    };
    expect(detectProfileDrift(frozen, edited)).toEqual({
      instructionsChanged: true,
      skillPolicyChanged: true,
      helperCapsChanged: false,
      quotaReserveChanged: false,
      effortAndPermissionsChanged: false,
      nodeAccessRequiresRecreate: true,
    });
  });

  it("evaluates and applies unified instruction + skill removal updates without mutating nodeAccess", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "profile-update-"));
    tempDirs.push(home);
    await mkdir(path.join(home, ".git"));

    const framingId = await writeClaudeSkill(home, "framing-guide", "v1");
    const groutId = await writeClaudeSkill(home, "tile-grout", "v1");

    const frozenProfile: AgentProfile = {
      id: "shared-profile/claude/site-lead",
      name: "Site Lead",
      provider: "claude",
      instructions: "Measure twice.",
      skillPolicy: { mode: "selected", skills: [framingId, groutId] },
      nodeAccess: { mode: "selected", includeMainHost: true },
    };
    const config: AgentSessionConfig = {
      provider: "claude",
      cwd: home,
      systemPrompt: "Measure twice.\n\nOak St Kitchen Remodel notes.",
      profileLaunch: { profile: structuredClone(frozenProfile) },
    };
    await captureSkillPolicy(config, "claude", { home });
    expect(
      sessionSkillSnapshot(config)
        ?.skills.map((s) => s.name)
        .sort(),
    ).toEqual(["framing-guide", "tile-grout"]);

    // Owner edits instructions, turns off tile-grout skill, and switches profile nodeAccess to Chat-only.
    const savedProfile: AgentProfile = {
      ...frozenProfile,
      instructions: "Measure twice and log cabinet dimensions.",
      skillPolicy: { mode: "selected", skills: [framingId] },
      nodeAccess: { mode: "none" },
    };

    // Dry-run evaluation never mutates config and reports exact diff + nodeAccess recreate notice.
    const beforeSnapshot = structuredClone(config);
    const evaluated = await evaluateThreadProfileUpdate({
      agentId: "agent-1",
      config,
      savedProfile,
      home,
    });
    expect(config).toEqual(beforeSnapshot);
    expect(evaluated.hasChanges).toBe(true);
    expect(evaluated.item).toMatchObject({
      agentId: "agent-1",
      profileId: "shared-profile/claude/site-lead",
      outcome: "would-update",
      instructionsChanged: true,
      skillsChanged: true,
      nodeAccessRequiresRecreate: true,
    });
    expect(evaluated.item.skillChanges).toEqual([
      expect.objectContaining({ change: "removed", name: "tile-grout" }),
    ]);

    // Applying updates instructions + skill snapshot while keeping existing nodeAccess/toolAccess untouched.
    applyEvaluatedProfileUpdateToConfig(config, evaluated);
    expect(config.systemPrompt).toBe(
      "Measure twice and log cabinet dimensions.\n\nOak St Kitchen Remodel notes.",
    );
    expect(config.profileLaunch?.profile.instructions).toBe(
      "Measure twice and log cabinet dimensions.",
    );
    expect(sessionSkillSnapshot(config)?.skills.map((s) => s.name)).toEqual(["framing-guide"]);
    // Node access NEVER mutates on an existing thread!
    expect(config.toolAccess).toBeUndefined();
    expect(config.profileLaunch?.profile.nodeAccess).toEqual({
      mode: "selected",
      includeMainHost: true,
    });

    const notice = describeThreadProfileUpdateNotice({ ...evaluated.item, outcome: "updated" });
    expect(notice).toContain("custom instructions");
    expect(notice).toContain("tile-grout removed");
    expect(notice).toContain("Node access changes require starting a new thread");
  });

  it("skips skills cleanly on chat-only threads while still updating instructions", async () => {
    const frozen: AgentProfile = {
      id: "shared-profile/claude/quick-chat",
      name: "Quick Chat",
      provider: "claude",
      instructions: "Be concise.",
      nodeAccess: { mode: "none" },
    };
    const config: AgentSessionConfig = {
      provider: "claude",
      cwd: "/tmp",
      toolAccess: "none",
      systemPrompt: "Be concise.",
      profileLaunch: { profile: structuredClone(frozen) },
    };
    const saved: AgentProfile = {
      ...frozen,
      instructions: "Be concise and use bullet points.",
      skillPolicy: { mode: "none" },
    };

    const evaluated = await evaluateThreadProfileUpdate({
      agentId: "chat-1",
      config,
      savedProfile: saved,
    });
    expect(evaluated.item.instructionsChanged).toBe(true);
    expect(evaluated.item.skillsChanged).toBe(false);
    expect(evaluated.item.nodeAccessRequiresRecreate).toBe(false);
  });

  it("matches threads launched under earlier profile aliases via profileLibrary", () => {
    const profile: AgentProfile = {
      id: "shared-profile/claude/site-lead",
      name: "Site Lead",
      provider: "claude",
      instructions: "Updated rules.",
    };
    const library: ProfileLibrary = {
      version: 2,
      defaultProfileId: profile.id,
      aliases: { "legacy-site-lead": profile.id },
      profiles: [profile],
    };
    const settings = {
      mcp: { injectIntoAgents: false },
      providers: {},
      profileLibrary: library,
    } as AdmittedProfileConfig;
    const config: AgentSessionConfig = {
      provider: "claude",
      cwd: "/work",
      profileLaunch: {
        profile: { ...profile, id: "legacy-site-lead", instructions: "Old rules." },
      },
    };
    expect(resolveSavedProfileForUpdate("legacy-site-lead", settings)?.id).toBe(profile.id);
    expect(threadMatchesProfileId(config, profile.id, settings)).toBe(true);
    expect(
      diffSkillSnapshots(
        {
          capturedAt: "t1",
          provider: "claude",
          skills: [{ identity: "a", name: "alpha", path: "/a", sha256: "11111111" }],
        },
        {
          capturedAt: "t2",
          provider: "claude",
          skills: [
            { identity: "a", name: "alpha", path: "/a", sha256: "22222222" },
            { identity: "b", name: "beta", path: "/b", sha256: "33333333" },
          ],
        },
      ),
    ).toEqual([
      { change: "updated", name: "alpha", version: "2222222" },
      { change: "added", name: "beta", version: "3333333" },
    ]);
  });

  it("unifies helper caps, quota reserve, and default effort & permissions without swapping the AI model", async () => {
    const helperProfile: AgentProfile = {
      id: "shared-profile/codex/permit-helper",
      name: "Permit Helper",
      provider: "codex",
      model: "gpt-5.4",
    };
    const frozenProfile: AgentProfile = {
      id: "shared-profile/any/site-planner",
      name: "Site Planner",
      provider: "claude",
      profileVersion: 2,
      models: [
        {
          provider: "claude",
          model: "claude-sonnet-4-6",
          modeId: "default",
          thinkingOptionId: "high",
          featureValues: { fast_mode: false },
        },
        {
          provider: "codex",
          model: "gpt-5.4",
          modeId: "auto",
          thinkingOptionId: "medium",
        },
      ],
      maxWorkers: 4,
      workerProfileIds: [helperProfile.id],
      quotaReservePolicy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
    };
    const settings = {
      mcp: { injectIntoAgents: false },
      providers: {
        "claude-account-1": { extends: "claude", enabled: true },
        "codex-account-1": { extends: "codex", enabled: true },
      },
      profileLibrary: {
        version: 2,
        defaultProfileId: frozenProfile.id,
        aliases: {},
        profiles: [frozenProfile, helperProfile],
      },
    } as AdmittedProfileConfig;
    const config: AgentSessionConfig = {
      provider: "claude-account-1",
      model: "claude-sonnet-4-6",
      modeId: "default",
      thinkingOptionId: "high",
      featureValues: { fast_mode: false },
      cwd: "/tmp/oak-st-kitchen",
      quotaReserve: {
        policy: { kind: "protected", cruisePct: 15, redlinePct: 10 },
        state: { kind: "ready", revision: 3, changedAt: "2026-12-16T01:00:00.000Z" },
      },
      profileLaunch: {
        profile: structuredClone(frozenProfile),
        workers: [structuredClone(helperProfile)],
      },
    };

    // Owner edits Site Planner: max helpers 4 -> 1, quota reserve 15/10 -> 25/12,
    // default effort high -> medium, permissions default -> auto, fast_mode -> true,
    // AND reorders Codex to #1 (must NOT swap this Claude thread's model!).
    const savedProfile: AgentProfile = {
      ...frozenProfile,
      maxWorkers: 1,
      quotaReservePolicy: { kind: "protected", cruisePct: 25, redlinePct: 12 },
      models: [
        {
          provider: "codex",
          model: "gpt-5.4",
          modeId: "auto",
          thinkingOptionId: "low",
        },
        {
          provider: "claude",
          model: "claude-sonnet-4-6",
          modeId: "auto",
          thinkingOptionId: "medium",
          featureValues: { fast_mode: true },
        },
      ],
    };

    const evaluated = await evaluateThreadProfileUpdate({
      agentId: "oak-cabinet-measurements",
      config,
      savedProfile,
      settings,
      nowIso: "2026-12-16T03:00:00.000Z",
    });

    expect(evaluated.hasChanges).toBe(true);
    expect(evaluated.item).toMatchObject({
      outcome: "would-update",
      instructionsChanged: false,
      skillsChanged: false,
      helperCapsChanged: true,
      quotaReserveChanged: true,
      effortAndPermissionsChanged: true,
      nodeAccessRequiresRecreate: false,
    });

    applyEvaluatedProfileUpdateToConfig(config, evaluated);

    // Helper cap updated in place while preserving worker team.
    expect(config.profileLaunch?.profile.maxWorkers).toBe(1);
    expect(config.profileLaunch?.workers?.map((w) => w.id)).toEqual([helperProfile.id]);
    // Quota reserve policy updated AND revision bumped strictly past 3 so durable storage preserves it.
    expect(config.quotaReserve).toEqual({
      policy: { kind: "protected", cruisePct: 25, redlinePct: 12 },
      state: { kind: "ready", revision: 4, changedAt: "2026-12-16T03:00:00.000Z" },
    });
    // Effort, permissions, and featureValues updated for Claude Sonnet WITHOUT swapping model or provider!
    expect(config.provider).toBe("claude-account-1");
    expect(config.model).toBe("claude-sonnet-4-6");
    expect(config.modeId).toBe("auto");
    expect(config.thinkingOptionId).toBe("medium");
    expect(config.featureValues).toEqual({ fast_mode: true });

    // Quiet timeline notice names all three updated rules naturally.
    const notice = describeThreadProfileUpdateNotice({ ...evaluated.item, outcome: "updated" });
    expect(notice).toBe(
      "Updated thread setup for next message: helper caps, quota reserve, and default effort & permissions.",
    );

    // Re-evaluating immediately reports up-to-date (zero phantom drift).
    const recheck = await evaluateThreadProfileUpdate({
      agentId: "oak-cabinet-measurements",
      config,
      savedProfile,
      settings,
    });
    expect(recheck.hasChanges).toBe(false);
    expect(recheck.item.outcome).toBe("up-to-date");
  });

  it("never swaps models when the thread model is removed from the profile, and respects reserve stops and opt-out flags", async () => {
    const frozenProfile: AgentProfile = {
      id: "shared-profile/claude/estimator",
      name: "Estimator",
      provider: "claude",
      model: "claude-sonnet-4-6",
      thinkingOptionId: "high",
      maxWorkers: 2,
      quotaReservePolicy: { kind: "protected", cruisePct: 20, redlinePct: 10 },
    };
    const config: AgentSessionConfig = {
      provider: "claude",
      model: "claude-sonnet-4-6",
      thinkingOptionId: "high",
      cwd: "/tmp/oak-st-kitchen",
      quotaReserve: {
        policy: { kind: "protected", cruisePct: 20, redlinePct: 10 },
        state: { kind: "stopped", reason: "redline", revision: 2, changedAt: "t1" },
      },
      profileLaunch: { profile: structuredClone(frozenProfile) },
    };

    // Saved profile switched to a completely different model, disabled quota reserve, and uncapped helpers.
    const savedProfile: AgentProfile = {
      ...frozenProfile,
      model: "claude-opus-4-6",
      thinkingOptionId: "low",
      uncappedWorkers: true,
      workerProfileIds: [],
      quotaReservePolicy: { kind: "off" },
    };

    // Opting out of helper caps & quota reserve reports up-to-date (model mismatch never flips effort).
    const optedOut = await evaluateThreadProfileUpdate({
      agentId: "estimator-1",
      config,
      savedProfile,
      applyHelperCaps: false,
      applyQuotaReserve: false,
    });
    expect(optedOut.hasChanges).toBe(false);
    expect(optedOut.item.effortAndPermissionsChanged).toBe(false);

    // Applying with defaults updates helper caps & reserve policy while keeping stopped state intact.
    const evaluated = await evaluateThreadProfileUpdate({
      agentId: "estimator-1",
      config,
      savedProfile,
      nowIso: "2026-12-16T03:05:00.000Z",
    });
    expect(evaluated.item.helperCapsChanged).toBe(true);
    expect(evaluated.item.quotaReserveChanged).toBe(true);
    expect(evaluated.item.effortAndPermissionsChanged).toBe(false);
    applyEvaluatedProfileUpdateToConfig(config, evaluated);

    expect(config.model).toBe("claude-sonnet-4-6");
    expect(config.thinkingOptionId).toBe("high");
    expect(config.profileLaunch?.profile.uncappedWorkers).toBe(true);
    // An empty list of links freezes no team: the thread keeps choosing its workers itself.
    expect(config.profileLaunch?.workers).toBeUndefined();
    const off = await evaluateThreadProfileUpdate({
      agentId: "estimator-1",
      config,
      savedProfile: { ...savedProfile, delegation: "off" },
    });
    expect(off.item.helperCapsChanged).toBe(true);
    applyEvaluatedProfileUpdateToConfig(config, off);
    expect(config.profileLaunch?.profile.delegation).toBe("off");
    expect(config.quotaReserve).toEqual({
      policy: { kind: "off" },
      state: {
        kind: "stopped",
        reason: "redline",
        revision: 3,
        changedAt: "2026-12-16T03:05:00.000Z",
      },
    });
  });

  it("reports a helper team member it cannot resolve instead of dropping it", async () => {
    const helper: AgentProfile = {
      id: "shared-profile/codex/permit-helper",
      name: "Permit Helper",
      provider: "codex",
      model: "gpt-5.4",
    };
    const frozenProfile: AgentProfile = {
      id: "shared-profile/claude/site-lead",
      name: "Site Lead",
      provider: "claude",
      model: "claude-sonnet-4-6",
      workerProfileIds: [helper.id],
    };
    const savedProfile: AgentProfile = {
      ...frozenProfile,
      workerProfileIds: ["shared-profile/codex/removed-helper"],
    };
    const settings = {
      mcp: { injectIntoAgents: false },
      providers: {},
      profileLibrary: {
        version: 2,
        defaultProfileId: savedProfile.id,
        aliases: {},
        profiles: [savedProfile, helper],
      },
    } as AdmittedProfileConfig;
    const config: AgentSessionConfig = {
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd: "/tmp/oak-st-kitchen",
      profileLaunch: {
        profile: structuredClone(frozenProfile),
        workers: [structuredClone(helper)],
      },
    };

    const evaluated = await evaluateThreadProfileUpdate({
      agentId: "agent-1",
      config,
      savedProfile,
      settings,
    });

    expect(evaluated.item.outcome).toBe("error");
    expect(evaluated.item.error).toContain("removed-helper");
    expect(evaluated.hasChanges).toBe(false);
    expect(config.profileLaunch?.workers).toHaveLength(1);
  });
});

describe("profile updates match a thread's model line like a launch does", () => {
  it("another account's line for the same model never reaches this thread; a generic line does", () => {
    const providers = {
      "codex-a": { extends: "codex" },
      "codex-b": { extends: "codex" },
    } as AdmittedProfileConfig["providers"];
    const frozen: AgentProfile = {
      id: "shared-profile/codex/builder",
      name: "Builder",
      provider: "codex-a",
      profileVersion: 2,
      models: [{ provider: "codex-a", model: "gpt-5.4", modeId: "auto" }],
    };
    const onlyOtherAccount: AgentProfile = {
      ...frozen,
      models: [{ provider: "codex-b", model: "gpt-5.4", modeId: "full-access" }],
    };
    const generic: AgentProfile = {
      ...frozen,
      models: [{ provider: "codex", model: "gpt-5.4", modeId: "read-only" }],
    };
    const context = {
      providers,
      config: { provider: "codex-a", model: "gpt-5.4", cwd: "/work" } as AgentSessionConfig,
    };
    expect(detectProfileDrift(frozen, onlyOtherAccount, context).effortAndPermissionsChanged).toBe(
      false,
    );
    expect(detectProfileDrift(frozen, generic, context).effortAndPermissionsChanged).toBe(true);
  });
});

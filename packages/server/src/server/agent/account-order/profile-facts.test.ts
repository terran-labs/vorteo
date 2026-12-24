import { describe, expect, it } from "vitest";
import {
  PROFILE_OTHER_PAYER_POLICY,
  claudeMeasuredSubscription,
  localConfiguredProvider,
  profileLaunchPayer,
  type OtherPayerPolicy,
} from "./profile-facts.js";

// The one classification: who pays when a profile launch uses this account (accountVerdict
// in profile-route.ts judges the rest).
const max = {
  providerId: "claude-work",
  displayName: "Work",
  status: "available",
  planLabel: "Max 20x",
  details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
  windows: [],
  balances: [],
  error: null,
} as const;
const codex = (credits: number | null) => ({
  providerId: "codex-work",
  displayName: "Codex",
  status: "available",
  planLabel: "pro",
  details: [],
  windows: [],
  balances:
    credits === null
      ? []
      : [{ id: "credits", label: "Credits", remaining: credits, unit: "credits", tone: "ok" }],
  error: null,
});

type Row = [
  label: string,
  input: {
    providerType: string;
    gateway: boolean;
    pinned: boolean;
    reading: unknown;
    policy: OtherPayerPolicy;
  },
  expected: { payer: string; pinnedByProfile: boolean },
];

const PLAN = { payer: "plan", pinnedByProfile: false };
const METERED = { payer: "metered", pinnedByProfile: false };
const PAY_PER_USE = { payer: "pay-per-use", pinnedByProfile: false };
const GATEWAY_NAMED = { payer: "pay-per-use", pinnedByProfile: true };
const NAMED_ONLY = { payer: "named-only", pinnedByProfile: false };
const NAMED = { payer: "named-only", pinnedByProfile: true };

const table: Row[] = [
  [
    "Claude measured subscription",
    { providerType: "claude", gateway: false, pinned: false, reading: max, policy: "quota-gate" },
    PLAN,
  ],
  [
    "Claude with extra usage on",
    {
      providerType: "claude",
      gateway: false,
      pinned: false,
      reading: { ...max, details: [{ id: "extra_usage", label: "x", value: "Enabled" }] },
      policy: "quota-gate",
    },
    METERED,
  ],
  [
    "Claude API key (no plan)",
    {
      providerType: "claude",
      gateway: false,
      pinned: false,
      reading: { ...max, planLabel: null },
      policy: "quota-gate",
    },
    METERED,
  ],
  [
    "Claude with no reading yet (cold cache) is metered, never pinned",
    {
      providerType: "claude",
      gateway: false,
      pinned: true,
      reading: undefined,
      policy: "pinned-only",
    },
    METERED,
  ],
  [
    "gateway not named by the profile",
    {
      providerType: "claude",
      gateway: true,
      pinned: false,
      reading: undefined,
      policy: "quota-gate",
    },
    PAY_PER_USE,
  ],
  [
    "gateway named by the profile",
    {
      providerType: "claude",
      gateway: true,
      pinned: true,
      reading: undefined,
      policy: "quota-gate",
    },
    GATEWAY_NAMED,
  ],
  [
    "Codex, quota-gate, credits",
    {
      providerType: "codex",
      gateway: false,
      pinned: false,
      reading: codex(50),
      policy: "quota-gate",
    },
    PLAN,
  ],
  [
    "Codex, no-credits, credits",
    {
      providerType: "codex",
      gateway: false,
      pinned: false,
      reading: codex(50),
      policy: "no-credits",
    },
    NAMED_ONLY,
  ],
  [
    "Codex, no-credits, zero credits",
    {
      providerType: "codex",
      gateway: false,
      pinned: false,
      reading: codex(0),
      policy: "no-credits",
    },
    PLAN,
  ],
  [
    "Codex, no-credits, no balance",
    {
      providerType: "codex",
      gateway: false,
      pinned: false,
      reading: codex(null),
      policy: "no-credits",
    },
    PLAN,
  ],
  [
    "Codex, pinned-only, not pinned",
    {
      providerType: "codex",
      gateway: false,
      pinned: false,
      reading: codex(null),
      policy: "pinned-only",
    },
    NAMED_ONLY,
  ],
  [
    "Codex, pinned-only, pinned",
    {
      providerType: "codex",
      gateway: false,
      pinned: true,
      reading: codex(null),
      policy: "pinned-only",
    },
    NAMED,
  ],
];

describe("profileLaunchPayer", () => {
  it.each(table)("%s", (_label, input, expected) => {
    expect(profileLaunchPayer(input as never)).toEqual(expected);
  });

  it("uses quota-gate, the default applied while the Codex payer question is open", () => {
    expect(PROFILE_OTHER_PAYER_POLICY).toBe("quota-gate");
  });
});

describe("claudeMeasuredSubscription (copy of the mover's rule)", () => {
  it("accepts a Pro or Max plan unless its reading says extra usage is on", () => {
    expect(claudeMeasuredSubscription(max as never)).toBe(true);
    expect(claudeMeasuredSubscription({ ...max, planLabel: "Pro" } as never)).toBe(true);
    expect(claudeMeasuredSubscription({ ...max, planLabel: "Team" } as never)).toBe(false);
    expect(claudeMeasuredSubscription({ ...max, details: [] } as never)).toBe(true);
    expect(claudeMeasuredSubscription({ ...max, status: "error" } as never)).toBe(false);
    expect(claudeMeasuredSubscription(undefined)).toBe(false);
  });
});

describe("localConfiguredProvider", () => {
  it("resolves turned-off installation accounts by installationAccountId and skips removed ones", () => {
    const providers = {
      "claude-off": {
        extends: "claude",
        enabled: false,
        installationAccountId: "acct-off-1",
      },
      "claude-removed": {
        extends: "claude",
        enabled: false,
        removed: true,
        installationAccountId: "acct-gone-1",
      },
    };
    expect(localConfiguredProvider("installation-account/acct-off-1", providers)).toBe(
      "claude-off",
    );
    expect(localConfiguredProvider("installation-account/acct-gone-1", providers)).toBeNull();
    expect(localConfiguredProvider("claude-plain", providers)).toBe("claude-plain");
  });
});

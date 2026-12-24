import { expect, test } from "vitest";

import type { ManagedAgent } from "../../agent/agent-manager.js";
import { runsCommandsFreely, type CommandProviders } from "./command-authority.js";

function thread(provider: string, providerOptions?: Record<string, unknown>): ManagedAgent {
  return {
    provider,
    cwd: "/work",
    currentModeId: "bypassPermissions",
    config: { provider, modeId: "bypassPermissions", providerOptions },
  } as unknown as ManagedAgent;
}

const ACCOUNT = "claude-account-1";
const NO_BASH = { disallowedTools: ["Bash"] };

test.each<{ name: string; thread: ManagedAgent; providers: CommandProviders; freely: boolean }>([
  { name: "a thread that asks nobody", thread: thread("claude"), providers: {}, freely: true },
  {
    name: "an account made from claude",
    thread: thread(ACCOUNT),
    providers: { [ACCOUNT]: { extends: "claude" } },
    freely: true,
  },
  {
    name: "tools taken from the thread",
    thread: thread("claude", NO_BASH),
    providers: {},
    freely: false,
  },
  {
    name: "tools taken from the provider",
    thread: thread("claude"),
    providers: { claude: NO_BASH },
    freely: false,
  },
  {
    name: "tools taken from the account",
    thread: thread(ACCOUNT),
    providers: { [ACCOUNT]: { extends: "claude", ...NO_BASH } },
    freely: false,
  },
  {
    name: "tools taken from what the account is made from",
    thread: thread(ACCOUNT),
    providers: { [ACCOUNT]: { extends: "claude" }, claude: NO_BASH },
    freely: false,
  },
  {
    name: "settings that cannot be read",
    thread: thread("claude"),
    providers: null,
    freely: false,
  },
])("commands without asking: $name", ({ thread: caller, providers, freely }) => {
  expect(runsCommandsFreely(caller, providers)).toBe(freely);
});

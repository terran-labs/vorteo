import { mkdtempSync, realpathSync } from "node:fs";
import path from "node:path";

// A shell inside an agent session carries that installation's home and the agent's identity.
// Tests that inherited them started helper servers in the installation's home, as that agent.
// The installation client marker also makes Claude credential code refuse undelivered setup
// tokens; suites that test managed behavior stub it.
const INHERITED_IDENTITY =
  /^(?:PASEO_HOME|PASEO_AGENT_.*|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_.*|VORTEO_CLAUDE_SIGN_IN|VORTEO_INSTALLATION_CLIENT_CONFIG)$/;
// CI hands this credential to the opt-in real-provider suites on purpose (see seedClaudeAuth).
const KEPT = new Set(["CLAUDE_CODE_OAUTH_TOKEN"]);

/**
 * Removes the inherited installation home and agent identity from env and points PASEO_HOME at a
 * new private folder under tempRoot. Suites that need one of these variables set it themselves.
 */
export function isolateTestEnvironment(env: NodeJS.ProcessEnv, tempRoot: string): string {
  for (const name of Object.keys(env)) {
    if (INHERITED_IDENTITY.test(name) && !KEPT.has(name)) delete env[name];
  }
  const home = mkdtempSync(path.join(realpathSync(tempRoot), "paseo-test-home-"));
  env.PASEO_HOME = home;
  return home;
}

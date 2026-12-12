### Fixes

- Stopping the daemon, or ending a server test, no longer leaves an OpenCode helper server running when a provider refresh was still in progress, and server tests no longer run under the installation's home or agent identity inherited from an agent's shell.

## Maintenance review

`OpenCodeRuntimeClient.shutdown()` now marks the client closed, so a provider warm-up that outlives `ProviderSnapshotManager.shutdown()` can no longer select and start a v2 runtime that nothing stops. `V2Runtime.acquire()` re-checks `closed` after waiting for service selection, so a shutdown during that wait cannot be followed by a helper start. Spawned v2 helpers register their stop function in a new in-process `helper-process-tracker`. The shared Vitest setup stops any helper still tracked after each file and warns. It also clears `PASEO_HOME`, `PASEO_AGENT_*`, `CLAUDE_CONFIG_DIR`, `CLAUDECODE`, `CLAUDE_CODE_*` (except CI's `CLAUDE_CODE_OAUTH_TOKEN`), `VORTEO_CLAUDE_SIGN_IN` and `VORTEO_INSTALLATION_CLIENT_CONFIG`, and points `PASEO_HOME` at a private temporary folder per test file. Suites that need one of these set it themselves. Focused tests cover shutdown before first use, shutdown during acquire, the teardown guard and the environment isolation. README overview and onboarding are unchanged.

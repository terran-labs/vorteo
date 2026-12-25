### Fixes

- When a thread asks to start a worker with a request that is not valid, the Host's log now records it like every other refused launch, naming the fields that failed but none of the values.

## Maintenance review

The `create_agent` input check runs before the tool's handler, so its refusals left no `Thread launch refused` line. The catalog's `executeTool` now records them, and `createAgentMcpServer` wraps the MCP SDK's private `validateToolInput`, which refuses first over MCP. What a thread receives is unchanged. Any input refusal with issues is now logged by top-level field name, without the requested profile, the provider or the issue text. A new case in `mcp-server.test.ts` covers both routes and fails without the fix; it would also fail if an SDK update renamed the private method. Updated the "Refused launches in the daemon log" inventory entry. README is unchanged.

### Fixes

- When Test worker launches finds that a launch request itself is not valid, it says why in plain sentences instead of showing raw data.

## Maintenance review

`runLaunchCheck` turns the issues of a `PaseoToolInputError` into sentences and names the field when the text does not. Only the self-test's own result changes: what a thread receives from `create_agent` and what the launch log records are unchanged, and no wire field changed. The launch check case in `mcp-server.test.ts` gains an account without a model; it fails without the fix. Updated the "Launch self-test" inventory entry. README is unchanged.

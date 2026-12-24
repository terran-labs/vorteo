### Fixes

- Computer Use steps show a readable name in the thread, such as "Use computer" with the action, like every other built-in tool.

## Maintenance review

Protocol presentation only: `computer_targets`, `computer_call` and `computer_stop` join `PASEO_TOOL_CATALOG`. No wire field changes. An older app keeps showing the name it derives from the tool.

Tests: the existing check in `mcp-server.test.ts` that every advertised tool has a label passes again. No inventory entry changes. README unaffected.

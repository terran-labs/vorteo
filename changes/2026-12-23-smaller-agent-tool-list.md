### Fixes

- The list of built-in tools fits the limit for agents that load all of it at once. The Computer Use tools had pushed it over.

## Maintenance review

The browser tools check a tab's ID with the same schema as before, but advertise it as plain text; its long pattern was repeated on twenty tools and agents only copy IDs. The Computer Use texts are shorter and keep every instruction. A wrong or missing ID is refused with the same sentence. No wire field changes.

Tests: the existing 14,500-token check in `mcp-server.test.ts` passes again with its limit unchanged. `browser-tools/tools.test.ts` covers refused IDs. No inventory entry changes. README unaffected.

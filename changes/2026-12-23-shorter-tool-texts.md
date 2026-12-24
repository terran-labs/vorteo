### Improvements

- The list of built-in tools is shorter, which leaves room for new tools under the limit for agents that load all of it at once.

## Maintenance review

Texts only, in the browser, terminal, workspace, script, artifact and agent activity tools. What went repeated something else in the same tool: "optional" on fields the schema already marks as optional, and the same hint on a tool and its field. Every tool, field, choice and default stays.

Tests: the existing 14,500-token check in `mcp-server.test.ts` passes with its limit unchanged. No inventory entry changes. README unaffected.

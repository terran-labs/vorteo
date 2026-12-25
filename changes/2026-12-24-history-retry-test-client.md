### Maintenance

- The test for repeated failed history reads now covers both waits: 30 seconds for the owner's app and 60 seconds for a tool after a second failure.

## Maintenance review

Scope: one test in `session.workspaces.test.ts`; no product change. Since the Host began to refuse a bridge or tool for longer after each failed history read, this test failed: it expected the owner app's 30-second wait from a session that declared no client type. It now runs once as the owner's app, which may try again after 30 seconds, and once as a tool, which waits 60 seconds after the second failure. The inventory already describes both waits; the README overview is unaffected.

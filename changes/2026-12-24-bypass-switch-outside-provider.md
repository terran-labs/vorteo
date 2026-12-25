### Improvements

- The server's general start-up code no longer names a provider: the Bypass switch is read from a shared place. Nothing changes in use.

## Maintenance review

Moved `bypass-approvals.ts` from the provider's folder to `server/agent/`, because `bootstrap.ts` must not name a provider and the server test that guards this failed in the 26.12.2404 release run. The stored file, its name and its default are unchanged.

The Markdown streaming test that checks all 5,232 prefixes of its fixture now has 60 seconds instead of 15. It took 7 to 11 seconds in three earlier release runs and 20 in the last one, and 3 seconds on an M5; the work is fixed, so only the machine's speed changed.

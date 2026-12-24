### Fixes

- The Nova bridge no longer asks the Host for an unreadable thread history on every scan. It waits longer after each failure, up to an hour, tries again as soon as the thread changes, and keeps listing the gap in its status. One Host with 109 such threads was answering about 100 failed requests a minute.

## Maintenance review

Scope: `packages/nova-bridge/src/observer.ts` and its integration test. Failures are counted in memory per thread, so a bridge restart tries each thread again. The Host's own 30-second pause between failed history reads is unchanged. No protocol change. The inventory entry and the Nova integration guide are updated; the README overview is unaffected.

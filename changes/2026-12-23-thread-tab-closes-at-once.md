### Fixes

- A thread's tab closes at once again, also while the Host is slow or not connected. Before, the × did nothing without a connection, and waited for the Host's answer with one.

## Maintenance review

The app saves a label on the Host for each open sub-agent tab, because an open tab keeps the sub-agent from being archived with its parent. Closing any tab cleared that label first and stayed open on an error, although other threads never carry it. `clearOpenTabLabel` in `subagents/open-tab-labels.ts` now decides for one tab and for several at once: a sub-agent's tab still waits for the Host, every other tab closes and clears a leftover label in the background. This restores what the earlier version did.

Tests: `open-tab-labels.test.ts` gains a thread's tab without a Host and with one that never answers, and a sub-agent's tab that stays open on an error. The entry "Closing a thread's tab only closes it" of the inventory states the rule. README unaffected.

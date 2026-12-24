### Fixes

- A Claude account that you reset early with the provider takes work again within minutes. Before, Vorteo kept treating it as used up until the reset it had first been told about, so stopped threads found no account to move to.
- A thread you put back by hand on an account it had left follows your account order again once that account runs out.

## Maintenance review

Early account resets (#1173, item 1). Two Claude accounts went from about 72 percent used to 0 with their announced reset unchanged, and three records kept them barred: the hold saved on a stopped thread, the quota gate's memory of a refused turn, and each thread's note of when it may return. `usage-limit/early-reset.ts` is the one rule for what a reading proves: taken at least 10 minutes after the stop, with at least 10 percent left in every window that could have caused it, and never when the refused window is missing from the reading. `recoverFromEarlyResets` runs on each new reading and ends the first two; `accountCooldowns` asks the same rule for the third. It also forgets an account's note once the order itself brings the thread back, and `judgeMove` no longer ignores a stopped thread that was put back by hand on an account it had left. Codex and Antigravity stops still wait for their recorded reset. No wire or stored format changes. Item 2 of the issue is untouched. README is unchanged.

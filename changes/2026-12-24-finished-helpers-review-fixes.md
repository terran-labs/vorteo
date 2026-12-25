### Fixes

- A finished helper that you open from History is no longer archived with its parent while its tab is open. Closing a helper's tab that was never marked as open also works offline.
- A finished helper's 24 quiet hours start again after every pin, queued message or schedule, even one that was taken back a few minutes later.
- A finished helper stays listed when you answered one of its approvals, when nobody can say that its result was read, or when it started a thread on another machine just before a crash.
- A hidden thread that starts a graph run is back in the sidebar within seconds, not up to 15 minutes later.

## Maintenance review

Scope: six findings of an independent review of `server/finished-helpers/`. The service now hears of every saved thread record, queue change, schedule target and graph run, and compares all signs of life before it keeps a thread hidden. New durable facts: an optional `ownerAnsweredPermissionAt` in the thread record, and one small file per thread in `finished-helpers-remote/` that is written before a thread is created on another machine. The app marks the open tab of a hidden helper with the label value `finished-helper`, which protects it from its parent's archive and does not list it. An older daemon drops the new record field when it saves the thread. The inventory entry, which was there twice, the graph engine document and protocol compatibility are updated; the README overview is unaffected.

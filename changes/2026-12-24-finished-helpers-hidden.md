### Improvements

- The sidebar no longer fills up with finished helpers. A thread that another thread started leaves the live list once it is finished, you have read its result and it has been quiet for 24 hours. It stays in History, marked as a finished helper, and opens as before. Nothing is archived or deleted, and any new activity lists it again. Helpers from before this update stay listed.

## Maintenance review

Scope: `server/finished-helpers/`, a read-only look at runs and saved graphs (`runs/standing.ts`, `runs/graph/named-threads.ts`), read-only additions to the thread, schedule and receipt stores, the session payload, one optional protocol field with a capability, and two sidebar row builders in the app. Hiding is derived and never stored: the daemon keeps only its own notes in `finished-helpers.json`. The field changes no directory, count, tab or agent tool. New setting `daemon.hideFinishedHelpers`, on by default at 24 hours. The configuration refuses keys it does not know, so remove the key before rolling back to an older daemon. The inventory entry, graph engine, Factory follow-on updates and protocol compatibility are updated; the README overview is unaffected.

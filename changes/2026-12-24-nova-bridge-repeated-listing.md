### Improvements

- A Host with a Nova bridge sends far less data. The bridge asks for the complete thread list again every few seconds; after the first full answer it now gets only the threads that changed, with everything again after a reconnect and every five minutes. New threads and questions still reach it at once.

## Maintenance review

Scope: `session/agent-updates/nova-bridge-listing.ts`, its call in `handleFetchAgents` and an optional filter on `listFetchAgentsEntries` in `session.ts`, with three tests in `session.workspaces.test.ts`. On one Host with about 2,200 threads a full listing is 33 MB, and the installed bridge repeated it about every seven seconds. The short answer is given only to an `mcp` client named `nova-bridge-`, for exactly the request it repeats, on the socket that received the full list; the installation's restart check sends the same request and keeps getting every thread. Any doubt brings the full list back. A thread whose history the bridge could not read can wait up to five minutes for its next retry. No wire change; the exception is tagged `COMPAT(novaBridgeListing)` and recorded with its removal condition in the compatibility document. The Nova integration document and the inventory entry are updated; the README overview is unaffected.

### Fixes

- A helper that runs in another environment is protected like any other while its tab is open. If its parent is archived before the server heard of the tab, the text you had not sent is kept.
- Rolling back to an older version no longer leaves the open tabs of finished helpers unprotected.
- Closing a helper's tab offline works when its label never left this device.
- A thread is not created on another machine when this Host cannot write down who started it. The agent is told why.
- A finished helper stays listed when nobody knows whether its result was read, also after its session was loaded, and in a background workspace, which History does not show.
- After a crash, the 24 quiet hours of every finished helper start again.

## Maintenance review

Scope: seven findings of the second review of `server/finished-helpers/`. The open-tab label keeps its one value, and a label of its own, `paseo.open-finished-helper.<client>`, says that a tab does not list the thread. The app writes labels per execution server and only while connected. The directory keeps a draft when a sub-agent open in a tab leaves without being archived there. Thread attention can now be unknown, which no client sees. `finished-helpers.json` says whether the daemon stopped cleanly. The inventory entry, the graph engine document and protocol compatibility are updated; the README overview is unaffected.

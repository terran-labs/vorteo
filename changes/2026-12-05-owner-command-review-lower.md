### Fixes

- Archiving or deleting a thread stops the owner command running in it, a finished command no longer brings an archived thread back, and deleting a thread removes the daemon's record of its commands.
- A process an owner command leaves running in the background no longer keeps the thread waiting for it.
- Another connection that joins the owner's session can no longer block the owner's commands by calling the session routed.
- The owner command feature and the account's name are told only to a connection that could run a command: the owner's app, signed in with the daemon password, connected directly.
- A character or colour sequence split across two pieces of output arrives whole.

## Maintenance review

Revised the owner command entry under Projects, devices and interface: archive and delete, background processes, who is told the feature exists, and that a relay connection signed in with the daemon password may run a command. Still marked as source awaiting publication. README unchanged.

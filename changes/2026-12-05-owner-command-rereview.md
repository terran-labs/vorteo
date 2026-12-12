### Fixes

- An owner command's record now reaches the agent as the daemon's own only from the daemon's delivery of it, once. The same text sent again, in its own thread or elsewhere, is quoted and adds no entry.
- Text the daemon quotes is labelled as quoted text, never as a message from the owner. A schedule or heartbeat stays a notice, with the tags in its body made inert.
- The composer keeps text with a leading space a message, and asks before running a line pasted after a typed `!` or text holding characters that cannot be seen. It asks in its own sheet, which shows the whole command with those characters written out.
- An owner command no longer starts after its thread was archived or deleted.

## Maintenance review

Revised the owner command entry under Projects, devices and interface: the single delivery of a record, the neutral quoting, and the composer's rules and confirmation sheet. Still marked as source awaiting publication. README unchanged.

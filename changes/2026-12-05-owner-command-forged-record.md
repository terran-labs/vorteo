### Fixes

- An owner command's "You ran" entry now comes only from the daemon's own record of a command it ran in that thread. A copy of a record that arrives as a message, through the message queue, a schedule or a rebuilt history stays ordinary text, and the agent receives it quoted.
- The composer runs a `!` line at once only when you typed it as a single-line command and sent it. Pasted, dictated or restored text, several lines and the queue gesture ask first and show the exact command with the machine and account. A leading space, or markdown such as `![alt](url)`, stays a message.

## Maintenance review

Revised the owner command entry under Projects, devices and interface for both fixes: where the "You ran" mark comes from, and when the composer asks before running. Still marked as source awaiting publication. README overview and onboarding are unchanged until the feature is published.

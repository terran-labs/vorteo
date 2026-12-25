### Features

- A busy Node now gets its software update too. After 30 minutes behind its Host's version, it holds new jobs back for up to 15 minutes, lets every accepted job finish and its result be read, and then updates. No job is stopped.
- Each Node's row in Settings shows its version, the available version and why it has not updated yet, such as waiting for two jobs. An automatic update that a Node refuses now shows the reason there instead of being retried silently. The command it gives for updating by hand now works on a Node that has no release address saved.

## Maintenance review

The Host used to ask only an idle Node and recorded a refusal only in its log, so a Node with steady work never updated and nobody could see why. The Host now saves when it first saw a Node behind, spaces repeated attempts from 15 minutes up to four hours, and asks a busy Node to drain at most every two hours. The Node owns the drain and ends it by itself, so a Host that stops cannot leave a Node closed to new work. The request field and the Node row field are optional: an older Node keeps updating only when idle, and an older client shows the row as before. The pause request works once a Node runs a release that contains it. Linux Nodes still install by hand. README overview and onboarding are unchanged.

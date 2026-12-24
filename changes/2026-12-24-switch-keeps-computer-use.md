### Fixes

- A thread with attached Nodes can switch account again, by hand or automatically. Every such switch was refused with "preserved feature 'computer_use' is unsupported", which also stopped threads at a usage limit from moving to the next account.

## Maintenance review

The daemon adds the Computer Use toggle to any thread with attached Nodes (`withHostFeatures`, agent-manager.ts). A switch copies the thread's effective features onto the target (`effectiveSwitchSettings`) and `validateProfileSwitchFeatures` then checked each one against the destination provider's own `listFeatures`, which never includes a daemon feature, so the switch was refused as an incompatible target. A profile that selects Nodes puts every one of its threads in that state. Found on a Host where 27 threads stopped at a usage limit, all with Nodes, could not be moved, while the one thread without Nodes moved.

The check now passes over `computer_use` when its value is a boolean: the daemon owns it, it does not depend on the account, and the thread keeps its value. The cross-provider rescue path (`assertSupportedFeatureValues`) is unchanged and not examined for the same fault. One case was added to profile-switch/switch.test.ts; it was refused before the change. README is unchanged.

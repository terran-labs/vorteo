### New features

- **Bypass, no delete check.** A Claude thread's mode picker offers a second Bypass entry that runs every command without asking, including the deletes ordinary Bypass still stops at. You turn it on for one existing thread, after one confirmation. Questions, plan approvals and commands you set to always ask still come to you, and the thread notes each command that ordinary Bypass would have stopped. Workers, schedules and new threads never get it.

## Maintenance review

Scope: a mark on the thread's stored configuration (`agent/delete-check.ts`), its request, the Claude provider's prompt handler, the session host contract, one snapshot field, one server feature and the mode picker. It is a mark and not a mode, so whatever copies a thread's mode copies ordinary Bypass. The mark names its thread, is written only by `AgentManager.setDeleteCheck`, and only after the session has checked for the owner's own app: a browser or mobile app signed in with the daemon password, on any network or through the relay. Local connections, the command line, routed connections, linked hosts and service accounts are refused. Creating a thread drops the mark, and resuming one takes it only from the thread's own record. It is saved before the running session is told. Any other mode, and a switch to another profile or provider, ends it; a move to another account of the same Claude family keeps it. When it ends, the conversation says so unless the owner clicked it. An agent that finds a saved copy of the daemon password still looks like the owner (#525).

README overview and onboarding are unchanged.

### Features

- The daemon can put a detached thread back under the thread that created it. The client and `paseo agent reattach <id> --parent <id>` use it; the app does not yet.

### Improvements

- Detaching a thread ends the finish watch its former parent got when it started the thread, and reports the former parent, so a later undo can restore both. A watch the parent asked for with a later prompt stays, as before.

## Maintenance review

Added "Putting a detached thread back under its creator" under Incomplete integrations and the "Attaching a thread" section of the protocol compatibility guide. Scope: new `agent.attach.request` and `agent.attach.response`, optional `previousParentAgentId` and `removedParentSubscription` on `agent.detach.response`, and optional `features.agentAttach` (`COMPAT(agentAttach)`, remove the gate after 2027-06-23); `attachAgentCommand` and `AgentManager.attachAgent`, whose refusals are `not-found`, `archived`, `self`, `loop`, `remote-parent`, `already-attached`, `not-creator` and `changed`; `removeParentOwned` in finish subscriptions, called from the detach command; the client's `attachAgent` and `detachAgentForUndo`; the CLI command, named `reattach` because `paseo agent attach` already streams a thread's output. Only the recorded creator may be the parent and `createdByAgentId` is never written, so Node access, worker governance and usage-limit recovery return to their state before the detach and nothing new is granted. The finish watch an attach restores is the record a create registers; no durable subscription was added. Not changed: `create_agent`, `send_agent_prompt`, the app and the agent tools. Known gap, unchanged here: `update_agent` lets an ordinary agent write `paseo.parent-agent-id`, because the reserved label list leaves it out on purpose. Tests: one refusal table in the lifecycle command suite, one wire case for older detach responses and server info, one case that detach removes the parent-owned watch. The CLI reference lists the command; the Chinese CLI page is not updated. README overview and onboarding are unchanged.

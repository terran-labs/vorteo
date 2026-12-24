### Fixes

- The page starts from its saved thread list again and asks the Host only for what changed. Threads with a profile, linked computers or a usage-limit hold made it throw the list away and fetch every thread on each load.

## Maintenance review

The browser's saved copy checks every stored thread against a strict list of fields. The writer had gained fields the list lacked (profile, usage-limit and import holds, Nodes), so those threads were refused on the next load, and one refused thread drops the thread list's sync position. `StoredAgentSnapshotSchema` in `runtime/replica-cache/index.ts` now lists every field that is written, and the serializer assigns each by name, so a field without a matching entry is a compile error. It also saves what list rows and approval routing read and the full fetch used to supply: creator, creator's finish subscription, history lookup, hosting, failed carry, usage, running model and a workspace's quota hold. Open approvals are not saved. A thread that had one makes the next load fetch the whole list, as before, so its approval is still shown. The creator is required, so copies from earlier versions are fetched once. Updated the "Workspace replica persistence" paragraph. README overview and onboarding are unchanged.

### Maintenance

- A new test shows that no graph run started by a thread can do one of Factory's own actions, such as its merge.
- A practice mode test that failed now and then is repaired.

## Maintenance review

Tests only. `runs/daemon/open.test.ts` opens the run service as the daemon does, with nothing in place of its parts, and saves a graph for each of Factory's six actions and the whole `factory-one-issue` path. Every start is refused because of the action, also for a thread that may do everything a thread can be allowed to, and leaves no run behind. The same start with a step that can be done goes ahead and its step begins, so the refusal is about the action. With graph runs off, nothing is opened. In `practice/control.test.ts` one test turned practice mode on while what it had seen before still waited in line, and counted on that line being empty; it now waits for it. It checks the same as before and still fails on the faults it caught. No feature, limitation or roadmap item changes. README is unchanged because nothing changes for a user.

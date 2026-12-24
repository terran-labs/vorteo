### Maintenance

- Brought the queue review branch up to date with main.

## Maintenance review

Merge only. One file conflicted, the Queue card: the waiting profile switch card from main and the agent review panel are both kept, and review notes under a message use main's row inset. A second merge the same day conflicted only in the tool file's import list, where both sets of imports are kept. Focused queue, session, tool and card tests were rerun on the merged tree. One existing queue service test, which drains 31 messages inside a one-second wait, timed out on a heavily loaded machine and timed out the same way in a checkout without this branch. A third merge, onto the main that follows the 26.12.2400 beta, conflicted only in the list of tools a held thread may use: main had added its Computer Use entry there, and `queue_review` now sits beside it. Main's queue changes in between (a remembered restart record per queue file and a parallel release after a restart) merged without conflict; pickup and review save through the same commit path, so the remembered record stays current. On this merged tree the store, service, session, tool authority, held-tool classification, protocol and Queue card tests pass, including the service test that had timed out under load, and the tool catalog measures inside its limit.

### Maintenance

- Brought the queue review branch up to date with main.

## Maintenance review

Merge only. One file conflicted, the Queue card: the waiting profile switch card from main and the agent review panel are both kept, and review notes under a message use main's row inset. A second merge the same day conflicted only in the tool file's import list, where both sets of imports are kept. Focused queue, session, tool and card tests were rerun on the merged tree. One existing queue service test, which drains 31 messages inside a one-second wait, timed out on a heavily loaded machine and timed out the same way in a checkout without this branch.

### Features

- Sub-agent lists show what needs you first: failed workers and workers waiting on a permission lead in the brightest text, working rows follow, and finished rows come last in the quietest. More than three finished rows fold behind one expandable line while anything is still live.
- The sub-agent heading counts finished over total, and a collapsed tile's ring counts only the sub-agents still working.

### Fixes

- A managed worker stopped on a permission prompt shows the needs-input mark instead of looking like it is working.

## Maintenance review

Sub-agent card rows are grouped as needs you, working and finished, in creation order within each group, with one text level per group. Finished rows fold when more than three exist beside live work; the fold state is per card and not saved. The heading count and the fold read the same finished list, so a failed worker, which lists under needs you, is never counted as finished; a canceled system sub-agent is. The non-inline composer pill can report permission waits. Interface only, with no wire or stored-record change. The Bounded worker teams entry and the design guide are updated. One grouping case and one permission-wait case extend the existing presentation tests. The fold row reports its expanded state to assistive technology on web and native. README overview and onboarding are unchanged.

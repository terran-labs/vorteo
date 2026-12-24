### Fixes

- The sidebar scrolls to the thread you open from a question, a link or search, so its row is never off screen.
- A closed folder that opened because you opened a thread in it closes again when you go to another thread.
- With the sidebar focused on one folder or on one thread, opening a thread that Focus would hide leaves Focus, so the thread shows.
- Pressing Open on a question shows its thread in the sidebar again, also after you closed the folder.

## Maintenance review

Scope: the folder sidebar on web, desktop and phone. The reveal no longer writes to the shared folder state. Interface only, no wire change. The two reveal entries of the inventory describe it. The old Project list keeps its own behavior. README overview and onboarding are unchanged.

### Fixes

- **Close inactive tabs** keeps a workspace's only thread closed. Before, the thread opened again at once.

## Maintenance review

App only. Since 15 December, a workspace without tabs opens its latest thread, except one hidden there. Closing one tab hides its thread, but **Close inactive tabs** only removed the tabs, so the thread came back. It now also hides and unpins the threads it closes, as closing one tab does, and **Undo tab cleanup** puts both back with the layout. Hidden threads are not saved, so after a page reload an empty workspace opens its latest thread, the same as after closing one tab. One test in the existing workspace threads file closes the only thread and undoes it. The inventory entry says this. README overview and onboarding are unchanged.

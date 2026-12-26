### Maintenance

- Command center browser tests use the open thread's action by its new name, New thread in a tab.

## Maintenance review

Scope: the shared command center test helper and one test that starts a thread beside the open one. Both picked the first of two actions named New thread; the two now have different names, so each test asks for the one it means and fails if a name matches twice. No app, wire or stored data change. README overview and onboarding are unchanged.

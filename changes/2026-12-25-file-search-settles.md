### Maintenance

- Browser tests that open a file through Search files wait for the search to apply before clicking.

## Maintenance review

Scope: the shared `openFileTab` test helper. In a folder with several files the row moved to the top of the list while the test clicked it, so the click sometimes missed and the panel stayed open. The helper now waits until the requested file is the first result. No app, wire or stored data change. README overview and onboarding are unchanged.

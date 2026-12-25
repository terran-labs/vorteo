### Improvements

- Internal: the folder list's loading test no longer depends on where an earlier test left the mouse.

## Maintenance review

Test only. A thread's hover card needs the app's `PortalProvider`, which the first case of the folder list's loading suite did not have, so it failed when the mouse already rested on one of its rows. It now has the provider, as the suite's third case does. No shipped behaviour changes, so the inventory is unchanged. README overview and onboarding are unchanged.

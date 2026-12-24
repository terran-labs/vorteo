### Fixes

- With the sidebar closed at start, as on a phone, a thread opened from a notification or a link before the sidebar is first shown ends Focus too when Focus would hide it.

## Maintenance review

Scope: where the thread open at start is noted. The list noted it when first drawn, so a thread opened before that counted as the one open at start. A component in the app's frame that draws nothing now notes it, once the saved tabs are read and the start page, the app's or a host's, has gone on; the list calls the same hook. Interface only, no wire or stored-data change. The browser test covers a thread restored and one opened before the sidebar is first drawn. The inventory's Sidebar focus entry is updated. README overview and onboarding are unchanged.

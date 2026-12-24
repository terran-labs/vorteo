### Fixes

- Pressing a pinned thread no longer scrolls Pinned out of view.

## Maintenance review

Scope: the folder sidebar on the web, where Pinned scrolls with the list: floating themes on desktop, and the phone's drawer when it opens again. The thread's folder still opens; the list scrolls to its row only when its pin is not in view. The native apps' list still scrolls to the row. Where Pinned stands above the list nothing changes. A browser test presses a pin whose row is out of view. README overview and onboarding are unchanged.

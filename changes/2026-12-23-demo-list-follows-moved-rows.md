### Fixes

- In the Demo, the folder list shows the thread you open also when another folder closes above it.

## Maintenance review

Scope: the virtual folder list in a browser, which only the Demo draws. That list does not measure a row again that only moved, so it kept the old position. The row's place on the page now counts. The live web page and the native apps are unchanged. The browser test for the phone's drawer also closes a folder above the thread. README overview and onboarding are unchanged.

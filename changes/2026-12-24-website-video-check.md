### Fixes

- A slow outside file host or a busy test machine no longer fails the website check that release upgrades wait for.

## Maintenance review

Website tests only. The plugin gallery tests answer the one video they play with a small clip stored beside them. They used to load it from an outside host, and three of them failed on the release commit of December 24 because it did not start within five seconds. The two that wait for playback now allow fifteen seconds. The address in the test data is unchanged, since the site shows only https media. Checked in Chromium and WebKit, 30 tests each. README overview and onboarding are unchanged.

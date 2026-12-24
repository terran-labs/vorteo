### Fixes

- Settings search now finds "Test worker launches".

## Maintenance review

`general.help.launchTest` joins the settings catalog for the About & Help row. The launch self-test's selected-thread style is composed when the row renders instead of at module scope, so it cannot be read before the saved theme loads. Both were caught by the app suite's guard tests in CI. No protocol, server or inventory change. README is unchanged.

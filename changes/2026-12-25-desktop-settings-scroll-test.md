### Maintenance

- The desktop test for scrolling the Settings menu uses a window wide enough to show that menu.

## Maintenance review

Scope: one desktop renderer test. Settings has folded its menu into the page in narrow windows since 2026-12-19, so the test's 900 pixel window no longer showed it. Its check is unchanged: the window's drag area must not cover the scrolling menu. No app code changed. README overview and onboarding are unchanged.

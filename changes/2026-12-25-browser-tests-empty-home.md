### Maintenance

- Browser tests run on a developer's computer no longer reach that person's Claude, Codex or Antigravity programs, logins or saved sessions.

## Maintenance review

Scope: Playwright setup, its unit test and the testing guide. Local runs get an empty home folder, a PATH without the three programs and no login variables, and the folder is removed afterwards. CI and Windows keep their environment, and the commands that need a real provider opt out with `E2E_REAL_PROVIDERS=1`. No app code changed. README overview and onboarding are unchanged.

### Maintenance

- Browser tests run on a developer's computer also ignore keys for other services, such as GitHub, Cursor and Kimi, and the desktop app's renderer tests get the same protection.
- The Claude upgrade test again upgrades under the same command. It fails until Vorteo notices the new version without waiting a minute.

## Maintenance review

Scope: browser test setup, two specs and the testing guide. A run removes every variable named like a login, skips logins in the local environment file, and the desktop suite uses the same setup. The guide now says that a provider program in a fixed place, such as the ChatGPT app, can still be found but starts signed out; the earlier note said that the programs were out of reach. The skill library test names its own Claude and Codex folders, so it behaves the same locally and on GitHub. No app code changed. README overview and onboarding are unchanged.

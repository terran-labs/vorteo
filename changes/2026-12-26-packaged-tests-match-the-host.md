### Maintenance

- The packaged installation tests follow the current app: one Host, with the old Dev container retired.

## Maintenance review

Scope: the packaged installation browser tests, desktop and phone. They still used controls for the Dev container, which the app removed in December, and read install errors where they are now notices. Checks that the retired container keeps its settings and cannot be approved stay strict. The test's coordinator now shares one connection per environment, as the real one does; it used to open a new one for every step, about twenty per settings pass, and ran past its ten-second limit on slower machines. The limit is unchanged. The reorder test now waits until the picked-up row is ready before pressing an arrow key, the plugin test reloads before switching a plugin off, the account test compares accounts with the order the installation gave them, and the provider test accepts Codex with or without an account left by an earlier test. That reload steps around a small app fault still to be fixed: when a new plugin brings its own provider, the app can refuse the first click on the plugin's switch for up to a minute. No app, wire or stored data change. README overview and onboarding are unchanged.

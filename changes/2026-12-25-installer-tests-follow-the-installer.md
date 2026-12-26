### Installer tests on GitHub

- The installer tests cover the upgrade from 26.12.1301, the production release most installations run. The new installation test no longer asks for a Dev container, which new installations have not had since December 15.

## Maintenance review

Scope: `.github/workflows/install-tests.yml`, its driver `scripts/release/e2e/install-e2e.mjs` and `docs/release.md`. The Linux job installed with `--dev-container=yes`, which `install.sh` refuses since c71620d1a, so it could not pass on any later commit. It now installs Host only, without naming Dev, and the Dev isolation check runs on the three upgraded Linux installations instead. No installer or product code changed.

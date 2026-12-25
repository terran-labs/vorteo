### Maintenance

- GitHub's full run now runs the Linux server integration tests even when a unit test fails. Before, one failing unit test hid them.

## Maintenance review

Scope: the `server-tests (ubuntu-latest)` job in `ci.yml` and the two assertions in `ci-workflow.test.mjs` that pin it. The combined command is now two steps with the same tests and the same credentials, and the job still fails when either step fails. Pull requests and pushes to main do not run this job, so their checks take no longer. README overview and onboarding are unchanged.

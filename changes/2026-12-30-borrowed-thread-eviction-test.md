### Maintenance

- The test for a closed thread whose history is released during a graph run's check now releases it at that exact moment. Before, it passed without the fix.

## Maintenance review

Scope: one test in `thread-host.test.ts`. The Host code is unchanged.

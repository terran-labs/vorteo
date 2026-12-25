### Maintenance

- Made one Factory delivery test wait for the pass that is still running, so it no longer fails on a busy test machine.

## Maintenance review

Test only. A tick joins a delivery pass that is still running, so the test's single tick could be lost on a slow machine. Slowing each pass by 300 ms makes the old test fail with the error seen on GitHub, and the new one pass. No behavior changes.

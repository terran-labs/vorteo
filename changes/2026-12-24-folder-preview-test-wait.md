### Maintenance

- The test of a big folder's preview waits long enough on a busy computer.

## Maintenance review

`folder-rail.browser.test.tsx` polled for one second while the preview drew two more batches of rows. Under heavy load it failed three times in three. It now waits up to 15 seconds. Merging main needed no conflict resolution. Product behavior is unchanged.

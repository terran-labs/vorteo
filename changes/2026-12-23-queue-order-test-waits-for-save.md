### Tests

- The test for the order of queued answers waits until the last delivery is saved.

## Maintenance review

The test went on as soon as the fourth message was handed over, and deleted its folder while that delivery was still being saved. The save then failed after the test had ended, and the error was reported against the next test. It now waits for the empty queue. No product code changes, no inventory entry changes. README unaffected.
